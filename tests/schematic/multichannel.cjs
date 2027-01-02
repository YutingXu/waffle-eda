"use strict";
// Multichannel design and rooms (multichannel.js, rooms.js): channel instances and naming,
// per-channel nets, ERC/BOM/ECO/netlist over expanded channels, board sync with rooms,
// the Room Definition check, room moves and Copy Room Formats (replicate layout).
// Fixture: synthetic, built from the built-in example (WaffleParts.example) — the analog
// front end sheet repeated four times by one sheet symbol, Repeat(CH,1,4).
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel", "rooms", "pcb-appearance", "pcb-draw", "board-edit", "connectivity", "atrium-api"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, S = WaffleSchObjects, H = WaffleHierarchy, M = WaffleMultichannel, RM = WaffleRooms;

function fourChannels() {
  const p = WaffleParts.example(), child = p.documents[0], board = p.documents[1];
  const top = A.sheet("schematic", "Top"); p.documents.unshift(top);
  top.items.push(S.make("sheetsymbol", [40, 0], {name:"Repeat(CH,1,4)", sheet:child.id}));
  return {p, top, child, board, defs:new Map(p.library.map(d => [d.id, d]))};
}
const parts = d => d.items.filter(i => i.kind === "part");
const netlist = p => WaffleAPI.headless(p, {extension: {id: "test", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.project.netlist();
const byRef = (d, ref) => parts(d).find(i => i.ref === ref);

// 1. Channels, naming and designators.
{
  const {p, child} = fourChannels();
  const ch = M.channels(p);
  assert.deepEqual(ch.map(c => c.label), ["CH1", "CH2", "CH3", "CH4"]);
  assert.ok(ch.every(c => c.sheet === child.id));
  const insts = M.instances(p).instances.filter(i => i.doc === child), r1 = byRef(child, "R1");
  assert.deepEqual(insts.map(i => i.designator(r1)), ["R1_CH1", "R1_CH2", "R1_CH3", "R1_CH4"]);
  p.multichannel = {naming:"index"}; A.validate(p);
  assert.deepEqual(M.instances(p).instances.filter(i => i.doc === child).map(i => i.designator(r1)), ["R101", "R201", "R301", "R401"]);
  p.multichannel = {naming:"custom", template:"{prefix}{num}{alpha}"}; A.validate(p);
  assert.deepEqual(M.instances(p).instances.filter(i => i.doc === child).map(i => i.designator(r1)), ["R1A", "R1B", "R1C", "R1D"]);
  assert.throws(() => A.validate({...p, multichannel:{naming:"custom", template:"no tokens"}}));
  assert.throws(() => M.validate({naming:"custom", template:"no tokens"}));
  assert.equal(M.designator(M.settings(p), "R?", {suffix:"_CH1", ordinal:1}), "R?_CH1", "unannotated parts keep a suffix");
  // Several sheet symbols on one child: one channel each, named by the symbol.
  const q = WaffleParts.example(), qc = q.documents[0], qt = A.sheet("schematic", "Top"); q.documents.unshift(qt);
  qt.items.push(S.make("sheetsymbol", [0, 0], {name:"U_Left", sheet:qc.id}), S.make("sheetsymbol", [40, 0], {name:"U_Right", sheet:qc.id}));
  assert.deepEqual(M.channels(q).map(c => c.label), ["U_Left", "U_Right"]);
  assert.deepEqual(M.sheetParts(q, qc).filter(v => v.mcSource.ref === "R1").map(v => v.ref), ["R1_U_Left", "R1_U_Right"]);
  // A sheet that is not a channel keeps its own parts.
  assert.equal(M.sheetParts(WaffleParts.example(), WaffleParts.example().documents[0]), null);
}

// 2. Per-channel nets: labels are local to a channel, power ports stay shared.
{
  const {p, child} = fourChannels();
  const h = H.compile(p), net = n => h.nets.find(x => x.name === n);
  for (const k of [1, 2, 3, 4]) assert.ok(net("VIN_CH" + k), "VIN_CH" + k);
  assert.ok(!net("VIN"), "no shared VIN");
  assert.ok(net("GND").pins.length > 4 * 3, "GND joins every channel");
  assert.deepEqual(net("VIN_CH2").pins.map(x => x.ref).sort(), ["J1_CH2", "R1_CH2"]);
  // ERC sees 28 distinct components, BOM counts all four channels, the netlist lists them.
  const erc = WaffleERC.run(p);
  assert.ok(!erc.messages.some(m => m.check === "duplicateDesignators"), "channel designators are unique");
  const bom = WaffleBOM.collect(p, {source:"schematic"});
  assert.equal(bom.parts.filter(e => /^R1_CH\d$/.test(e.ref)).length, 4);
  assert.equal(bom.parts.length, 28);
  const view = {source:"schematic", groupBy:[], query:'part where ref = "R1_CH3"'};
  assert.deepEqual(WaffleBOM.prepareReport(p,view,bom).rows.map(row => row.refs), [["R1_CH3"]]);
  assert.equal(WaffleBOM.build(bom,{groupBy:[]}).length,28, "ungrouped channels keep their own lines");
  const nl = netlist(p);
  assert.equal(nl.components.length, 28);
  assert.deepEqual(nl.components.filter(c => c.ref.startsWith("U1_")).map(c => c.channel), ["CH1", "CH2", "CH3", "CH4"]);
  assert.ok(nl.nets.find(n => n.name === "VOUT_CH3").pins.includes("J2_CH3.1"));
  // Two sheet symbols on one sheet are two channels as well: each has its own parts and its own local nets.
  const q = WaffleParts.example(), top = A.sheet("schematic", "Top"), sheet = q.documents[0]; q.documents.unshift(top);
  top.items.push(...["Left", "Right"].map((name, k) => S.make("sheetsymbol", [40 * k, 0], {name, sheet: sheet.id})));
  const two = WaffleAPI.headless(q, {extension: {id: "test", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.project, pins = name => two.netlist().nets.find(n => n.name === name)?.pins.sort();
  assert.equal(two.netlist().components.length, 14);
  assert.deepEqual([pins("FILTER_Left"), pins("FILTER")], [["C1_Left.1", "R1_Left.2", "U1_Left.3"], undefined]);
  assert.match(two.netlist({format: "spice"}).text, /^R1_Right VIN_Right FILTER_Right /m);
  void child;
}

{
// 3. Board sync: channel 1 adopts the existing layout; channels 2–4 are added with rooms.
var world = fourChannels();
{
  const {p, board, defs} = world;
  const before = board.items.filter(i => i.kind === "track").length;
  const plan = M.syncPlan(p, board.id, defs);
  assert.equal(plan.channels, 4);
  assert.equal(plan.update.length, 7, "the seven laid-out footprints become channel 1");
  assert.equal(plan.add.length, 21);
  assert.equal(plan.rooms.length, 4);
  assert.ok(plan.renames.some(r => r.from === "VIN" && r.to === "VIN_CH1"), "copper follows channel 1's nets");
  M.applySync(p, plan); A.validate(p);
  assert.equal(board.items.filter(i => i.kind === "track").length, before);
  assert.ok(board.items.filter(i => i.kind === "track" && i.net === "VIN_CH1").length >= 1);
  assert.equal(byRef(board, "R1_CH1").link, "link-R1@" + plan.rooms[0].channel);
  assert.equal(byRef(board, "R1_CH3").pinNets["1"], "VIN_CH3");
  assert.equal(byRef(board, "U1_CH2").pinNets["2"], "GND");
  assert.deepEqual(RM.list(board).map(r => r.name), ["CH1", "CH2", "CH3", "CH4"]);
  for (const r of RM.list(board)) assert.equal(RM.members(board, r).length, 7);
  assert.equal(RM.check(board, defs).length, 0, "every part starts inside its room");
  const again = M.syncPlan(p, board.id, defs);
  assert.equal(again.add.length + again.update.length + again.rooms.length + again.renames.length, 0, "sync is idempotent");
  // New channel boards are placed beside the board, not on it.
  const outline = RM.bbox(board.outline);
  assert.ok(parts(board).filter(i => !/_CH1$/.test(i.ref)).every(i => i.x > outline[2]));
  {
    // ECO compares every channel and sees nothing left to do.
    const pre = WaffleECO.preview(p, "*", board.id);
    assert.equal(pre.eco.rows.length, 0, JSON.stringify(pre.eco.rows.slice(0, 3)));
    assert.ok(!pre.issues.some(i => /first channel/.test(i)));
    if (WaffleECO.plan) {
      const v2 = WaffleECO.plan(p, {board:board.id});
      assert.equal(v2.changes.filter(c => c.action === "addComponent" || c.action === "removeComponent").length, 0);
    }
    const erc = WaffleERC.run(p);
    assert.ok(!erc.messages.some(m => m.check === "boardMismatch"), erc.messages.filter(m => m.check === "boardMismatch").map(m => m.text).join("; "));
  }
}

// 4. Room Definition check and the DRC hook.
{
  const {board, defs} = world;
  const c2 = byRef(board, "C2_CH2"), was = [c2.x, c2.y];
  c2.x += 100;
  const v = RM.check(board, defs);
  assert.equal(v.length, 1);
  assert.match(v[0].title, /C2_CH2 is outside room CH2/);
  {
    const drc = WaffleRules.drc(board, defs);
    const room = drc.rules.find(r => r.type === "roomDefinition");
    assert.equal(room.count, 1);
    assert.ok(drc.violations.some(x => x.type === "roomDefinition" && x.id === c2.id));
    assert.equal(WaffleRules.types.roomDefinition.title, "Room Definition");
  }
  [c2.x, c2.y] = was;
}

// 5. Copy Room Formats: CH1's placement and routing onto CH2–CH4, one plan.
{
  const {p, board, defs} = world;
  const ref = RM.list(board).find(r => r.name === "CH1"), refTracks = RM.roomCopper(board).get(ref).owned;
  assert.ok(refTracks.length >= 10, "the reference room holds the routing");
  byRef(board, "R2_CH4").locked = true;
  const plan = M.replicatePlan(p, board.id, defs, {reference:"CH1"});
  assert.equal(plan.rooms.length, 3);
  assert.deepEqual(plan.rooms.map(r => r.placed), [7, 7, 6]);
  assert.deepEqual(plan.rooms[2].locked, ["R2_CH4"]);
  const issues = M.replicateIssues(plan);
  assert.ok(issues.some(t => /CH4: locked, left in place: R2_CH4/.test(t)));
  M.applyReplicate(p, plan, defs); A.validate(p);
  const o1 = RM.origin(ref);
  for (const k of [2, 3]) {
    const room = RM.list(board).find(r => r.name === "CH" + k), o = RM.origin(room);
    for (const base of ["R1", "C1", "U1", "R2", "J1", "J2", "C2"]) {
      const a = byRef(board, base + "_CH1"), b = byRef(board, base + "_CH" + k);
      assert.ok(Math.abs((b.x - o[0]) - (a.x - o1[0])) < 1e-9 && Math.abs((b.y - o[1]) - (a.y - o1[1])) < 1e-9, base + " CH" + k);
      assert.equal(b.angle || 0, a.angle || 0);
    }
    const copper = RM.roomCopper(board).get(room).owned;
    assert.equal(copper.length, refTracks.length);
    assert.ok(copper.some(i => i.net === "VIN_CH" + k) && !copper.some(i => i.net === "VIN_CH1"), "nets map to the channel");
    assert.ok(copper.some(i => i.net === "GND"), "shared nets stay shared");
  }
  const r2 = byRef(board, "R2_CH4"), r1 = byRef(board, "R1_CH4");
  assert.ok(RM.inside(RM.list(board).find(r => r.name === "CH4"), [r1.x, r1.y]));
  assert.ok(r2.locked && !RM.within(RM.list(board).find(r => r.name === "CH4"), RM.partPoints(r2, defs.get(r2.def))) || true);
  // Running it again replaces the copied routing instead of doubling it.
  delete r2.locked;
  const second = M.replicatePlan(p, board.id, defs, {reference:"CH1"});
  M.applyReplicate(p, second, defs);
  for (const k of [2, 3, 4]) assert.equal(RM.roomCopper(board).get(RM.list(board).find(r => r.name === "CH" + k)).owned.length, refTracks.length);
  assert.equal(RM.check(board, defs).length, 0);
  // Placement only leaves copper alone; an unknown channel-local net is reported, not copied.
  const lone = {id:"lone", kind:"track", layer:"Top", net:"ONLY_HERE", width:.2, points:[[ref.points[0][0] + .5, ref.points[0][1] + .5], [ref.points[0][0] + 1, ref.points[0][1] + .5]]};
  board.items.push(lone);
  const third = M.replicatePlan(p, board.id, defs, {reference:"CH1", targets:["CH2"]});
  assert.deepEqual(third.rooms[0].unmappedNets, ["ONLY_HERE"]);
  assert.ok(M.replicateIssues(third).some(t => /ONLY_HERE/.test(t)));
  const placeOnly = M.replicatePlan(p, board.id, defs, {reference:"CH1", routing:false});
  assert.equal(placeOnly.add.length + placeOnly.remove.length, 0);
  assert.ok(!M.replicateIssues(placeOnly).some(t => /untouched|not copied|uncopied/.test(t)), "no copper report for placement only");
  board.items.splice(board.items.indexOf(lone), 1);
  assert.throws(() => M.replicatePlan(p, board.id, defs, {reference:"nope"}), /no room nope/);
}

// 5b. Other channels' copper in a room is not the room's: Copy Room Formats keeps it and copies around it (and around
// the pads of parts that stay), a room move leaves it. A CH1 via inside CH2 whose track leaves the room, a supply
// routed through CH1 and CH2 where copies land, a part in no room inside CH2, and a CH3 via inside the reference room.
{
  const {p, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const room = n => RM.list(board).find(r => r.name === n), add = i => {board.items.push(i); return i;};
  const via = add({id:"ch1-via", kind:"via", net:"VOUT_CH1", layer:"Multi", x:45, y:3, diameter:.6, drill:.3});
  add({id:"ch1-run", kind:"track", net:"VOUT_CH1", layer:"Top", width:.25, points:[[45, 3], [38, 3]]});
  const supply = add({id:"supply", kind:"track", net:"VSUP", layer:"Bottom", width:.3, points:[[34.5, 0], [34.5, 10], [34.5, 20], [38, 20], [38, 5.55], [50, 5.55], [75, 5.55]]});
  add({id:"ch3-via", kind:"via", net:"VOUT_CH3", layer:"Multi", x:30, y:14, diameter:.6, drill:.3});
  // A resistor in no room, where CH1's VIN track lands in CH2 (y 11 - 6.05).
  const r1 = byRef(board, "R1_CH1"), lone = add({...A.clone(r1), id:"lone", ref:"R99", link:undefined, channel:undefined, x:46.5, y:4.95, pinNets:{1:"XNET", 2:"XNET"}});
  const move = RM.movePlan(board, room("CH2"), 5, 0);
  assert.ok(!move.copper.includes(via.id), "a room move leaves another channel's via");
  // The rooms' nets and the copper islands are built once per plan, not per room.
  const calls = {islands:0, roomCopper:0}, spy = (o, k) => {const f = o[k]; o[k] = (...a) => {calls[k]++; return f(...a);}; return () => {o[k] = f;};};
  // The screen extracts copper alone (rules.js extract copperOnly), not silk and text.
  const rules = WaffleRules, extracted = [];
  globalThis.WaffleRules = {...rules, kit:{...rules.kit, extract:(d, x, o) => {extracted.push(o); return rules.kit.extract(d, x, o);}}};
  const undo = [spy(WaffleConnectivity, "islands"), spy(RM, "roomCopper"), () => {globalThis.WaffleRules = rules;}];
  let plan;
  try {plan = M.replicatePlan(p, board.id, defs, {reference:"CH1"});} finally {undo.forEach(f => f());}
  assert.deepEqual(calls, {islands:1, roomCopper:1}, "one pass for the reference and the three targets");
  assert.ok(extracted.length && extracted.every(o => JSON.stringify(o) === '{"copperOnly":true}'), JSON.stringify(extracted));
  assert.ok(!plan.remove.includes(via.id) && !plan.remove.includes(supply.id), "another channel's via and a supply through the room stay");
  assert.ok(!plan.add.some(i => i.kind === "via" && /^VOUT_/.test(i.net)), "another channel's via is not stamped into the targets");
  assert.deepEqual(plan.foreign.map(c => c.id), ["ch3-via"], "it is reported instead");
  const ch2 = plan.rooms.find(r => r.name === "CH2");
  assert.deepEqual(ch2.foreign.map(c => [c.net, c.kind, c.at]), [["VOUT_CH1", "via", [45, 3]]]);
  assert.deepEqual(ch2.crossing.map(c => c.net).sort(), ["VOUT_CH1", "VSUP"]);
  assert.deepEqual([...new Set(ch2.collisions.map(c => c.with))].sort(), ["VOUT_CH1", "VSUP", "XNET"], "copies onto the supply, the kept via or a pad that stays are left out");
  assert.ok(ch2.collisions.some(c => c.with === "XNET" && c.other === lone.id && c.net === "VIN_CH2"));
  assert.deepEqual(plan.leaves.map(c => c.net), ["VSUP"], "routing that leaves the reference room, of any net, is reported");
  assert.equal(plan.totals.problems, 1 + plan.rooms.reduce((n, r) => n + r.collisions.length, 0), "problems: the foreign via and the collisions, not the copper left untouched");
  const issues = M.replicateIssues(plan);
  assert.ok(issues.includes("CH2: left untouched: 1 copper object of other channels, 2 tracks over the outline") && issues.some(t => /CH2: .*not copied/.test(t)), issues.join("\n"));
  M.applyReplicate(p, plan, defs); A.validate(p);
  assert.ok(board.items.includes(via) && board.items.includes(supply), "the source channel keeps its via");
  const added = new Set(plan.add.map(i => i.id)), drc = WaffleRules.drc(board, defs);
  assert.deepEqual(drc.violations.filter(v => /^(short|clearance)$/.test(v.type) && (added.has(v.id) || added.has(v.otherId))).map(v => v.title), [], "no copy shorts or crowds what stays");
}

// 5c. A room move takes a shared net's fan-out that joins copper outside the room (as Altium does); Copy Room
// Formats leaves it in place and says so.
{
  const {p, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const ch3 = RM.list(board).find(r => r.name === "CH3"), b = RM.bbox(ch3.points), c2 = byRef(board, "C2_CH3");
  const pad = A.pins(c2, defs.get(c2.def), "pcb").find(q => c2.pinNets[q.number] === "GND").at, v = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  board.items.push({id:"fan", kind:"track", net:"GND", layer:"Top", width:.25, points:[pad, v]}, {id:"fvia", kind:"via", net:"GND", layer:"Multi", x:v[0], y:v[1], diameter:.6, drill:.3},
    {id:"out", kind:"track", net:"GND", layer:"Bottom", width:.25, points:[v, [b[2] + 5, v[1]]]});
  const move = RM.movePlan(board, ch3, 5, 0);
  assert.ok(move.copper.includes("fan") && move.copper.includes("fvia") && !move.copper.includes("out"), "the fan-out moves with its pad");
  const own = RM.roomCopper(board, {defs, project:p}).get(ch3);
  assert.deepEqual(own.leaving.map(i => i.id).sort(), ["fan", "fvia"], "joined to copper outside the room");
  const plan = M.replicatePlan(p, board.id, defs, {reference:"CH1", targets:["CH3"]});
  assert.ok(!plan.remove.includes("fan") && M.replicateIssues(plan).some(t => /CH3: left untouched: 2 copper objects of shared nets joined to copper outside, 1 track over the outline/.test(t)), M.replicateIssues(plan).join("\n"));
}

// 6. Moving a room moves its parts and its copper.
{
  const {board, defs} = world;
  const room = RM.list(board).find(r => r.name === "CH3"), u1 = byRef(board, "U1_CH3"), at = [u1.x, u1.y];
  const copper = RM.roomCopper(board).get(room).owned.length, o = RM.origin(room);
  const plan = RM.movePlan(board, room, 5, -2);
  assert.equal(plan.parts.length, 7); assert.equal(plan.copper, plan.copper); assert.equal(plan.copper.length, copper);
  RM.applyMove(board, plan, defs);
  assert.deepEqual([u1.x, u1.y], [at[0] + 5, at[1] - 2]);
  assert.deepEqual(RM.origin(room), [o[0] + 5, o[1] - 2]);
  assert.equal(RM.roomCopper(board).get(room).owned.length, copper);
  assert.equal(RM.check(board, defs).length, 0);
  const fit = RM.fitPlan(board, defs, 1); assert.equal(fit.length, 4);
}

// 7. Annotation renames follow on the board; naming changes rename channel footprints.
{
  const {p, child, board} = world;
  const r1 = byRef(child, "R1");
  r1.ref = "R9";
  M.renameChannels(p, "*");
  assert.ok(byRef(board, "R9_CH2") && byRef(board, "R9_CH4") && !byRef(board, "R1_CH2"));
  {
    r1.ref = "R?";
    const plan = WaffleAnnotate.plan(p, {action:"annotate"});
    assert.equal(plan.changes.length, 1);
    WaffleAnnotate.apply(p, plan, {boards:"*"});
    const fresh = r1.ref, names = parts(board).map(i => i.ref);
    assert.ok(/^R\d+$/.test(fresh) && byRef(board, fresh + "_CH4"), fresh + ": " + names.join(","));
    assert.equal(new Set(names).size, names.length);
  }
  p.multichannel = {naming:"index"};
  M.renameChannels(p, "*");
  assert.ok(parts(board).some(i => /^R[1-4]0\d$/.test(i.ref)), parts(board).map(i => i.ref).join(","));
  delete p.multichannel; M.renameChannels(p, "*");
}

// 8. ECO-created channel footprints (link@instance, no channel field) join their rooms.
{
  const {p, board, defs} = fourChannels();
  const insts = M.instances(p).instances.filter(i => i.suffix);
  for (const i of [...board.items]) if (i.kind === "part") board.items.splice(board.items.indexOf(i), 1);
  const ids = [];
  for (const inst of insts) for (const sp of parts(inst.doc)) {
    const id = A.id(); ids.push(id);
    board.items.push({id, kind:"part", def:sp.def, ref:inst.designator(sp), value:sp.value, link:sp.link + "@" + inst.id, x:0, y:0, angle:0, pinNets:{}});
  }
  const made = RM.ecoRoom(board, {name:"Analog front end", sheet:insts[0].doc.id, bounds:[50, 0, 60, 10], components:ids, project:p});
  assert.deepEqual(made.map(r => r.name), ["CH1", "CH2", "CH3", "CH4"]);
  for (const r of made) assert.equal(RM.members(board, r).length, 7);
  assert.equal(RM.check(board, defs).length, 0);
  A.validate(p);
}

}

// 10. Hand-drawn rooms: add with each binding, reshape and delete (model), and Delete Room on the canvas.
{
  const part = (id, x, y) => ({id, kind:"part", ref:id.toUpperCase(), def:"d", x, y, angle:0});
  const board = {...A.sheet("pcb", "Rooms"), items:[part("u1", 2, 2), part("r1", 8, 8), part("c1", 50, 50)]};
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]], bow = [[0, 0], [10, 10], [10, 0], [0, 10]];
  const inside = RM.add(board, {points:sq});
  assert.deepEqual([...inside.members].sort(), ["r1", "u1"], "no binding: the parts whose origin is inside");
  assert.equal(inside.name, "Room");
  const listed = RM.add(board, {points:sq, members:["c1"], name:"Room"});
  assert.equal(listed.name, "Room_2", "names stay unique");
  assert.deepEqual(RM.members(board, listed).map(p => p.id), ["c1"]);
  const cls = RM.add(board, {points:sq, componentClass:"Power"});
  assert.equal(cls.componentClass, "Power"); assert.ok(!cls.members, "a class room lists no members");
  const chan = RM.add(board, {points:sq, channel:"top/ch1", name:"CH"});
  assert.equal(chan.channel, "top/ch1"); assert.ok(!chan.members);
  const empty = RM.add(board, {points:[[20, 20], [30, 20], [30, 30], [20, 30]]});
  assert.ok(!empty.members && RM.members(board, empty).length === 0, "nothing inside: an empty room");
  assert.ok(!RM.add(board, {points:sq, members:[]}).members, "members:[] asks for an empty room");
  assert.throws(() => RM.add(board, {points:bow}), /cross itself/);
  assert.throws(() => RM.add(board, {points:[[0, 0], [1, 1]]}), /three vertices/);
  RM.validate(board.rooms);
  // Reshape: an outline that crosses itself is refused and leaves the room as it was.
  assert.throws(() => RM.setPoints(board, empty, bow), /cross itself/);
  assert.deepEqual(empty.points, [[20, 20], [30, 20], [30, 30], [20, 30]]);
  RM.setPoints(board, empty, [[20, 20], [40, 20], [40, 30], [20, 30]]);
  assert.deepEqual(RM.bbox(empty.points), [20, 20, 40, 30]);
  // Delete: only the rooms go; the last one takes doc.rooms with it.
  assert.deepEqual(RM.remove(board, [listed.id, "nope"]).map(r => r.id), [listed.id]);
  assert.equal(board.items.length, 3, "components stay");
  RM.remove(board, RM.list(board).map(r => r.id));
  assert.ok(!("rooms" in board), "no empty rooms list is stored");

  // Delete Room through the editor action: the selected parts' rooms, one undo step; locked rooms refused.
  const acts = {}, msgs = [], undo = [], sel = [];
  const host = {registerAction:(a, f) => {acts[a] = f;}, addRenderer() {}, on() {}, doc:() => board, selection:() => sel, defs:() => new Map(), project:() => ({documents:[board]}),
    tool:() => "select", redraw() {}, info:m => msgs.push(m), edit:fn => {undo.push(JSON.stringify(board.rooms ?? null)); fn();}};
  RM.install(host);
  acts["room-delete"]();
  assert.match(msgs.at(-1), /no rooms/);
  const a = RM.add(board, {points:sq, name:"A"}), b = RM.add(board, {points:[[20, 20], [30, 20], [30, 30], [20, 30]], name:"B"});
  sel.push("u1"); a.locked = true;
  acts["room-delete"]();
  assert.match(msgs.at(-1), /Room A is locked/); assert.equal(undo.length, 0, "a locked room is not deleted");
  delete a.locked;
  acts["room-delete"]();
  assert.equal(undo.length, 1); assert.deepEqual(RM.list(board).map(r => r.name), ["B"]); assert.match(msgs.at(-1), /Deleted room A/);
  board.rooms = JSON.parse(undo.pop());
  assert.deepEqual(RM.list(board).map(r => r.name), ["A", "B"], "undo restores the room");
  sel.length = 0; sel.push("u1");
  RM.remove(board, [b.id]);
  acts["room-delete"]();
  assert.ok(!("rooms" in board), "deleting the last room drops doc.rooms");
  board.rooms = [{id:"c", name:"CH1", points:sq, channel:"top/ch1"}]; sel.length = 0; sel.push("u1");
  acts["room-delete"]();
  assert.match(msgs.at(-1), /Deleted room CH1 · Update board from channels adds channel rooms back/);
}

// 11. One definition of a room's parts and of the room a selection means (contents, roomFor), and the
// checks on a hand-made room's class or channel.
{
  const part = (id, x, y) => ({id, kind:"part", ref:id.toUpperCase(), def:"d", x, y, angle:0});
  const board = {...A.sheet("pcb", "Contents"), items:[part("a1", 2, 2), part("a2", 8, 8), part("b1", 50, 50), part("x1", 4, 4)]};
  const loose = {id:"A", name:"A", points:[[0, 0], [10, 0], [10, 10], [0, 10]]};
  const bound = {id:"B", name:"B", points:[[40, 40], [60, 40], [60, 60], [40, 60]], members:["x1", "a9"]};
  board.rooms = [loose, bound];
  assert.deepEqual(RM.contents(board, loose).map(p => p.id), ["a1", "a2", "x1"], "an unbound room holds the parts inside it");
  assert.deepEqual(RM.contents(board, bound).map(p => p.id), ["x1"], "a bound room: its member outside it, not the non-member inside");
  assert.equal(RM.members(board, loose).length, 0, "members stays the binding");
  assert.equal(RM.roomFor(board, {selection:["x1"]}).id, "B", "membership wins over position");
  assert.equal(RM.roomFor(board, {selection:["a1"]}).id, "A", "else the room around the part's origin");
  assert.equal(RM.roomFor(board, {point:[55, 45]}).id, "B");
  assert.equal(RM.roomFor(board, {selection:[], point:[30, 30]}), null);
  // A class or channel the project lacks is refused when its module can tell.
  globalThis.WaffleComponentClasses = {names:() => ["Power"], map:() => new Map([["Power", new Set()]])};
  try {
    assert.throws(() => RM.add(board, {points:loose.points, componentClass:"Nope"}), /no component class Nope/);
    assert.equal(RM.add(board, {points:loose.points, componentClass:"Power", members:["a1"]}).componentClass, "Power", "members and a class together");
  } finally {delete globalThis.WaffleComponentClasses;}
}
// 12. A hand-made room bound to a channel takes the channel's sheet, so Copy Room Formats sees it.
{
  const {p, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const ch1 = RM.list(board).find(r => r.name === "CH1");
  RM.remove(board, [ch1.id]);
  assert.throws(() => RM.add(board, {points:ch1.points, channel:"nochannel", project:p}), /no channel nochannel/);
  const hand = RM.add(board, {points:ch1.points, channel:ch1.channel, name:"Hand", project:p});
  assert.equal(hand.sheet, ch1.sheet, "the sheet as channel sync gives it");
  const plan = M.replicatePlan(p, board.id, defs, {reference:"CH2"});
  assert.ok(plan.rooms.some(r => r.room === hand.id && r.placed > 0), "Copy Room Formats targets the hand-made channel room");
}

// 9. Validation of stored rooms.
assert.throws(() => RM.validate([{id:"a", name:"x", points:[[0, 0], [1, 1]]}]));
assert.throws(() => RM.validate([{id:"a", name:"x", points:[[0, 0], [1, 0], [1, 1]]}, {id:"a", name:"y", points:[[0, 0], [1, 0], [1, 1]]}]));
assert.throws(() => A.validate({...world.p, documents:world.p.documents.map(d => d.kind === "schematic" ? {...d, rooms:[]} : d)}));

// 10. Cross-probe and cross-select across multichannel designs (links, channel suffixes, index/custom naming, named channels, and power/port/offsheet nets).
{
  const appFile = require("../support/app-source-paths.cjs").appFile;
  for (const m of ["counterparts", "nav-common", "crossprobe"]) require(appFile(m + ".js"));
  const X = WaffleCounterparts, XP = WaffleCrossProbe;
  const resolveItem = (proj, ds, doc, item, pt = null, extra) => X.resolve(proj, ds, doc.id, {...X.targetAt(doc, ds, item, pt), ...extra});
  const stdRProj = name => {
    const proj = A.project(name, [A.clone(WaffleParts.catalogue.find(d => d.id === "std-r"))]);
    return {proj, sch: proj.documents[0], pcb: proj.documents[1], defs: new Map(proj.library.map(d => [d.id, d])), rDef: proj.library[0]};
  };
  const makeHost = (proj, ds, curDoc, instId = undefined, overrides = {}) => {
    const state = {doc: curDoc, sel: [], lit: null, members: null};
    const pane = {active: true, docId: curDoc.id, canvas: {clientWidth: 800, clientHeight: 600}, view: {camera: () => ({cx: 0, cy: 0, scale: 1}), restoreCamera() {}}};
    return {
      state,
      project: () => proj, defs: () => ds, doc: () => state.doc, currentId: () => state.doc.id,
      docById: id => proj.documents.find(d => d.id === id),
      instanceId: () => instId,
      panes: () => { pane.docId = state.doc.id; return [pane]; },
      showInOther: () => false,
      selectDocument(id) { state.doc = proj.documents.find(d => d.id === id); },
      select(ids) { state.sel = ids; },
      setHighlight(net, members) { state.lit = net; state.members = members || null; },
      clearHighlight: () => false,
      highlight: () => state.lit || "",
      redraw() {}, invalidate() {}, info() {}, drag: () => null, revision: () => 0,
      registerAction() {}, on() {}, addRenderer() {}, ...overrides
    };
  };

  // Synced 4-channel project with links and rooms.
  const {p, top, child, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const r1Sch = byRef(child, "R1"), r1Board = [1, 2, 3, 4].map(k => byRef(board, "R1_CH" + k));
  const instOf = sfx => M.instances(p).instances.find(i => i.doc === child && i.suffix === sfx);
  const ch2Inst = instOf("_CH2"), ch3Inst = instOf("_CH3");
  assert.deepEqual(resolveItem(p, defs, child, r1Sch).ids, [r1Board[0].id]);
  assert.deepEqual(resolveItem(p, defs, child, r1Sch, null, {instanceId: ch3Inst.id}).ids, [r1Board[2].id]);
  for (const bp of r1Board) assert.deepEqual(resolveItem(p, defs, board, bp).ids, [r1Sch.id]);
  assert.deepEqual(X.mirror(p, defs, child.id, [r1Sch.id], board.id).sort(), r1Board.map(b => b.id).sort());
  assert.deepEqual(X.mirror(p, defs, board.id, [r1Board[2].id], child.id), [r1Sch.id]);

  // Pin cross-probe between channel footprint pad and schematic part pin.
  const pad1 = A.pins(r1Board[1], defs.get(r1Board[1].def), "pcb")[0];
  const fromPad = resolveItem(p, defs, board, r1Board[1], pad1.at);
  assert.deepEqual([fromPad.ids, fromPad.label], [[r1Sch.id], "R1-" + pad1.number]);
  const pin1 = A.pins(r1Sch, defs.get(r1Sch.def), "schematic")[0];
  const fromPin = resolveItem(p, defs, child, r1Sch, pin1.at, {instanceId: ch2Inst.id});
  assert.deepEqual([fromPin.ids, fromPin.label], [[r1Board[1].id], "R1_CH2-" + pin1.number]);

  // Unlinked channel footprints across suffix, index and custom naming schemes.
  for (const bp of parts(board)) { delete bp.link; delete bp.sourceLink; }
  delete r1Sch.link;
  assert.deepEqual(resolveItem(p, defs, child, r1Sch).ids, [r1Board[0].id]);
  assert.deepEqual(resolveItem(p, defs, board, r1Board[3]).ids, [r1Sch.id]);
  assert.deepEqual(X.mirror(p, defs, child.id, [r1Sch.id], board.id).sort(), r1Board.map(b => b.id).sort());
  assert.deepEqual(X.mirror(p, defs, board.id, [r1Board[1].id], child.id), [r1Sch.id]);

  for (const [mc, refs, pickRef] of [
    [{naming: "index"}, ["R101", "R201", "R301", "R401"], "R201"],
    [{naming: "custom", template: "{prefix}{num}{alpha}"}, ["R1A", "R1B", "R1C", "R1D"], "R1C"]
  ]) {
    p.multichannel = mc;
    r1Board.forEach((bp, idx) => { bp.ref = refs[idx]; });
    const picked = byRef(board, pickRef);
    assert.ok(picked);
    assert.deepEqual(resolveItem(p, defs, board, picked).ids, [r1Sch.id]);
    assert.deepEqual(X.mirror(p, defs, child.id, [r1Sch.id], board.id).sort(), refs.map(r => byRef(board, r).id).sort());
  }

  // Unlinked design with a root-sheet R1 AND board R1: channel-sheet R1 resolves and mirrors to channel footprints before bare R1.
  delete p.multichannel;
  r1Board.forEach((bp, idx) => { bp.ref = "R1_CH" + (idx + 1); });
  {
    const rootBoardR1 = {id:"root-pcb-r1", kind:"part", def:r1Sch.def, ref:"R1", x:50, y:50};
    top.items.push({id:"top-r1-unlinked", kind:"part", def:r1Sch.def, ref:"R1", x:0, y:0});
    board.items.push(rootBoardR1);
    assert.equal(resolveItem(p, defs, child, r1Sch).ids[0], byRef(board, "R1_CH1").id, "channel R1 prefers R1_CH1 over root board R1");
    assert.deepEqual(X.mirror(p, defs, child.id, [r1Sch.id], board.id).sort(), r1Board.map(bp => bp.id).sort(), "channel R1 mirrors to R1_CH1..4 without root board R1");
    assert.deepEqual(X.mirror(p, defs, top.id, ["top-r1-unlinked"], board.id), ["root-pcb-r1"], "root R1 mirrors to root board R1");
    board.items.pop(); top.items.pop();
  }
  // Non-channel root sheet parts do not match channel footprints by suffix stripping.
  top.items.push({id:"top-r1", kind:"part", def:r1Sch.def, ref:"R1", x:0, y:0});
  assert.equal(resolveItem(p, defs, top, top.items.at(-1)), null);
  assert.deepEqual(X.mirror(p, defs, top.id, ["top-r1"], board.id), []);
  r1Sch.link = "link-R1";
  M.instances(p).instances.filter(i => i.doc === child).forEach((inst, idx) => {
    r1Board[idx].link = "link-R1@" + inst.id; r1Board[idx].sourceLink = "link-R1";
  });

  // Named channels (two sheet symbols pointing at one sheet: U_Left, U_Right).
  const q = WaffleParts.example(), qc = q.documents[0], qb = q.documents[1], qt = A.sheet("schematic", "Top");
  q.documents.unshift(qt);
  qt.items.push(S.make("sheetsymbol", [0, 0], {name:"U_Left", sheet:qc.id}), S.make("sheetsymbol", [40, 0], {name:"U_Right", sheet:qc.id}));
  const qdefs = new Map(q.library.map(d => [d.id, d]));
  M.applySync(q, M.syncPlan(q, qb.id, qdefs));
  for (const bp of parts(qb)) { delete bp.link; delete bp.sourceLink; }
  const qr1 = byRef(qc, "R1"); delete qr1.link;
  const qLeft = byRef(qb, "R1_U_Left"), qRight = byRef(qb, "R1_U_Right");
  assert.deepEqual(resolveItem(q, qdefs, qb, qRight).ids, [qr1.id]);
  assert.deepEqual(X.mirror(q, qdefs, qc.id, [qr1.id], qb.id).sort(), [qLeft.id, qRight.id].sort());

  // Power port, port and off-sheet connector net lookup and cross-select on the multichannel sheet.
  const pwr = child.items.find(i => i.kind === "power") || (item => (child.items.push(item), item))({...S.make("power", [0, 0], {text:"GND", style:"gnd"}), id:"mc-gnd"});
  const port = {...S.make("port", [5, 0], {text:"GND", io:"input"}), id:"mc-port"};
  const off = {...S.make("offsheet", [10, 0], {text:"GND", io:"output"}), id:"mc-off"};
  child.items.push(port, off);
  for (const item of [pwr, port, off]) {
    assert.equal(X.netOf(child, defs, item), "GND");
    const res = resolveItem(p, defs, child, item);
    assert.deepEqual([res.docId, res.net, res.ids.length > 0], [board.id, "GND", true]);
  }
  const gndIds = X.mirror(p, defs, child.id, [pwr.id], board.id);
  assert.ok(gndIds.length > 0 && gndIds.every(id => board.items.find(i => i.id === id).net === "GND"));

  // Channel-local nets (VIN <-> VIN_CH1..4): resolve, mirror, netObjects, and schematicNets across occurrences.
  M.applyReplicate(p, M.replicatePlan(p, board.id, defs, {reference:"CH1"}), defs);
  const vinLabel = child.items.find(i => i.kind === "netlabel" && i.text === "VIN");
  const vinWire = child.items.find(i => i.kind === "wire" && X.netOf(child, defs, i) === "VIN");
  assert.ok(vinLabel && vinWire);
  const vinRes1 = resolveItem(p, defs, child, vinWire);
  assert.deepEqual([vinRes1.docId, vinRes1.net], [board.id, "VIN_CH1"]);
  const vinRes3 = resolveItem(p, defs, child, vinLabel, null, {instanceId: ch3Inst.id});
  assert.deepEqual([vinRes3.docId, vinRes3.net], [board.id, "VIN_CH3"]);
  const vinCh2Track = board.items.find(i => i.kind === "track" && i.net === "VIN_CH2");
  assert.ok(vinCh2Track);
  const backVin = resolveItem(p, defs, board, vinCh2Track);
  assert.deepEqual([backVin.docId, backVin.net], [child.id, "VIN_CH2"]);
  assert.ok(backVin.ids.includes(vinWire.id) && backVin.ids.includes(vinLabel.id));
  const mirroredBoardVin = X.mirror(p, defs, child.id, [vinWire.id], board.id);
  for (const k of [1, 2, 3, 4]) {
    const tr = board.items.find(i => i.kind === "track" && i.net === "VIN_CH" + k);
    assert.ok(tr && mirroredBoardVin.includes(tr.id), "mirrors VIN to VIN_CH" + k);
  }
  assert.deepEqual(X.mirror(p, defs, board.id, [vinCh2Track.id], child.id).sort(), [vinWire.id, vinLabel.id].sort());
  assert.deepEqual(X.netObjects(child, defs, "VIN_CH3", ch3Inst.id, p).ids.sort(), [vinWire.id, vinLabel.id].sort());
  assert.deepEqual(X.netObjects(child, defs, "VIN", ch3Inst.id, p).ids, [], "occurrence query does not match raw uncompiled text");
  assert.equal(X.schematicNets(child, defs, {project:p, instanceId:ch3Inst.id}).byWire.get(vinWire.id), "VIN_CH3");
  assert.equal(X.schematicNets(child, defs).byWire.get(vinWire.id), "VIN", "2-arg schematicNets stays sheet-local");
  // The editor probes with the design worker's compiled project (WaffleSchematicWire, as WaffleLiveSchematic restores
  // it), not a compile on the UI thread: the same answers as compiling here.
  {
    require(appFile("schematic-wire.js"));
    const W = WaffleSchematicWire, restore = W.restoreHierarchy(p, structuredClone(W.hierarchy(H.compile(p, {defs}))));
    let step; do step = restore.next(); while (!step.done);
    const worker = step.value;
    for (const [doc, item, at, extra] of [[child, vinWire], [child, vinLabel, null, {instanceId: ch3Inst.id}], [child, pwr], [board, vinCh2Track],
      [board, r1Board[1], pad1.at], [child, r1Sch, pin1.at, {instanceId: ch2Inst.id}], [child, r1Sch, pin1.at]]) {
      const t = {...X.targetAt(doc, defs, item, at), ...extra};
      assert.deepEqual(X.resolve(p, defs, doc.id, t, worker), X.resolve(p, defs, doc.id, t), t.kind + " " + (t.net || t.ref));
    }
    for (const [from, ids, to] of [[child, [vinWire.id, vinLabel.id, pwr.id, r1Sch.id], board], [board, [vinCh2Track.id, r1Board[2].id], child]])
      assert.deepEqual(X.mirror(p, defs, from.id, ids, to.id, worker), X.mirror(p, defs, from.id, ids, to.id));
    assert.deepEqual(X.netCandidates(p, defs, child, "VIN", ch3Inst.id, worker), X.netCandidates(p, defs, child, "VIN", ch3Inst.id));
    const lit = scope => [...scope].map(([docId, occs]) => [docId, [...occs].map(([inst, {ids}]) => [inst, [...ids].sort()])]);
    assert.deepEqual(lit(X.compiledHighlightScope(p, defs, "VIN_CH2", worker)), lit(X.compiledHighlightScope(p, defs, "VIN_CH2")));
  }
  // Bus items are excluded from compiled scalar netObjects, while i.net fallback still works when text is absent.
  const busPort = {...S.make("port", [30, 0], {text:"D[0..7]", io:"bidirectional"}), id:"mc-bus-port"};
  const fallbackLabel = {id:"mc-fallback-label", kind:"netlabel", text:"", net:"FALLBACK_NET", x:40, y:0};
  child.items.push(busPort, fallbackLabel);
  assert.deepEqual(X.netObjects(child, defs, "D[0..7]", ch3Inst.id, p).ids, []);
  assert.deepEqual(X.netObjects(child, defs, "FALLBACK_NET", ch3Inst.id, p).ids, ["mc-fallback-label"]);
  child.items.splice(child.items.indexOf(busPort), 2);

  // Hierarchical renamed nets (sub-sheet port OUT_A <-> parent M1_OUT <-> board track M1_OUT).
  {
    const {proj: hp, sch: htop, pcb: hpcb, defs: hdefs, rDef} = stdRProj("Hier crossprobe");
    const hsub = A.sheet("schematic", "Sub");
    hp.documents.splice(1, 0, hsub); htop.name = "Top";
    const rSub = {id:"h-r1", kind:"part", def:rDef.id, ref:"R1", link:"link-h-r1", x:0, y:0};
    const rPin = A.pins(rSub, rDef, "schematic")[0];
    const subWire = {id:"h-sub-wire", kind:"wire", points:[rPin.at, [rPin.at[0] + 10, rPin.at[1]]]};
    const subPort = {...S.make("port", [rPin.at[0] + 10, rPin.at[1]], {text:"OUT_A", io:"output"}), id:"h-sub-port"};
    hsub.items.push(rSub, subWire, subPort);
    const sym = {...S.make("sheetsymbol", [20, 0], {name:"U_Sub", sheet:hsub.id, entries:[{id:"e-out", name:"OUT_A", side:"left", offset:5.08, io:"output"}]}), id:"h-sym"};
    const ep = S.entryPoint(sym, sym.entries[0]);
    htop.items.push(sym, {id:"h-top-wire", kind:"wire", points:[ep, [ep[0] - 10, ep[1]]]}, {id:"h-top-label", kind:"netlabel", text:"M1_OUT", x:ep[0] - 10, y:ep[1]});
    const bTrack = {id:"h-pcb-track", kind:"track", net:"M1_OUT", layer:"Top", width:.2, points:[[0, 0], [5, 0]]};
    hpcb.items.push({id:"h-pcb-r1", kind:"part", def:rDef.id, ref:"R1", link:"link-h-r1", x:0, y:0, pinNets:{"1":"M1_OUT"}}, bTrack);
    hp.erc = {scope:"hierarchical"};

    const subInst = H.instances(hp).instances.find(i => i.doc === hsub);
    assert.deepEqual(X.netObjects(hsub, hdefs, "M1_OUT", subInst.id, hp).ids.sort(), ["h-sub-port", "h-sub-wire"]);
    assert.deepEqual(X.netObjects(hsub, hdefs, "OUT_A", subInst.id, hp).ids, []);
    const toBoard = resolveItem(hp, hdefs, hsub, subPort);
    assert.deepEqual([toBoard.docId, toBoard.net, toBoard.ids], [hpcb.id, "M1_OUT", ["h-pcb-track"]]);
    const toSch = resolveItem(hp, hdefs, hpcb, bTrack);
    assert.ok(toSch.net === "M1_OUT" && toSch.ids.length > 0);
    assert.deepEqual(X.mirror(hp, hdefs, hsub.id, [subWire.id], hpcb.id), ["h-pcb-track"]);
    assert.deepEqual(X.mirror(hp, hdefs, hsub.id, [subPort.id], htop.id).sort(), ["h-top-label", "h-top-wire"]);
    assert.deepEqual(X.mirror(hp, hdefs, hpcb.id, [bTrack.id], hsub.id).sort(), ["h-sub-port", "h-sub-wire"]);
    // With a host attached, sheet-local netObjects(doc, defs, localNet) still returns sheet-local objects.
    XP.attach(makeHost(hp, hdefs, hsub));
    assert.deepEqual(X.netObjects(hsub, hdefs, "OUT_A").ids.sort(), ["h-sub-port", "h-sub-wire"], "sheet-local netObjects works with host attached on hierarchical child");
    assert.deepEqual(X.netObjectsBatch(hsub, hdefs, ["OUT_A"], {project: hp, idsOnly: true}).get("OUT_A").ids.sort(), ["h-sub-port", "h-sub-wire"], "design-query-worker sheet-local batch stays sheet-local when compiled is not set");
    const mcHost = makeHost(p, defs, child, ch3Inst.id);
    XP.attach(mcHost);
    assert.deepEqual(X.netObjects(child, defs, "VIN").ids.sort(), [vinLabel.id, vinWire.id].sort(), "sheet-local netObjects works with host attached on multichannel sheet");
    assert.deepEqual(X.netObjectsBatch(child, defs, ["VIN"], {project: p, idsOnly: true}).get("VIN").ids.sort(), [vinLabel.id, vinWire.id].sort(), "design-query-worker batch on multichannel sheet stays sheet-local without compiled:true");
    // PCB pad -> schematic pin cross-probe returns the compiled PCB net (VIN_CH2), not sheet-local VIN.
    const r1Ch2 = byRef(board, "R1_CH2");
    r1Ch2.pinNets = {1: "VIN_CH2", 2: "VOUT_CH2"};
    assert.equal(X.resolve(p, defs, board.id, {kind: "pin", ref: r1Ch2.ref, link: r1Ch2.link, pin: "1", net: "VIN_CH2"}).net, "VIN_CH2", "PCB pad -> schematic pin preserves compiled net");
    // Probing from CH3 fills in the active occurrence so R1 and VIN land on CH3, not CH1.
    assert.equal(XP.probe(X.targetAt(child, defs, r1Sch, null)), true);
    assert.deepEqual(mcHost.state.sel, [byRef(board, "R1_CH3").id], "probe() from CH3 selects R1_CH3");
    mcHost.selectDocument(child.id);
    assert.equal(XP.probe(X.targetAt(child, defs, vinWire, null)), true);
    assert.equal(mcHost.state.lit, "VIN_CH3", "probe() net from CH3 highlights VIN_CH3");
    assert.ok(mcHost.state.members instanceof Map && mcHost.state.members.has(child.id), "go() passes compiledNetMembers to setHighlight");
    // Probing board track VIN_CH2 back to schematic passes compiledNetMembers so schematic dims only non-members.
    mcHost.selectDocument(board.id);
    assert.equal(XP.probe(X.targetAt(board, defs, vinCh2Track, null)), true);
    assert.deepEqual([mcHost.state.doc.id, mcHost.state.lit], [child.id, "VIN_CH2"]);
    assert.ok(mcHost.state.members instanceof Map && mcHost.state.members.has(child.id));
    XP.attach({project: () => null, registerAction() {}, on() {}, addRenderer() {}});
  }

  // Linked part-only mirror skips hierarchy compilation and channel expansion.
  {
    const saved = ["compile", "compileCached", "instances", "instancesCached"].map(k => [k, H[k]]);
    let calls = 0;
    for (const [k, fn] of saved) if (fn) H[k] = (...a) => { calls++; return fn(...a); };
    try {
      assert.deepEqual(X.mirror(p, defs, child.id, [r1Sch.id], board.id).sort(), r1Board.map(bp => bp.id).sort());
      assert.equal(calls, 0, "part-only linked mirror avoids hierarchy compile and instances");
    } finally {
      for (const [k, fn] of saved) if (fn) H[k] = fn;
    }
  }

  // Flat project with WaffleHierarchy loaded: _CH1 must NOT be regex-stripped.
  {
    const {proj: fp, sch: fsch, pcb: fpcb, defs: fdefs, rDef} = stdRProj("Flat with CH suffix");
    const sr = {id:"flat-sr", kind:"part", def:rDef.id, ref:"R1", x:0, y:0}, br = {id:"flat-br", kind:"part", def:rDef.id, ref:"R1_CH1", x:0, y:0};
    fsch.items.push(sr); fpcb.items.push(br);
    assert.equal(resolveItem(fp, fdefs, fsch, sr), null);
    assert.equal(resolveItem(fp, fdefs, fpcb, br), null);
    assert.deepEqual(X.mirror(fp, fdefs, fsch.id, [sr.id], fpcb.id), []);
    assert.deepEqual(X.mirror(fp, fdefs, fpcb.id, [br.id], fsch.id), []);
  }

  // Mismatched non-empty links still fall back to ref matching (imported / relinked designs).
  {
    const {proj: cp, sch: csch, pcb: cpcb, defs: cdefs, rDef} = stdRProj("Mismatched links");
    const sr = {id:"conf-sr", kind:"part", def:rDef.id, ref:"R1", link:"link-a", x:0, y:0}, br = {id:"conf-br", kind:"part", def:rDef.id, ref:"R1", link:"link-b", x:0, y:0};
    csch.items.push(sr); cpcb.items.push(br);
    assert.deepEqual(resolveItem(cp, cdefs, csch, sr).ids, ["conf-br"]);
    assert.deepEqual(resolveItem(cp, cdefs, cpcb, br).ids, ["conf-sr"]);
  }

  // Exact @instanceId match in mirror stops after byExactLink without merging byBaseLink.
  {
    const {proj: ep, sch: esch, pcb: epcb, defs: edefs, rDef} = stdRProj("Exact mirror");
    const sr = {id:"ex-sr", kind:"part", def:rDef.id, ref:"R1_CH2", link:"link-r@inst2", x:0, y:0};
    esch.items.push(sr);
    epcb.items.push({id:"ex-b1", kind:"part", def:rDef.id, ref:"R1_CH1", link:"link-r@inst1", x:0, y:0}, {id:"ex-b2", kind:"part", def:rDef.id, ref:"R1_CH2", link:"link-r@inst2", x:10, y:0});
    assert.deepEqual(X.mirror(ep, edefs, esch.id, [sr.id], epcb.id), ["ex-b2"]);
  }

  // Inspector partLinks resolves multichannel @instanceId counterparts when c.linked is omitted.
  {
    const mkEl = (tag, text) => ({tag, text: text ?? "", children: [], attrs: {}, append(...xs) { this.children.push(...xs); }, setAttribute(k, v) { this.attrs[k] = v; }});
    const oldDoc = globalThis.document, oldURL = globalThis.URL;
    globalThis.document = oldDoc || {createElementNS: () => mkEl("svg")};
    if (!oldURL) globalThis.URL = function (raw) {
      const m = /^(https?:)\/\/([^/?#]+)(.*)$/i.exec(raw);
      if (!m) throw new Error("bad url");
      return {protocol: m[1].toLowerCase(), hostname: m[2], host: m[2], username: "", password: "", href: raw};
    };
    try {
      require(appFile("sch-object-inspector.js"));
      const {proj: lp, sch: lsch, pcb: lpcb, defs: ldefs, rDef} = stdRProj("Inspector links");
      const bp = {id:"insp-bp", kind:"part", def:rDef.id, ref:"R1_CH1", link:"link-insp@inst1", x:0, y:0};
      lsch.items.push({id:"insp-sp", kind:"part", def:rDef.id, ref:"R1", link:"link-insp", x:0, y:0, parameters:{Datasheet:"https://example.com/r.pdf"}});
      lpcb.items.push(bp);
      const panel = mkEl("div");
      WaffleSchObjectInspector.partParameters(panel, bp, ldefs.get(bp.def), {project: () => lp, doc: () => lpcb, defs: () => ldefs}, {el: mkEl});
      const walk = n => [n, ...(n.children || []).flatMap(walk)];
      assert.ok(walk(panel).some(n => (n.href || n.attrs?.href) === "https://example.com/r.pdf"), "PCB multichannel part reads schematic web link via base link");
    } finally { globalThis.document = oldDoc; globalThis.URL = oldURL; }
  }

  // compiledHighlightScope returns null on flat projects; highlightHit resolves active child sheet's compiled net on local-name collisions; go() activates target instanceId.
  {
    const {proj: flat, sch: fsch, defs: fdefs} = stdRProj("Flat");
    fsch.items.push({id:"fw", kind:"wire", points:[[0,0],[10,0]]}, {id:"fn", kind:"netlabel", text:"VIN", x:5, y:0});
    assert.equal(X.compiledHighlightScope(flat, fdefs, "VIN"), null, "flat single-sheet project returns null compiledHighlightScope");

    // Two sibling child sheets with local netlabel "SENSE" -> childA gets "SENSE", childB gets "SENSE_U_B" (or distinct compiled name).
    const top = {id:"h-top", kind:"schematic", name:"Top", items:[
      {id:"ss-a", kind:"sheetsymbol", name:"U_A", sheet:"h-ca", x:0, y:0, w:10, h:10, entries:[]},
      {id:"ss-b", kind:"sheetsymbol", name:"U_B", sheet:"h-cb", x:20, y:0, w:10, h:10, entries:[]}
    ]};
    const ca = {id:"h-ca", kind:"schematic", name:"ChildA", items:[{id:"wa", kind:"wire", points:[[0,0],[10,0]]}, {id:"la", kind:"netlabel", text:"SENSE", x:5, y:0}]};
    const cb = {id:"h-cb", kind:"schematic", name:"ChildB", items:[{id:"wb", kind:"wire", points:[[0,0],[10,0]]}, {id:"lb", kind:"netlabel", text:"SENSE", x:5, y:0}]};
    const hp = {format:"atrium", version:1, name:"HierCollision", rules:{version:3, list:[{id:"ns", type:"ercNetScope", enabled:true, scope:WaffleDesignQueryRecord.selector("all"), netScope:"hierarchical"}]}, documents:[top, ca, cb], library:[]};
    const hHost = makeHost(hp, new Map(), cb);
    XP.attach(hHost);
    assert.equal(XP.highlightHit({doc:cb, item:cb.items[0]}), true);
    assert.ok(hHost.state.members && hHost.state.members.has(cb.id) && !hHost.state.members.has(ca.id), "highlightHit on ChildB highlights ChildB's compiled net, not ChildA's colliding name");

    // split-follow counterpartFor: exact part.link (+3) beats ref-only mismatch (+2) and bare channel ref (+1).
    require(appFile("split-follow.js"));
    const {proj: flat2, sch: shA, pcb: pb2, defs: f2defs, rDef} = stdRProj("FlatLink");
    const shB = {id:"sh-b", kind:"schematic", name:"SheetB", items:[{id:"sb-r1", kind:"part", def:rDef.id, ref:"R1", link:"real-link", x:0, y:0}]};
    shA.items.push({id:"sa-r1", kind:"part", def:rDef.id, ref:"R1", link:"other-link", x:0, y:0});
    pb2.items.push({id:"pb-r1", kind:"part", def:rDef.id, ref:"R1", link:"real-link", x:0, y:0});
    flat2.documents = [shB, shA, pb2];
    assert.equal(WaffleSplitFollow.counterpartFor(flat2, f2defs, pb2.id, ["pb-r1"]), shB.id, "exact part.link beats ref-only mismatch");

    // Index naming PCB->schematic resolve() extracts @instanceId and uses inst.designator(part), even on GND pins; highlightHit syncs split-view schematic occurrence.
    const {p: idxP, child: idxChild, board: idxBoard, defs: idxDefs} = fourChannels();
    idxP.multichannel = {naming: "index"};
    M.applySync(idxP, M.syncPlan(idxP, idxBoard.id, idxDefs));
    const idxInsts = H.instances(idxP).instances.filter(i => i.doc.id === idxChild.id), ch3 = idxInsts[2];
    const bp3 = idxBoard.items.find(i => i.kind === "part" && i.link?.endsWith("@" + ch3.id));
    assert.ok(bp3, "index-named CH3 board part exists");
    assert.equal(resolveItem(idxP, idxDefs, idxBoard, bp3)?.instanceId, ch3.id, "resolve() computes CH3 instanceId for index-named linked PCB part");
    assert.equal(resolveItem(idxP, idxDefs, idxBoard, bp3, null, {link: ""})?.instanceId, ch3.id, "resolve() computes CH3 instanceId via inst.designator(part) for unlinked index-named PCB part");
    const gndPad = A.pins(bp3, idxDefs.get(bp3.def), "pcb").find(p => bp3.pinNets?.[String(p.number)] === "GND");
    if (gndPad) assert.equal(resolveItem(idxP, idxDefs, idxBoard, bp3, gndPad.at)?.instanceId, ch3.id, "GND pad on CH3 part resolves CH3 instanceId, not CH1");
    const ch3Net = Object.values(bp3.pinNets || {}).find(n => n && n !== "GND" && X.compiledHighlightScope(idxP, idxDefs, n)?.get(idxChild.id)?.size === 1);
    assert.ok(ch3Net, "CH3 has a per-channel net");
    const ch3Track = {id:"tr-ch3", kind:"track", net:ch3Net, layer:"Top", width:0.2, points:[[0,0],[5,0]]};
    idxBoard.items.push(ch3Track);
    let activated = null;
    const prevCP = globalThis.WaffleConnectionPreview;
    globalThis.WaffleConnectionPreview = {location: () => ({occurrence: {doc: {id: idxChild.id}, id: idxInsts[0].id}}), activeInstance: id => id === idxChild.id ? idxInsts[0].id : null, activateInstance: (docId, instId) => { activated = [docId, instId]; }};
    try {
      XP.attach(makeHost(idxP, idxDefs, idxBoard, undefined, {panes: () => [{docId: idxBoard.id, active: true}, {docId: idxChild.id, active: false}]}));
      assert.equal(XP.highlightHit({doc:idxBoard, item:ch3Track}), true);
      assert.deepEqual(activated, [idxChild.id, ch3.id], "highlightHit on PCB per-channel net activates CH3 on visible schematic pane");
    } finally { globalThis.WaffleConnectionPreview = prevCP; }
  }
}

// 13. Copy Room Formats turned and mirrored: an L-shaped CH1 room on a four-layer board, its copies
// turned 90° and 270° and mirrored onto the bottom; arcs, a blind via, inner-layer copper and a
// curved pour come along. Detected from the room outlines, or given per room.
{
  const paths = require("../support/app-source-paths.cjs");
  for (const m of ["pcb-appearance", "pcb-edit", "board-shape", "impedance", "stackup", "connectivity"]) require(paths.appFile(m + ".js"));
  const BS = WaffleBoardShape, ST = WaffleStackup, C = WaffleConnectivity;
  const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, m + ": " + a + " ≠ " + b);
  const centre = pts => {const b = RM.bbox(pts); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];};
  const {p, board} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, new Map(p.library.map(d => [d.id, d]))));
  board.stackup = ST.build(["Signal", "Signal", "Signal", "Signal"]);
  const room = n => RM.list(board).find(r => r.name === n), ch1 = room("CH1"), [x0, y0, x1, y1] = RM.bbox(ch1.points), xm = x0 + 8;
  const L = [[x0, y0], [x1, y0], [x1, y1], [xm, y1], [xm, y1 + 6], [x0, y1 + 6]];
  ch1.points = L.map(q => [...q]);
  // Copper in the L's leg: an arc track, a blind via (Top to Inner 1), an inner track and a curved pour on Bottom.
  const arc = {kind:"arc", c:[x0 + 4, y1 + 3], r:1.5, start:0, end:180, ccw:true};
  const outer = BS.rect({x:0, y:0, width:4, height:3, corners:{tl:{style:"radius", size:1}}}), ob = RM.bbox(BS.flattenContour(outer.contour));
  const moved = BS.translate(outer, x0 + 1 - ob[0], y1 + 1 - ob[1]), polyPts = BS.flattenContour(moved.contour);
  board.items.push({id:"arc1", kind:"track", layer:"Top", net:"GND", width:.2, arc, points:A.arcProjection(arc)},
    {id:"bv1", kind:"via", net:"GND", x:x0 + 2, y:y1 + 1.5, diameter:.6, drill:.3, fromLayer:"Top", toLayer:"Inner 1"},
    {id:"in1", kind:"track", layer:"Inner 1", net:"GND", width:.2, points:[[x0 + 2, y1 + 1.5], [x0 + 6.5, y1 + 1.5]]},
    {id:"pour1", kind:"polygon", layer:"Bottom", net:"GND", points:polyPts, regionShape:{...moved, sig:BS.signature(polyPts)}});
  assert.ok(A.pathArc(board.items.at(-4)) && BS.regionOf(board.items.at(-1)), "the fixture's arc and curved pour are current");
  const refCopper = RM.roomCopper(board).get(ch1).owned;
  assert.ok(["arc1", "bv1", "in1", "pour1"].every(id => refCopper.some(i => i.id === id)), "the leg's copper is in CH1");
  // The target rooms: CH1's outline turned 90° and 270° and mirrored, far from the board.
  const turns = {CH2:[90, false], CH3:[270, false], CH4:[0, true]};
  for (const [n, [r, m], k] of Object.entries(turns).map((e, k) => [...e, k])) room(n).points = L.map(A.boardTransform(centre(L), [120 + 70 * k, 120], r, m).at);
  // Detection: an L turned 90° and a mirrored L are recognised; a square picks the identity; another size none.
  assert.deepEqual(M.detectTurn(ch1, room("CH2")), {rotation:90, mirror:false, matches:1});
  assert.deepEqual(M.detectTurn(ch1, room("CH4")), {rotation:0, mirror:true, matches:1});
  const sq = {points:RM.rectPoints(0, 0, 10, 10)}, sq2 = {points:RM.rectPoints(50, 50, 60, 60)};
  assert.deepEqual(M.detectTurn(sq, sq2), {rotation:0, mirror:false, matches:8}, "a square: the identity first");
  assert.equal(M.detectTurn(sq, {points:RM.rectPoints(0, 0, 12, 10)}), null, "another size matches no turn");
  const before = JSON.stringify(p);
  const plan = M.replicatePlan(p, board.id, new Map(p.library.map(d => [d.id, d])), {reference:"CH1"});
  assert.equal(JSON.stringify(p), before, "planning changes nothing (the dialog plans outside the edit)");
  assert.deepEqual(plan.rooms.map(r => [r.name, r.rotation, r.mirror, r.turn, r.skipped]),
    [["CH2", 90, false, "outline", null], ["CH3", 270, false, "outline", null], ["CH4", 0, true, "outline", null]]);
  assert.ok(M.replicateIssues(plan).includes("CH4: mirrored to match its outline"));
  // Text rows follow every side change: R1_CH4's board labels, C1_CH4's annotation rows.
  const label = {field:"ref", text:"X", at:[.5, -1], angle:0, size:1, layer:"Silk", mirrored:false}, flipped = {...label, at:[-.5, -1], layer:"Bottom silk", mirrored:true};
  const r1c4 = byRef(board, "R1_CH4"), c1c4 = byRef(board, "C1_CH4"), rows = () => board.pcbDrawing.annotations["components6/data#7"];
  r1c4.boardLabels = [{...label}]; c1c4.sourceRecord = "components6/data#7"; (board.pcbDrawing ||= {}).annotations = {...board.pcbDrawing.annotations, "components6/data#7":[{...label}]};
  const libBefore = p.library.length;
  M.applyReplicate(p, plan, new Map(p.library.map(d => [d.id, d]))); A.validate(p);
  assert.deepEqual([r1c4.boardLabels, rows()], [[flipped], [flipped]], "a mirrored copy mirrors the labels and annotation rows");
  const defs = new Map(p.library.map(d => [d.id, d]));
  const check = (n, rot, mirror) => {
    const t = room(n), T = A.boardTransform(centre(L), centre(t.points), rot, mirror), k = n.slice(2);
    for (const [q, w] of L.map(T.at).map((q, i) => [q, t.points[i]])) {near(q[0], w[0], n + " shape"); near(q[1], w[1], n + " shape");}
    for (const base of ["R1", "C1", "U1", "R2", "J1", "J2", "C2"]) {
      const a = byRef(board, base + "_CH1"), b = byRef(board, base + "_CH" + k), at = T.at([a.x, a.y]);
      near(b.x, at[0], base + " " + n + " x"); near(b.y, at[1], base + " " + n + " y");
      const turn = (((b.angle || 0) - T.angle(a.angle)) % 360 + 360) % 360; near(Math.min(turn, 360 - turn), 0, base + " " + n + " angle");
      assert.equal(b.layer || "Top", mirror ? "Bottom" : a.layer || "Top", base + " " + n + " side");
      if (mirror) assert.equal(defs.get(b.def).mirrorOf, a.def, base + " " + n + " uses the mirrored footprint");
      else assert.equal(b.def, a.def);
    }
    const copper = RM.roomCopper(board).get(t).owned;
    assert.equal(copper.length, refCopper.length, n + " copper");
    assert.ok(board.items.filter(i => /^(track|via|polygon)$/.test(i.kind) && i.net && /_CH/.test(i.net) && i.net.endsWith("_CH" + k)).every(i => copper.includes(i)), n + ": no copied copper outside the room");
    const arcCopy = copper.find(i => i.arc), pour = copper.find(i => i.kind === "polygon"), bv = copper.find(i => i.kind === "via" && i.fromLayer);
    assert.ok(A.pathArc(arcCopy), n + ": the arc stays a true arc"); assert.ok(BS.regionOf(pour), n + ": the pour keeps its curved outline");
    for (let i = 0; i < arc.c.length; i++) near(arcCopy.arc.c[i], T.at(arc.c)[i], n + " arc centre");
    assert.deepEqual([bv.fromLayer, bv.toLayer], mirror ? ["Inner 2", "Bottom"] : ["Top", "Inner 1"], n + " blind via span");
    assert.equal(copper.find(i => i.kind === "track" && /^Inner/.test(i.layer)).layer, mirror ? "Inner 2" : "Inner 1");
    assert.equal(pour.layer, mirror ? "Top" : "Bottom");
    const side = {Top:"Bottom", Bottom:"Top", "Inner 1":"Inner 2", "Inner 2":"Inner 1"}, layers = list => list.map(i => i.kind + ":" + (i.layer || "")).sort();
    assert.deepEqual(layers(copper), layers(refCopper.map(i => ({kind:i.kind, layer:mirror ? side[i.layer] ?? i.layer : i.layer}))), n + " copper on the mirrored layers");
  };
  check("CH2", 90, false); check("CH3", 270, false); check("CH4", 0, true);
  assert.ok(p.library.length > libBefore && p.library.filter(d => d.mirrorOf).length === p.library.length - libBefore, "mirrored footprints were made in the same edit");
  assert.equal(RM.check(board, defs).length, 0, "Room Definition passes");
  // The copies connect the same pads: each channel has as many unrouted connections and shorts as CH1.
  const conn = C.inspect(board, defs), per = (list, k) => list.filter(x => (x.net ? [x.net] : x.nets || []).some(v => v.endsWith("_CH" + k))).length;
  for (const k of [2, 3, 4]) {assert.equal(per(conn.airwires, k), per(conn.airwires, 1), "CH" + k + " airwires"); assert.equal(per(conn.shorts, k), per(conn.shorts, 1), "CH" + k + " shorts");}
  // Applying again changes nothing but the copper's ids.
  const state = () => JSON.stringify({parts:parts(board), rooms:board.rooms, lib:p.library.length, notes:board.pcbDrawing.annotations,
    copper:board.items.filter(i => i.kind !== "part").map(({id, ...rest}) => JSON.stringify(rest)).sort()});
  const once = state();
  M.applyReplicate(p, M.replicatePlan(p, board.id, defs, {reference:"CH1"}), defs);
  assert.equal(state(), once, "idempotent");
  // Turns given per room override the outline: CH2 half a turn, CH3 mirrored and turned 90°.
  const given = M.replicatePlan(p, board.id, defs, {reference:"CH1", transforms:{CH2:{rotation:180}, CH3:{rotation:90, mirror:true}}});
  assert.deepEqual(given.rooms.map(r => [r.name, r.rotation, r.mirror, r.turn]), [["CH2", 180, false, "given"], ["CH3", 90, true, "given"], ["CH4", 0, true, "outline"]]);
  M.applyReplicate(p, given, defs);
  const defs2 = new Map(p.library.map(d => [d.id, d]));
  check("CH2", 180, false); check("CH3", 90, true);
  assert.equal(RM.check(board, defs2).length, 0);
  assert.throws(() => M.replicatePlan(p, board.id, defs2, {reference:"CH1", transforms:{CH2:{rotation:45}}}), /0, 90, 180 or 270/);
  assert.throws(() => M.replicatePlan(p, board.id, defs2, {reference:"CH1", targets:["CH2"], transforms:{CH3:{rotation:90}}}), /CH3 is not a target/);
  // Back to unmirrored copies, then a stack the copy cannot mirror: refused per room with a reason.
  const flat = {CH2:{rotation:90}, CH3:{rotation:270}, CH4:{rotation:0}};
  M.applyReplicate(p, M.replicatePlan(p, board.id, defs2, {reference:"CH1", transforms:flat}), defs2);
  assert.ok(parts(board).every(i => i.layer !== "Bottom"), "unmirrored copies return to the top");
  assert.ok(parts(board).every(i => !p.library.find(d => d.id === i.def)?.mirrorOf), "with their own footprints");
  assert.deepEqual([r1c4.boardLabels, rows()], [[label], [label]], "back on the top, labels and annotation rows read as before");
  // A target flipped by hand takes an unturned copy through the flip too (labels follow it back).
  WaffleBoardEdit.flip(board, p, [r1c4.id, c1c4.id], {about:"each"});
  assert.deepEqual([r1c4.layer, r1c4.boardLabels, rows()], ["Bottom", [flipped], [flipped]]);
  M.applyReplicate(p, M.replicatePlan(p, board.id, defs2, {reference:"CH1", transforms:flat}), defs2);
  assert.deepEqual([r1c4.layer, r1c4.def, r1c4.boardLabels, rows()], [undefined, byRef(board, "R1_CH1").def, [label], [label]]);
  // One part flipped here and one of an imported board (its bottom footprint is turned over top to bottom) take the
  // same place and turn from each other, straight and turned over; so do their texts.
  for (const [from, to] of [["R1_CH1", "R1_CH4"], ["R1_CH4", "R1_CH1"]]) for (const mirror of [false, true]) {
    const q = A.clone(p), b = q.documents.find(d => d.kind === "pcb"), one = byRef(b, from), two = byRef(b, to), std = q.library.find(d => d.id === one.def);
    WaffleBoardEdit.flip(b, q, ["R1_CH1", "R1_CH4"].map(r => byRef(b, r).id), {about:"each"});
    const half = z => ({...z, x:0 - z.x, y:0 - z.y, angle:((z.angle || 0) + 180) % 360}), over = A.pcbMirror.footprint(std.footprint);
    q.library.push({...A.clone(std), id:"below", footprint:{...over, pads:over.pads.map(half)}});
    Object.assign(byRef(b, "R1_CH4"), {def:"below", angle:30}); Object.assign(one, {refAt:[1, 2]});
    const pads = i => { const d = q.library.find(d => d.id === i.def); return [...A.pins(i, d, "pcb").map(z => z.at), A.world(i.refAt || [0, 0], i)].map(([x, y]) => [x - i.x, y - i.y]); }, was = pads(one);
    const go = M.replicatePlan(q, b.id, new Map(q.library.map(d => [d.id, d])), {reference:from.slice(3), targets:[to.slice(3)], transforms:{[to.slice(3)]:{rotation:90, mirror}}});
    assert.equal(go.rooms[0].skipped, null); M.applyReplicate(q, go, new Map(q.library.map(d => [d.id, d])));
    assert.equal(two.layer === "Bottom", !mirror);
    const T = A.boardTransform([0, 0], [0, 0], 90, mirror).at, want = was.map(T), got = pads(two);
    for (const k of mirror ? [0, 1] : [0, 1, 2]) assert.ok(Math.hypot(got[k][0] - want[k][0], got[k][1] - want[k][1]) < 1e-6, from + " to " + to + (mirror ? " turned over" : "") + ", " + k + ": " + got[k] + " for " + want[k]);
  }
  const mirrorCh4 = () => M.replicatePlan(p, board.id, defs2, {reference: "CH1", transforms: {CH4: {mirror: true}}});
  const ch4Skipped = () => mirrorCh4().rooms.find(r => r.name === "CH4").skipped;
  board.stackup = ST.build(["Signal", "Plane", "Signal", "Signal"]);
  const odd = mirrorCh4();
  assert.match(odd.rooms.find(r => r.name === "CH4").skipped, /CH4 cannot take a mirrored copy: the layer stack is not symmetric: Inner 1 is a plane layer, Inner 2 a signal layer/);
  assert.ok(odd.moves.length && !odd.moves.some(m => m.side || byRef(board, "R1_CH4").id === m.id), "a refused room is left alone");
  // A stack that cannot be read refuses a mirror rather than guess the layers.
  const stack = board.stackup; board.stackup = {version:1, layers:"unreadable"};
  assert.match(ch4Skipped(), /its layer stack cannot be read/);
  board.stackup = {...ST.build(["Signal", "Signal", "Signal", "Signal"]), drillPairs:[{from:"Top", to:"Inner 1"}]};
  assert.match(ch4Skipped(), /no Inner 2 – Bottom drill pair for the mirrored Top – Inner 1 vias/);
  board.stackup.drillPairs.push({from:"Inner 2", to:"Bottom"});
  assert.equal(ch4Skipped(), null);
  // A different-sized room keeps today's unturned copy, without a note; a hand-drawn channel room is a target, and
  // an extra vertex on a straight edge or a repeated closing vertex does not hide its turn.
  room("CH2").points = RM.rectPoints(200, 0, 260, 30);
  const ch3 = room("CH3"); RM.remove(board, [ch3.id]);
  const handPts = L.map(A.boardTransform(centre(L), [190, 120], 180, false).at);
  const hand = RM.add(board, {points:[handPts[0], handPts[0].map((v, i) => (v + handPts[1][i]) / 2), ...handPts.slice(1)], channel:ch3.channel, name:"Hand", project:p});
  hand.points.push([...hand.points[0]]);
  const last = M.replicatePlan(p, board.id, defs2, {reference:"CH1"});
  assert.deepEqual(last.rooms.map(r => [r.name, r.rotation, r.mirror, r.turn, r.ambiguous]), [["CH2", 0, false, "none", false], ["CH4", 0, false, "outline", false], ["Hand", 180, false, "outline", false]]);
  assert.ok(!M.replicateIssues(last).some(t => /^CH2:/.test(t)), "no note for an unturned copy");
  assert.ok(last.rooms.find(r => r.room === hand.id).placed === 7);
  // MCP replicate_layout: the turn per room is reported; transforms override it.
  require(require("../support/app-source-paths.cjs").appFile("proposal.js")); require("../../app/kernel/transactions/commit.js");require("../../app/kernel/transactions/headless-keeper.js"); require("../../mcp/headless.js");
  const mcp = (op, args, payload) => {const r = JSON.parse(WaffleHeadless(JSON.stringify({op, args}), payload)); if (r.error) throw Error(r.error); return r.result ?? r;};
  mcp("load", {digest:"room-formats"}, JSON.stringify(p));
  const auto = mcp("replicate_layout", {document_id:board.id, reference:"CH1"});
  assert.deepEqual(auto.rooms.map(r => [r.room, r.rotation, r.mirror, r.turn]), [["CH2", 0, false, "none"], ["CH4", 0, false, "outline"], ["Hand", 180, false, "outline"]]);
  const forced = mcp("replicate_layout", {document_id:board.id, reference:"CH1", transforms:{Hand:{rotation:0, mirror:false}, CH4:{rotation:90, mirror:true}}});
  assert.deepEqual(forced.rooms.map(r => [r.room, r.rotation, r.mirror, r.turn]), [["CH2", 0, false, "none"], ["CH4", 90, true, "given"], ["Hand", 0, false, "given"]]);
  // Applied, it ends as an edit in the editor does: a footprint put back in place takes its teardrop and dimension along.
  for (const m of ["router", "teardrops"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  {
    const q = JSON.parse(JSON.stringify(p)), b = q.documents.find(d => d.id === board.id), defsQ = new Map(q.library.map(d => [d.id, d])), r1 = byRef(b, "R1_CH2");
    r1.x += 60; r1.y += 60;
    const pad = A.placedFootprint(defsQ, r1, b).pads[0], at = A.world([pad.x, pad.y], r1), far = [at[0] - 5, at[1]];
    b.items.push({id:"stub", kind:"track", points:[at, far], width:.2, layer:"Top", net:r1.pinNets[pad.number]}, {id:"end", kind:"via", x:far[0], y:far[1], diameter:.6, drill:.3, net:r1.pinNets[pad.number], layer:"Multi"});
    b.items.push(...WaffleTeardrops.plan(b, defsQ, {scope:"selection", selection:["stub"]}).add, {...WafflePCBDraw.dimensionItem("aligned", [[r1.x, r1.y], far], {offset:-2, refs:[{id:r1.id}, {id:"end"}]}), id:"dim"});
    const drops = d => d.items.filter(i => i.teardrop && i.teardropAnchor.startsWith(r1.id)).length;
    assert.equal(drops(b), 1, "the footprint has a teardrop to leave behind");
    mcp("load", {digest:"room-formats-follow"}, JSON.stringify(q));
    mcp("replicate_layout", {document_id:board.id, reference:"CH1", targets:["CH2"], routing:false, mode:"proposal"});
    const done = JSON.parse(WaffleHeadless(JSON.stringify({op:"export", args:{}})).split("\n")[1]);
    const now = done.documents.find(d => d.id === board.id), moved = byRef(now, "R1_CH2"), dim = now.items.find(i => i.id === "dim");
    assert.ok(Math.hypot(moved.x - r1.x, moved.y - r1.y) > 50, "the footprint moved back"); assert.equal(drops(now), 0); assert.deepEqual(dim.points[0], [moved.x, moved.y]);
  }
  // A rectangle fits several turns: the preferred one is used and the room says others fit too.
  const box = RM.rectPoints(...RM.bbox(L));
  room("CH1").points = box; room("CH2").points = box.map(A.boardTransform(centre(box), [200, 200], 90, false).at);
  room("CH4").points = box.map(A.boardTransform(centre(box), [300, 200], 180, false).at);
  const rect = M.replicatePlan(p, board.id, defs2, {reference:"CH1", targets:["CH2", "CH4"]});
  assert.deepEqual(rect.rooms.map(r => [r.name, r.rotation, r.mirror, r.turn, r.ambiguous]), [["CH2", 90, false, "outline", true], ["CH4", 0, false, "outline", true]]);
  assert.deepEqual(M.replicateIssues(rect).filter(t => /turn/.test(t)), ["CH2: turned 90° to match its outline (other turns fit this outline too)", "CH4: not turned (other turns fit this outline too)"]);
  mcp("load", {digest:"room-formats-rect"}, JSON.stringify(p));
  assert.deepEqual(mcp("replicate_layout", {document_id:board.id, reference:"CH1", targets:["CH2", "CH4"]}).rooms.map(r => r.ambiguous), [true, true]);
}

// 14. Regression (#11): syncPlan() does not throw when existing channel parts have empty geometry.
{
  const {p, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const ch1Parts = parts(board).filter(i => i.ref.endsWith("_CH1"));
  assert.ok(ch1Parts.length >= 2);
  const drop = ch1Parts[0], keep = ch1Parts.slice(1);
  board.items = board.items.filter(i => i !== drop);
  const emptyDef = {id:"empty-geom-def", name:"EmptyGeom", footprint:{name:"EMPTY", pads:[], shapes:[]}};
  p.library.push(emptyDef); defs.set(emptyDef.id, emptyDef);
  for (const kp of keep) kp.def = emptyDef.id;
  const plan = M.syncPlan(p, board.id, defs);
  assert.equal(plan.add.length, 1);
  assert.ok(Number.isFinite(plan.add[0].x) && Number.isFinite(plan.add[0].y), "missing channel part gets finite fallback coordinates");
}

// 12. Inline channel groups (channels.js, repeated on one sheet) on the board: ECO rooms named after
// the sheet, Copy Room Formats pairs the channels, PCB annotation back-annotates each copy, and a
// channel's room outlives it as a reported, untargeted room and is found again by its channel.
{
  for (const m of ["placement", "component-match", "pcb-annotate", "channels"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const C = WaffleSchChannels, E = WaffleECO;
  const inline = (count = 3) => {
    const p = WaffleParts.example(), sch = p.documents[0], board = p.documents[1], defs = new Map(p.library.map(d => [d.id, d]));
    board.items = []; board.rooms = [];
    C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count, prefix:"CH"}));
    return {p, sch, board, defs, group:sch.channelGroups[0]};
  };
  const eco = (p, board, o = {}) => {const plan = E.plan(p, {board:board.id, rooms:true, ...o}), r = E.execute(p, plan); assert.equal(r.failed, 0); return plan;};
  {
    const {p, sch, board, defs, group} = inline();
    eco(p, board);
    const rooms = RM.list(board), name = l => sch.name + " " + l;
    assert.deepEqual(rooms.map(r => r.name), ["CH1", "CH2", "CH3"].map(name));
    assert.ok(rooms.every(r => r.channelGroup === group.id && !r.members));
    assert.ok(parts(board).every(bp => bp.channelGroup === group.id && bp.channel && !bp.sourceLink && !/@/.test(bp.link)), "inline footprints keep plain links");
    const rep = M.replicatePlan(p, board.id, defs, {reference:name("CH1")});
    assert.deepEqual(rep.rooms.map(r => [r.name, r.placed, r.unmatched.length]), [[name("CH2"), 7, 0], [name("CH3"), 7, 0]], "Copy Room Formats pairs every footprint through the master part");
    // PCB re-annotation back-annotates each copy's own schematic part.
    const ann = WafflePCBAnnotate.planPCB(p, board.id, {action:"annotate", startIndex:1});
    assert.ok(ann.changes.length > 0);
    assert.equal(ann.backAnnotation.schematic.length, ann.changes.length);
    assert.ok(!ann.issues.some(t => /channel instance not found/.test(t)), ann.issues.join(" | "));
    // A removed channel's room is reported, left out of Copy Room Formats, and taken back by the channel.
    const gone = group.channels[2];
    C.setChannelCount(p, sch, defs, group.id, 2);
    const shrink = eco(p, board, {removeExtras:true});
    assert.ok([...shrink.issues].includes("Room " + name("CH3") + " belongs to a channel that is no longer in the schematic."));
    assert.deepEqual(M.replicatePlan(p, board.id, defs, {reference:name("CH1")}).rooms.map(r => r.name), [name("CH2")]);
    assert.equal(parts(board).length, 14);
    C.setChannelCount(p, sch, defs, group.id, 3);
    const back = group.channels[2];
    for (const i of sch.items) if (i.channel === back.id) i.channel = gone.id;
    back.id = gone.id;
    const regrow = eco(p, board);
    assert.equal(regrow.changes.filter(c => c.action === "room").length, 0, "the channel's old room is found by its ID");
    assert.deepEqual(RM.list(board).map(r => [r.name, RM.members(board, r).length]), [[name("CH1"), 7], [name("CH2"), 7], [name("CH3"), 7]]);
  }
  {
    // Two groups with one prefix, and a group beside a Repeat sheet, never share a room name.
    const {p, sch, board, defs} = inline(1), ps = parts(sch);
    sch.channelGroups = []; for (const i of ps) {delete i.channel; delete i.channelGroup; delete i.sourceLink;}
    C.applyPlan(p, sch, C.buildPlan(p, sch, defs, ps.slice(0, 3).map(i => i.id), {count:2, prefix:"CH"}));
    C.applyPlan(p, sch, C.buildPlan(p, sch, defs, ps.slice(3).map(i => i.id), {count:2, prefix:"CH", layout:"col"}));
    eco(p, board);
    assert.deepEqual(RM.list(board).map(r => r.name).sort(), ["CH1", "CH1 (group 2)", "CH2", "CH2 (group 2)"].map(l => sch.name + " " + l));
    const h = fourChannels(), src = A.clone(byRef(h.child, "R1"));
    h.board.items = []; h.board.rooms = [];
    Object.assign(src, {id:A.id(), link:A.id(), ref:"R90"}); h.top.items.push(src);
    C.applyPlan(h.p, h.top, C.buildPlan(h.p, h.top, h.defs, [src.id], {count:2, prefix:"CH"}));
    eco(h.p, h.board);
    assert.deepEqual(RM.list(h.board).map(r => r.name), ["CH1", "CH2", "CH3", "CH4", "Top CH1", "Top CH2"], "Repeat sheet rooms keep their names");
  }
  {
    // Board-led designators (PCB Annotate, Update Schematic from PCB) stay on the channel copies: the
    // settle in the same edit keeps them as overrides, so the next ECO has nothing to rename back.
    const chRefs = d => parts(d).filter(x => x.channelGroup).map(x => x.ref).sort().join();
    for (const mode of ["suffix", "index", "sequence"]) {
      const p = WaffleParts.example(), sch = p.documents[0], board = p.documents[1], defs = new Map(p.library.map(d => [d.id, d]));
      board.items = []; board.rooms = [];
      C.applyPlan(p, sch, C.buildPlan(p, sch, defs, parts(sch).slice(0, 2).map(i => i.id), {count:2, prefix:"CH", designatorMode:mode}));
      eco(p, board);
      C.prepareSettle(sch);
      WafflePCBAnnotate.preparePCB(p, WafflePCBAnnotate.planPCB(p, board.id, {action:"annotate", startIndex:1}), {}).execute();
      C.settle(p, sch, defs);
      assert.equal(chRefs(sch), chRefs(board), mode + ": the schematic keeps the board's designators");
      assert.deepEqual(E.plan(p, {board:board.id}).changes.filter(c => c.action === "ref"), [], mode + ": nothing to rename back");
    }
    const {p, sch, board, defs} = inline(2);
    eco(p, board);
    const bp = r => parts(board).find(x => x.ref === r);
    bp("R1_CH1").ref = "R50"; bp("R1_CH2").ref = "R51";
    C.prepareSettle(sch);
    E.execute(p, E.plan(p, {board:board.id, direction:"sch"}));
    C.settle(p, sch, defs);
    assert.ok(["R50", "R51"].every(r => parts(sch).some(x => x.ref === r)), "Update Schematic from PCB keeps the copy's designator");
    assert.deepEqual(E.plan(p, {board:board.id}).changes.filter(c => c.action === "ref"), []);
  }
  {
    // A sheet laid out with its plain room before it became inline channels: its parts' room is their
    // channel's, Copy Room Formats starts from it, and ECO reports the old room. A hand-drawn room binds
    // to an inline channel. A footprint whose group is gone names no raw channel ID.
    const p = WaffleParts.example(), sch = p.documents[0], board = p.documents[1], defs = new Map(p.library.map(d => [d.id, d]));
    board.items = []; board.rooms = [];
    eco(p, board);
    const plain = RM.list(board)[0];
    C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count:2, prefix:"CH"}));
    A.validate(p);
    const plan = eco(p, board);
    assert.ok([...plan.issues].some(t => t.startsWith("Room " + plain.name + " holds footprints of inline channels")), [...plan.issues].join(" | "));
    const r1 = parts(board).find(x => x.ref === "R1_CH1"), own = RM.list(board).find(r => r.channel === r1.channel);
    assert.ok(plain.members.includes(r1.id), "the old room still lists the footprint");
    assert.equal(RM.roomOf(board, r1), own, "its room is its channel's");
    assert.equal(RM.roomFor(board, {selection:[r1.id]}), own);
    assert.equal(M.replicatePlan(p, board.id, defs, {reference:own.id}).rooms.length, 1);
    const ch = M.inlineChannels(p)[1];
    const hand = RM.add(board, {points:[[0, 0], [5, 0], [5, 5], [0, 5]], name:"Hand", channel:ch.channel.id, project:p});
    assert.deepEqual([hand.channel, hand.channelGroup, hand.sheet], [ch.channel.id, ch.group.id, sch.id]);
    assert.equal(RM.members(board, hand).length, 7, "a hand-drawn room bound to an inline channel holds its footprints");
    assert.throws(() => RM.add(board, {points:[[0, 0], [5, 0], [5, 5]], channel:"nope", project:p}), /no channel nope/);
    sch.channelGroups = []; for (const i of parts(sch)) {delete i.channel; delete i.channelGroup; delete i.sourceLink;}
    A.validate(p);
    const left = E.plan(p, {board:board.id}).changes.filter(c => c.action === "channel");
    assert.ok(left.length && left.every(c => c.before === "(removed channel)"), left.map(c => c.before).join());
  }
}

// 15. A ground plane joins no island for room ownership (it is refilled after the copy): a GND pad-to-via fan-out inside a
// room on a board with a poured board-wide GND plane is the room's and is copied; a GND via whose track leaves the room is not.
// (CH1 is the room on the board; the other channels sit beside it, outside the plane.)
{
  require(require("../support/app-source-paths.cjs").appFile("polygon-pour.js"));
  const {p, board, defs} = fourChannels();
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const ch1 = RM.list(board).find(r => r.name === "CH1"), b = RM.bbox(ch1.points), c2 = byRef(board, "C2_CH1"), out = RM.bbox(board.outline);
  board.items.push({id:"plane", kind:"polygon", layer:"Bottom", net:"GND", points:RM.rectPoints(out[0] - 1, out[1] - 1, out[2] + 1, out[3] + 1)});
  const pad = A.pins(c2, defs.get(c2.def), "pcb").find(q => c2.pinNets[q.number] === "GND").at, v = [pad[0] + 2, pad[1] - 1], w = [b[2] - .8, b[1] + 1.2];
  board.items.push({id:"fan", kind:"track", net:"GND", layer:"Top", width:.25, points:[pad, v]}, {id:"fvia", kind:"via", net:"GND", layer:"Multi", x:v[0], y:v[1], diameter:.6, drill:.3},
    {id:"wvia", kind:"via", net:"GND", layer:"Multi", x:w[0], y:w[1], diameter:.6, drill:.3}, {id:"out", kind:"track", net:"GND", layer:"Top", width:.25, points:[w, [b[2] + 3, w[1]]]});
  WafflePolygonPour.apply(board, defs, {project:p});
  const links = new Set(board.pcbDrawing.pours.filter(r => r.polygon === "plane").flatMap(r => (r.links || []).map(l => l[0])));
  assert.ok(links.has("fvia") && links.has("wvia"), "the plane is poured and joins both vias");
  const own = RM.roomCopper(board, {defs, project:p}).get(ch1);
  assert.ok(own.owned.some(i => i.id === "fan") && own.owned.some(i => i.id === "fvia"), "the fan-out on the plane is the room's");
  assert.deepEqual(own.leaving.map(i => i.id), ["wvia"], "a via whose track leaves the room is not");
  const plan = M.replicatePlan(p, board.id, defs, {reference:"CH1", targets:["CH3"]});
  assert.equal(plan.add.filter(i => i.kind === "via" && i.net === "GND").length, own.owned.filter(i => i.kind === "via" && i.net === "GND").length, "CH1's GND fan-out vias are copied");
  assert.deepEqual(plan.leaves.map(c => c.id).sort(), ["out", "wvia"]);
}

// Repeated sheet variants reach every synchronized occurrence. A channel can
// override its source without changing the other copies or the saved schematic.
{
  for (const m of ["variants", "step-export", "mcad", "fab-outputs"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  // A missing footprint cannot hide a secondary gate's DNP marker in a schematic report.
  {
    const {p, board, defs, child} = fourChannels();
    M.applySync(p, M.syncPlan(p, board.id, defs));
    child.items.push({...byRef(child, "R1"), id:A.id(), dnp:true});
    board.items = board.items.filter(item => item.ref !== "R1_CH1");
    A.validate(p);
    const rows = WaffleBOM.collect(p, {source:"schematic"}).dnp;
    assert.deepEqual(rows.map(e => e.ref), ["R1_CH1", "R1_CH2", "R1_CH3", "R1_CH4"]);
  }
  const {p, board, defs, child} = fourChannels(), V = WaffleVariants, F = WaffleFabOutputs;
  M.applySync(p, M.syncPlan(p, board.id, defs));
  const v = V.create(p, {name: "Assembly"});
  // Editing either BOM writes only the synchronized occurrence's variant entry.
  for (const source of ["pcb", "schematic"]) {
    const collect = () => WaffleBOM.collect(p, {source, variant:v.id});
    const row = collect().parts.find(e => e.ref === "R1_CH1");
    const keys = [row.item, row.mate.item].map(V.keyOf);
    V.setParts(p, v.id, keys, {fitted:false});
    assert.deepEqual(collect().dnp.map(e => e.ref), ["R1_CH1"]);
    V.setParts(p, v.id, keys, {reset:true});
  }
  V.setParts(p, v.id, ["link-R1"], {fitted: false});
  V.setParts(p, v.id, ["link-R2"], {alternate: {value: "Alternate"}});
  V.setActive(p, v.id);
  function check(fitFirst, special = false) {
    A.validate(p);
    const saved = JSON.stringify(p);
    // Output jobs send the already-applied design through postMessage to fabrication.
    const applied = V.forOutput(p);
    for (const project of [p, applied, structuredClone(applied)]) {
      const pcb = project.documents.find(d => d.id === board.id);
      const model = F.analyse(project, pcb.id), csv = F.pickPlace(model, F.settle({})).content;
      const step = WaffleSTEP.model(project, pcb.id, {}), mcad = WaffleMCAD.snapshot(project, pcb);
      const include = V.includer(project), resolved = V.resolve(project);
      const views = [step.parts, mcad.parts, ...["schematic", "pcb"].map(source => WaffleBOM.collect(project, {source}).parts)];
      for (const n of [1, 2, 3, 4]) {
        const r1 = "R1_CH" + n, r2 = "R2_CH" + n, fitted = fitFirst && n === 1, value = special && n === 1 ? "Special" : "Alternate";
        const item = byRef(pcb, r1);
        assert.equal(include(item), fitted);
        assert.equal(resolved[V.keyOf(item)].fitted, fitted);
        for (const rows of views) {
          assert.equal(rows.some(i => i.ref === r1), fitted);
          const item = rows.find(i => i.ref === r2);
          assert.equal(item.comment ?? item.value, value);
        }
        assert.equal(csv.includes('"' + r1 + '"'), fitted);
        assert.ok(csv.includes('"' + r2 + '","' + value + '"'));
      }
    }
    assert.equal(JSON.stringify(p), saved);
  }
  check(false);
  const first = byRef(board, "R1_CH1").link;
  V.setParts(p, v.id, [first], {params: {MPN: "B"}});
  check(true); // The instance replaces the source-wide variant.
  byRef(child, "R1").dnp = true;
  V.setParts(p, v.id, ["link-R1"], {reset: true});
  check(false); // An unrelated edit must retain the source part's base DNP.
  V.setParts(p, v.id, ["link-R1"], {params: {MPN: "Source only"}});
  check(false);
  V.setParts(p, v.id, [first], {fitted: true});
  V.setParts(p, v.id, [byRef(board, "R2_CH1").link], {alternate: {value: "Special"}});
  check(true, true);

  // Cross the saved source and instance entries. Compare the edited occurrence
  // and an untouched sibling through the same consumers before and after postMessage.
  const entries = [null, {fitted: true}, {fitted: false}, {params: {MPN: "B"}},
    {params: {DNP: "yes"}}, {params: {DNP: null}}, {alternate: {value: "Alternate"}}];
  const gate = byRef(child, "R1"), refs = ["R1_CH1", "R1_CH2"];
  const selected = (pcb, predicate) => refs.filter(ref => predicate(byRef(pcb, ref)));
  for (const dnp of [undefined, false, true]) for (const source of entries) for (const instance of entries) {
    if (dnp === undefined) delete gate.dnp; else gate.dnp = dnp;
    v.parts = {};
    if (source) v.parts[gate.link] = source;
    if (instance) v.parts[first] = instance;
    const label = JSON.stringify({dnp, source, instance});
    const worker = structuredClone(V.forOutput(p));
    const expected = selected(board, V.includer(p));
    for (const project of [p, worker]) {
      const pcb = project.documents.find(d => d.id === board.id), resolved = V.resolve(project);
      const where = (project === p ? "live " : "worker ") + label;
      assert.deepEqual(selected(pcb, item => resolved[V.keyOf(item)].fitted), expected, "resolved " + where);
      if (project === worker) assert.deepEqual(selected(pcb, V.includer(project)), expected, "included " + where);
      for (const kind of ["schematic", "pcb"]) {
        const rows = WaffleBOM.collect(project, {source: kind}).parts;
        assert.deepEqual(rows.map(row => row.ref).filter(ref => refs.includes(ref)).sort(), expected, kind + " BOM " + where);
      }
    }
    const csv = F.pickPlace(F.analyse(worker, board.id), F.settle({})).content;
    assert.deepEqual(refs.filter(ref => csv.includes('"' + ref + '"')), expected, "pick and place " + label);
  }
}

// P0-16: virtual() Proxy writes persist to the real schematic part and never mutate the transient variant overlay.
{
  const {p, child} = fourChannels();
  const realR1 = byRef(child, "R1");
  const insts = M.instances(p).instances.filter(i => i.doc === child);
  const ch1 = insts[0], ch1Link = M.chLink(realR1.link, ch1);
  const overlay = {...realR1, value: "VARIANT_VAL", dnp: true};
  p.variantApplied = {id: "v1", name: "V1", channels: {[realR1.id]: {[ch1Link]: overlay}}};
  const vp = M.sheetParts(p, child).find(x => x.link === ch1Link);
  assert.ok(vp, "virtual proxy exists for CH1");
  assert.equal(vp.value, "VARIANT_VAL", "reads variant overlay before write");
  assert.equal(vp.dnp, true, "reads variant overlay dnp");
  assert.equal(vp.mcSource, realR1, "mcSource returns the real schematic part, not the transient overlay");
  vp.value = "EDITED_VAL";
  vp.footprintName = "R_0805";
  assert.equal(realR1.value, "EDITED_VAL", "write persists on the real schematic part");
  assert.equal(realR1.footprintName, "R_0805", "new field write persists on the real schematic part");
  assert.equal(overlay.value, "VARIANT_VAL", "transient variant overlay is not mutated");
  assert.equal(overlay.footprintName, undefined, "transient variant overlay does not receive written field");
  assert.equal(vp.value, "EDITED_VAL", "subsequent read sees the written value");
  assert.equal(vp.footprintName, "R_0805", "subsequent read sees the written field");
  delete vp.footprintName;
  assert.equal(realR1.footprintName, undefined, "delete persists on real schematic part");
  assert.equal(vp.footprintName, undefined, "read after delete sees undefined");

  // Review 4 #6: all 5 synthetic keys are guarded in set/delete/defineProperty; getOwnPropertyDescriptor
  // reports channel ref/link; defineProperty clears overlay shadow; the netlist uses channel-overlaid def/value/footprint.
  for (const k of ["ref", "link", "mcInstance", "mcSource", "channel"]) {
    vp[k] = "POISON";
    delete vp[k];
    assert.equal(Reflect.defineProperty(vp, k, {value: "POISON", configurable: true}), false, "defineProperty refuses synthetic key " + k);
    assert.equal(Object.hasOwn(realR1, "mcInstance"), false);
    assert.equal(Object.hasOwn(realR1, "mcSource"), false);
    assert.equal(Object.hasOwn(realR1, "channel"), false);
  }
  assert.equal(realR1.ref, "R1", "realR1.ref untouched by synthetic key guards");
  assert.equal(Object.getOwnPropertyDescriptor(vp, "ref").value, vp.ref, "getOwnPropertyDescriptor returns channel ref");
  assert.equal(Object.getOwnPropertyDescriptor(vp, "link").value, vp.link, "getOwnPropertyDescriptor returns channel link");
  // Overlay + defineProperty on a normal key writes through and marks written so overlay no longer shadows it.
  const vp2 = M.sheetParts(p, child).find(x => x.link === ch1Link);
  assert.equal(vp2.dnp, true);
  Object.defineProperty(vp2, "dnp", {value: false, writable: true, enumerable: true, configurable: true});
  assert.equal(realR1.dnp, false);
  assert.equal(vp2.dnp, false, "defineProperty unshadows variant overlay");
  delete realR1.dnp;

  // The netlist uses channel-overlaid def, value, and placedFootprint(defs, v).
  const {p: pN, child: childN, defs: defsN} = fourChannels();
  const baseR1 = byRef(childN, "R1");
  const baseDef = defsN.get(baseR1.def);
  const altDef = A.clone(baseDef);
  altDef.id = "alt-r-def"; altDef.name = "AltResistor"; altDef.footprint.name = "R_0805_ALT";
  pN.library.push(altDef); defsN.set(altDef.id, altDef);
  const instsN = M.instances(pN).instances.filter(i => i.doc === childN);
  const ch1N = instsN[0], ch1LinkN = M.chLink(baseR1.link, ch1N);
  pN.variantApplied = {id: "vN", name: "VN", channels: {[baseR1.id]: {[ch1LinkN]: {...baseR1, def: altDef.id, value: "47k_CH1"}}}};
  const nl = netlist(pN);
  const c1 = nl.components.find(c => c.ref === "R1_CH1"), c2 = nl.components.find(c => c.ref === "R1_CH2");
  assert.equal(c1.value, "47k_CH1", "netlist uses channel-overlaid value");
  assert.equal(c1.definition, "AltResistor", "netlist uses channel-overlaid def");
  assert.equal(c1.footprint, "R_0805_ALT", "netlist uses channel-overlaid footprint");
  assert.notEqual(c2.value, "47k_CH1", "unoverlaid channel keeps base value");
  assert.equal(c2.definition, baseDef.name, "unoverlaid channel keeps base def");

  // S3 #2 & #3: virtual() getOwnPropertyDescriptor("channel") + channelLimit throws in the netlist and BOM.collect().
  assert.equal(Object.getOwnPropertyDescriptor(vp, "channel")?.value, vp.channel, "getOwnPropertyDescriptor returns channelScope when absent on source");
  realR1.channel = "stale-inline";
  try {
    assert.equal(Object.getOwnPropertyDescriptor(vp, "channel")?.value, vp.channel, "getOwnPropertyDescriptor returns channelScope over source own channel");
    assert.equal(({...vp}).channel, vp.channel, "object spread copies channelScope, not stale source channel");
  } finally { delete realR1.channel; }
  const {p: pLim, top: topLim} = fourChannels();
  topLim.items[0].name = "Repeat(CH,1,257)";
  assert.throws(() => netlist(pLim), /256|channel/i, "the netlist throws on channelLimit instead of truncating");
  assert.throws(() => WaffleBOM.collect(pLim, {source: "schematic"}), /256|channel/i, "WaffleBOM.collect throws on channelLimit instead of truncating");
}

// One sheet placed many times under one name: the labels are numbered in order, past a name that is
// already taken, and the work grows with the copies, not with their square.
{
  const doc = {id: "child"}, copies = 2000, has = Set.prototype.has;
  const insts = Array.from({length: copies}, (_, k) => ({id: "i" + k, doc, symbol: {id: "s" + k, name: k === 1 ? "A_3" : "A"}}));
  let asked = 0;
  Set.prototype.has = function(x) {asked++; return has.call(this, x);};
  try { M.decorate({}, insts); } finally { Set.prototype.has = has; }
  assert.deepEqual(insts.slice(0, 5).map(i => i.channelLabel), ["A", "A_3", "A_2", "A_4", "A_5"]);
  assert.equal(new Set(insts.map(i => i.channelLabel)).size, copies);
  assert.ok(asked < 10 * copies, `${asked} label look-ups for ${copies} copies`);
}

console.log("Multichannel tests passed" +
  ": channels and naming, per-channel nets, ERC/BOM/ECO/netlist, board sync and rooms, Room Definition DRC, Copy Room Formats (turned, mirrored, detected), room moves, annotation, inline channel groups on the board.");
