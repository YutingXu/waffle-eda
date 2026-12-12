"use strict";
// Single-sheet channeled schematic repeater (app/packages/schematic-authoring/channels.js):
// selection collection, attached wire/label discovery, designator modes (suffix/index/sequence),
// net isolation vs shared power/toggled nets, row/col/grid layout on grid, frames,
// ERC/connectivity/ECO compatibility, and model validation.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "placement", "sch-objects", "hierarchy", "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel", "rooms", "component-match", "channels"]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}

const A = Waffle, S = WaffleSchObjects, H = WaffleHierarchy, C = WaffleSchChannels;
const parts = d => d.items.filter(i => i.kind === "part");
const labels = d => d.items.filter(i => i.kind === "netlabel");
const frames = d => d.items.filter(i => S.isFrame(i));

function makeChannelFixture() {
  const p = WaffleParts.example();
  const sch = p.documents.find(d => d.kind === "schematic");
  const board = p.documents.find(d => d.kind === "pcb");
  const defs = new Map(p.library.map(d => [d.id, d]));
  // Add an independent CLK wire + label inside the channel region to test shared vs per-channel toggle
  const clkWire = {id: A.id(), kind: "wire", points: [[68 * 2.54, 52 * 2.54], [74 * 2.54, 52 * 2.54]]};
  const clkLabel = {id: A.id(), kind: "netlabel", x: 70 * 2.54, y: 52 * 2.54, text: "CLK"};
  sch.items.push(clkWire, clkLabel);
  return {p, sch, board, defs, clkLabel};
}

// 1. Collect selection + smart attached wires/labels discovery
{
  const {sch, defs} = makeChannelFixture();
  const partIds = parts(sch).map(i => i.id);
  const col = C.collectSelection(sch, defs, partIds, {includeAttached: false});
  assert.equal(col.items.length, partIds.length);
  assert.ok(col.attachedIds.length > 0, "discovers attached wires, junctions, netlabels, and power ports");

  const colExpanded = C.collectSelection(sch, defs, partIds, {includeAttached: true});
  assert.equal(colExpanded.items.length, partIds.length + col.attachedIds.length);

  const info = C.analyzeSelection(sch, defs, colExpanded.items);
  assert.equal(info.parts.length, partIds.length);
  assert.ok(info.powerNets.includes("GND"), "discovers shared power ports");
  assert.ok(info.nets.some(n => n.name === "CLK" || n.name === "VIN" || n.name === "VOUT"), "discovers net labels");
}

// 2. Suffix mode + per-channel nets + shared CLK net + frames + grid alignment
{
  const {p, sch, board, defs} = makeChannelFixture();
  const allIds = sch.items.map(i => i.id);
  const grid = sch.grid || 2.54;
  const plan = C.buildPlan(p, sch, defs, allIds, {
    count: 4,
    prefix: "CH",
    layout: "grid",
    columns: 2,
    designatorMode: "suffix",
    netMode: "per-channel",
    sharedNets: ["CLK"],
    wrapFrames: true
  });

  assert.equal(plan.count, 4);
  assert.equal(plan.channels.length, 4);
  assert.deepEqual(plan.channels.map(c => c.label), ["CH1", "CH2", "CH3", "CH4"]);

  // Grid-snapped offsets in 2x2 grid
  for (const ch of plan.channels) {
    assert.ok(Math.abs(ch.dx / grid - Math.round(ch.dx / grid)) < 1e-6, "dx snapped to schematic grid");
    assert.ok(Math.abs(ch.dy / grid - Math.round(ch.dy / grid)) < 1e-6, "dy snapped to schematic grid");
  }
  assert.equal(plan.channels[0].dx, 0);
  assert.equal(plan.channels[0].dy, 0);
  assert.ok(plan.channels[1].dx > 0 && plan.channels[1].dy === 0);
  assert.ok(plan.channels[2].dx === 0 && plan.channels[2].dy > 0);
  assert.ok(plan.channels[3].dx > 0 && plan.channels[3].dy > 0);

  const origPartCount = parts(sch).length;
  C.applyPlan(p, sch, plan);
  A.validate(p);

  assert.equal(parts(sch).length, origPartCount * 4, "4x parts on the same sheet");
  assert.equal(frames(sch).length, 4, "4 organizational frames CH1..CH4");
  assert.deepEqual(frames(sch).map(f => f.text), ["CH1", "CH2", "CH3", "CH4"]);

  // Designators are unique per channel
  for (const k of [1, 2, 3, 4]) {
    assert.ok(parts(sch).some(i => i.ref === "R1_CH" + k), "has R1_CH" + k);
    assert.ok(parts(sch).some(i => i.ref === "U1_CH" + k), "has U1_CH" + k);
  }
  const uniqueLinks = new Set(parts(sch).map(i => i.link));
  assert.equal(uniqueLinks.size, parts(sch).length, "every channel part has a distinct component link");
  const channelTags = new Set(parts(sch).map(i => i.channel));
  assert.equal(channelTags.size, 4, "parts tagged with 4 distinct channel IDs");
  assert.equal(sch.channelGroups.length, 1, "first-class channel group stored on schematic sheet");
  assert.deepEqual(sch.channelGroups[0].channels.map(c => c.role), ["master", "linked", "linked", "linked"]);
  for (const part of parts(sch)) assert.equal(part.channelGroup, sch.channelGroups[0].id, "every channel part carries channelGroup ID");

  // Per-channel nets isolated, CLK and GND shared
  const labelTexts = new Set(labels(sch).map(l => l.text));
  assert.ok(labelTexts.has("CLK"), "toggled CLK stayed shared");
  assert.ok(!labelTexts.has("CLK_CH2"), "CLK was not split per channel");
  for (const k of [1, 2, 3, 4]) {
    assert.ok(labelTexts.has("VIN_CH" + k) || sch.items.some(w => w.kind === "wire" && w.net === "VIN_CH" + k), "per-channel VIN_CH" + k);
  }
  const gnds = sch.items.filter(i => H.sourceType(i) === "power" && i.text === "GND");
  assert.equal(gnds.length, 5 * 4, "power ports cloned and shared (5 GNDs per channel)");

  // ERC sees zero duplicate designators; Hierarchy sees shared GND & CLK and isolated VIN_CH1..4
  const erc = WaffleERC.run(p);
  assert.ok(!erc.messages.some(m => m.check === "duplicateDesignators"), "no duplicate designators in ERC");

  const compiled = H.compile(p, {defs});
  assert.ok(compiled.nets.some(n => n.name === "GND"), "shared GND net compiled");
  assert.ok(compiled.nets.some(n => n.name === "CLK"), "shared CLK net compiled");
  for (const k of [1, 2, 3, 4]) {
    assert.ok(compiled.nets.some(n => n.name === "VIN_CH" + k), "isolated VIN_CH" + k + " compiled");
  }

  // ECO sees all new channel components without error
  const eco = WaffleECO.preview(p, "*", board.id);
  assert.ok(eco.eco.rows.length > 0, "ECO plans board updates for new channel components");
}

// 3. Index designator mode (R101, R201...) & Sequential mode (R1, R2, R3...) & Frame selection
{
  const {p, sch, defs} = makeChannelFixture();
  // Wrap selection in an existing frame first
  const b = C.collectSelection(sch, defs, sch.items.map(i => i.id)).bounds;
  const frame = S.make("frame", [b[0] - 2.54, b[1] - 5.08], {
    w: b[2] - b[0] + 5.08,
    h: b[3] - b[1] + 7.62,
    text: "AMP"
  });
  sch.items.push(frame);

  // Select ONLY the frame!
  const planIdx = C.buildPlan(p, sch, defs, [frame.id], {
    count: 3,
    prefix: "AMP",
    layout: "col",
    designatorMode: "index",
    netMode: "indexed",
    wrapFrames: true
  });
  assert.equal(planIdx.channels.length, 3);
  assert.equal(planIdx.channels[0].items.length, sch.items.length - 1, "frame selection captured all contents");
  C.applyPlan(p, sch, planIdx);
  A.validate(p);
  assert.deepEqual(frames(sch).map(f => f.text), ["AMP1", "AMP2", "AMP3"], "reused and cloned frames cleanly");
  assert.ok(parts(sch).some(i => i.ref === "R101"));
  assert.ok(parts(sch).some(i => i.ref === "R201"));
  assert.ok(parts(sch).some(i => i.ref === "R301"));

  // Sequential mode on another project
  const {p: p2, sch: sch2, defs: defs2} = makeChannelFixture();
  const planSeq = C.buildPlan(p2, sch2, defs2, sch2.items.map(i => i.id), {
    count: 3,
    layout: "row",
    designatorMode: "sequence",
    netMode: "shared",
    wrapFrames: false
  });
  C.applyPlan(p2, sch2, planSeq);
  A.validate(p2);
  assert.equal(frames(sch2).length, 0, "wrapFrames: false creates no frames");
  const rRefs = parts(sch2).filter(i => /^R\d+$/.test(i.ref)).map(i => i.ref).sort();
  assert.ok(rRefs.includes("R1") && rRefs.includes("R2") && rRefs.includes("R3"), "sequential refs: " + rRefs.join(", "));
}

// 4. Disambiguation when a target channel designator already exists
{
  const {p, sch, defs} = makeChannelFixture();
  const d = p.library.find(x => x.prefix === "R");
  const extra = A.instantiate(p, d, [-40, -40]);
  extra.ref = "R1_CH2";
  sch.items.push(extra);
  const ids = sch.items.filter(i => i !== extra).map(i => i.id);
  const plan = C.buildPlan(p, sch, defs, ids, {count: 3, designatorMode: "suffix"});
  C.applyPlan(p, sch, plan);
  A.validate(p);
  const refs = parts(sch).map(i => i.ref);
  assert.equal(new Set(refs).size, refs.length, "collision avoided: every part ref is unique");
}

// 5. Exploding animation lifecycle (WaffleMotion Phase 1 fly-out with hideSet -> Phase 2 lock-in -> settled)
{
  const frames = [];
  let clock = 1000, fid = 0, attr = null;
  globalThis.performance = {now: () => clock};
  globalThis.matchMedia = () => ({matches: false});
  globalThis.requestAnimationFrame = f => { const cb = t => f(t); cb.id = ++fid; frames.push(cb); return cb.id; };
  globalThis.cancelAnimationFrame = id => { const i = frames.findIndex(x => x.id === id); if (i >= 0) frames.splice(i, 1); };
  globalThis.getComputedStyle = () => ({getPropertyValue: k => (k === "--accent" ? "#0a84ff" : "")});
  globalThis.document = {documentElement: {getAttribute: k => k === "data-motion" ? attr : null}};
  const stepFrames = (ms = 25, max = 100) => {
    let n = 0;
    while (frames.length && n < max) { clock += ms; const q = frames.splice(0); for (const f of q) f(clock); n++; }
    return n;
  };

  const {p, sch, defs} = makeChannelFixture();
  const renderers = [], ops = [];
  let invalidations = 0, overlayRedraws = 0;
  const mockHost = {
    doc: () => sch,
    project: () => p,
    defs: () => defs,
    addRenderer: f => { renderers.push(f); return () => {}; },
    on: () => () => {},
    registerAction: () => {},
    invalidate: () => { invalidations++; },
    redrawOverlay: () => { overlayRedraws++; },
    info: () => {}
  };
  globalThis.WaffleCanvas = {
    schematicArtwork: {
      prepare() {},
      order: () => 0,
      draw(_ctx, item) { ops.push("draw:" + item.kind); }
    }
  };
  require(require("../support/app-source-paths.cjs").appFile("editor-motion.js"));
  C.install(mockHost);

  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, layout: "row"});
  C.applyPlan(p, sch, plan);
  C.explode(sch, plan);
  assert.equal(C.exploding(), true, "explosion active");

  // During Phase 1, renderer hides the flying channels (CH2..CHn) and draws them on the overlay canvas
  const expectedHidden = plan.channelItemGroups.reduce((n, g) => n + g.items.length, 0);
  const r1 = renderers[0](sch, {active: true});
  assert.ok(r1 && r1.hide && r1.hide.size === expectedHidden, "Phase 1 hides flying channels from static base");
  const mockCtx = new Proxy({}, {get: (_t, prop) => prop === "measureText" ? () => ({width: 20}) : () => {}});
  r1.overlay(mockCtx, {scale: 4});
  assert.ok(ops.length > 0, "Phase 1 overlay painted flying schematic items");

  // Advance clock through Phase 1 + Phase 2
  const count = stepFrames(30, 80);
  assert.ok(count >= 4, "ran multiple animation frames: " + count);
  assert.equal(C.exploding(), false, "explosion settled cleanly");
  assert.ok(invalidations >= 2 && overlayRedraws >= 4, "invalidated base and redrew overlay frames");
  assert.equal(renderers[0](sch, {active: true})?.hide || null, null, "renderer clears hidden flying set once settled");

  // Motion Off lands immediately without starting an explosion
  attr = "off";
  C.explode(sch, plan);
  assert.equal(C.exploding(), false, "motion=off skips explosion animation");
}

// 5. Smart PCB synchronization: per-channel clusters, PCB rooms, and Copy Room Formats
{
  // Case A: Fresh board -> ECO packs CH1..CH4 into 4 rooms, then Copy Room Formats clones layout & routing
  const {p, sch, board, defs} = makeChannelFixture();
  const origPartCount = parts(sch).length;
  board.items = [];
  board.rooms = [];
  const chPlan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {
    count: 4,
    prefix: "CH",
    designatorMode: "suffix",
    netMode: "per-channel",
    sharedNets: ["CLK"]
  });
  C.applyPlan(p, sch, chPlan);

  const ecoPlan = WaffleECO.plan(p, {board: board.id, scope: sch.id, rooms: true});
  const roomChanges = ecoPlan.changes.filter(c => c.action === "room");
  assert.equal(roomChanges.length, 4, "ECO plans 4 separate channel rooms instead of 1 sheet room");
  const ecoRes = WaffleECO.execute(p, ecoPlan);
  assert.equal(ecoRes.failed, 0, "ECO executes cleanly on fresh board");
  A.validate(p);

  const rooms = WaffleRooms.list(board), room = label => sch.name + " " + label;
  assert.deepEqual(rooms.map(r => r.name), ["CH1", "CH2", "CH3", "CH4"].map(room), "inline channel rooms are named after the sheet and the channel");
  assert.ok(rooms.every(r => r.sheet === sch.id && r.channelGroup === sch.channelGroups[0].id), "every PCB room keeps the real sheet ID and shares the channelGroup ID");
  assert.equal(WaffleRooms.check(board, defs).length, 0, "all packed channel parts sit inside their rooms");
  for (const r of rooms) assert.equal(WaffleRooms.members(board, r).length, origPartCount, r.name + " owns all channel footprints");

  // Hierarchical mc-sync ignores inline channels (never reports stale channel parts/rooms)
  const mcCheck = WaffleMultichannel.syncPlan(p, board.id);
  assert.ok(!mcCheck.issues.some(t => /no longer in the schematic/.test(t)), "hierarchical sync reports no stale inline channel issues");

  // Shift one component and add channel-local routing inside CH1, then replicate to CH2..CH4
  const ch1Room = rooms[0];
  const ch1Origin = WaffleRooms.origin(ch1Room);
  const r1Ch1 = board.items.find(i => i.kind === "part" && i.ref === "R1_CH1");
  assert.ok(r1Ch1 && r1Ch1.channel && r1Ch1.channelGroup && !r1Ch1.sourceLink, "CH1 board footprint carries its channel and group, and no hierarchical sourceLink");
  const movedX = +(ch1Origin[0] + 3.2).toFixed(2), movedY = +(ch1Origin[1] + 2.8).toFixed(2);
  r1Ch1.x = movedX; r1Ch1.y = movedY;
  const localNet = Object.values(r1Ch1.pinNets || {}).find(n => /_CH1$/.test(n)) || "VIN_CH1";
  board.items.push(
    {id: A.id(), kind: "track", layer: "Top", width: 0.25, net: localNet, points: [[ch1Origin[0] + 1, ch1Origin[1] + 1], [movedX, movedY]]},
    {id: A.id(), kind: "via", x: movedX, y: movedY, diameter: 0.8, hole: 0.4, net: localNet}
  );

  const repPlan = WaffleMultichannel.replicatePlan(p, board.id, defs, {reference: room("CH1")});
  assert.equal(WaffleMultichannel.replicateIssues(repPlan).filter(t => !/other turns fit/.test(t)).length, 0, "Copy Room Formats has no unmatched/footprint issues");
  WaffleMultichannel.applyReplicate(p, repPlan, defs);
  A.validate(p);
  assert.equal(WaffleRooms.check(board, defs).length, 0, "all replicated footprints remain inside their rooms");

  for (const k of [2, 3, 4]) {
    const tkRoom = rooms.find(r => r.name === room("CH" + k));
    const tkOrigin = WaffleRooms.origin(tkRoom);
    const rk = board.items.find(i => i.kind === "part" && i.ref === "R1_CH" + k);
    assert.ok(Math.abs((rk.x - tkOrigin[0]) - (movedX - ch1Origin[0])) < 0.05, "R1_CH" + k + " replicated X offset");
    assert.ok(Math.abs((rk.y - tkOrigin[1]) - (movedY - ch1Origin[1])) < 0.05, "R1_CH" + k + " replicated Y offset");
    const copper = WaffleRooms.copperIn(board, tkRoom);
    assert.ok(copper.some(i => i.kind === "track") && copper.some(i => i.kind === "via"), "CH" + k + " received replicated track & via");
  }
}

{
  // Case B: Channel 1 already placed & routed on PCB BEFORE repeating on schematic
  const {p, sch, board, defs} = makeChannelFixture();
  const origR1 = board.items.find(i => i.kind === "part" && i.ref === "R1");
  assert.ok(origR1, "fixture starts with R1 placed on board");
  const origCopperCount = board.items.filter(i => i.kind === "track" || i.kind === "via").length;
  assert.ok(origCopperCount > 0, "fixture starts with routed copper on Channel 1");
  const origX = origR1.x, origY = origR1.y;

  const chPlan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {
    count: 3,
    prefix: "CH",
    designatorMode: "sequence",
    netMode: "per-channel"
  });
  C.applyPlan(p, sch, chPlan);

  const ecoPlan = WaffleECO.plan(p, {board: board.id, scope: sch.id, rooms: true});
  const chMetaChanges = ecoPlan.changes.filter(c => c.action === "channel");
  assert.ok(chMetaChanges.length > 0, "ECO schedules channel metadata update onto already-placed CH1 footprints");
  const ecoRes = WaffleECO.execute(p, ecoPlan);
  assert.equal(ecoRes.failed, 0, "ECO executes cleanly on pre-routed Channel 1 board");
  A.validate(p);

  // Original R1 kept its board position while receiving CH1 room & channel tag
  assert.equal(origR1.x, origX, "pre-placed CH1 R1 keeps its board X");
  assert.equal(origR1.y, origY, "pre-placed CH1 R1 keeps its board Y");
  assert.ok(origR1.channel && origR1.channelGroup, "pre-placed CH1 R1 tagged with channel and group");
  const rooms = WaffleRooms.list(board), room = label => sch.name + " " + label;
  assert.deepEqual(rooms.map(r => r.name), ["CH1", "CH2", "CH3"].map(room));

  // Add a routed trace inside CH1 and replicate CH1's layout + copper into CH2 and CH3
  const ch1Room = rooms[0], o1 = WaffleRooms.origin(ch1Room);
  board.items.push({id: A.id(), kind: "track", layer: "Top", width: 0.25, net: Object.values(origR1.pinNets || {})[0] || "VIN", points: [[origX, origY], [o1[0] + 2, o1[1] + 2]]});
  const repPlan = WaffleMultichannel.replicatePlan(p, board.id, defs, {reference: room("CH1")});
  assert.equal(WaffleMultichannel.replicateIssues(repPlan).filter(t => !/other turns fit/.test(t)).length, 0);
  WaffleMultichannel.applyReplicate(p, repPlan, defs);
  A.validate(p);
  for (const name of ["CH2", "CH3"].map(room)) {
    const r = rooms.find(x => x.name === name);
    assert.ok(WaffleRooms.copperIn(board, r).length > 0, name + " cloned copper from pre-routed CH1");
  }

  // Reverse ECO ("Update Schematic from PCB") handles inline channels cleanly without merging channels
  const revPlan = WaffleECO.plan(p, {board: board.id, scope: sch.id, direction: "sch"});
  assert.equal(revPlan.changes.filter(c => c.action === "ref").length, 0, "no spurious designator mismatches after channel sync");
}

// 6. First-class linked channel groups: Master -> Instance live sync, auto-overrides, Reset/Push, Unlink/Relink, and Count scaling
{
  const {p, sch, defs} = makeChannelFixture();
  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 4, prefix: "CH", layout: "row"});
  const {group} = C.applyPlan(p, sch, plan);
  A.validate(p);

  const partIn = (chLabel, prefix) => parts(sch).find(i => i.ref === prefix + "_" + chLabel);
  const r1Ch1 = partIn("CH1", "R1");
  const r1Ch2 = partIn("CH2", "R1");
  const r1Ch3 = partIn("CH3", "R1");
  const r1Ch4 = partIn("CH4", "R1");
  assert.ok(r1Ch1 && r1Ch2 && r1Ch3 && r1Ch4);

  // A. Edit Master (CH1) value -> automatically propagates to all linked channels (CH2..CH4)
  C.prepareSettle(sch);
  r1Ch1.value = "12k";
  C.settle(p, sch, defs);
  assert.equal(r1Ch2.value, "12k", "CH2 tracks Master value edit");
  assert.equal(r1Ch3.value, "12k", "CH3 tracks Master value edit");
  assert.equal(r1Ch4.value, "12k", "CH4 tracks Master value edit");

  // B. Edit R1_CH3 directly -> auto-records override on CH3 ONLY; subsequent Master edits preserve CH3 override
  C.prepareSettle(sch);
  r1Ch3.value = "4.7k";
  C.settle(p, sch, defs);
  assert.deepEqual(C.itemOverrides(sch, r1Ch3.id), ["value"], "CH3 direct edit auto-records value override");
  assert.equal(C.itemOverrides(sch, r1Ch2.id).length, 0, "CH2 stays clean without overrides");

  C.prepareSettle(sch);
  r1Ch1.value = "22k";
  C.settle(p, sch, defs);
  assert.equal(r1Ch2.value, "22k", "CH2 receives new Master value");
  assert.equal(r1Ch4.value, "22k", "CH4 receives new Master value");
  assert.equal(r1Ch3.value, "4.7k", "CH3 preserves its local value override");

  // C. Push override from CH3 to all channels
  C.pushOverrideToAll(p, sch, defs, r1Ch3.id, "value");
  assert.equal(r1Ch1.value, "4.7k", "Master updated by Push to all");
  assert.equal(r1Ch2.value, "4.7k", "CH2 updated by Push to all");
  assert.equal(r1Ch4.value, "4.7k", "CH4 updated by Push to all");
  assert.equal(C.itemOverrides(sch, r1Ch3.id).length, 0, "override cleared after Push to all");

  // D. Reset override on CH2
  C.prepareSettle(sch);
  r1Ch2.value = "1k";
  C.settle(p, sch, defs);
  assert.deepEqual(C.itemOverrides(sch, r1Ch2.id), ["value"]);
  C.resetOverride(p, sch, defs, r1Ch2.id, "value");
  assert.equal(r1Ch2.value, "4.7k", "Reset restores CH2 to Master value");
  assert.equal(C.itemOverrides(sch, r1Ch2.id).length, 0);

  // E. Structural add inside CH1 frame clones into CH2..CH4; structural delete in CH1 removes from CH2..CH4
  const ch1Frame = sch.items.find(i => i.id === group.channels[0].frameId);
  const newLabel = {id: A.id(), kind: "netlabel", x: ch1Frame.x + 5.08, y: ch1Frame.y + 5.08, text: "TP_CH1"};
  C.prepareSettle(sch);
  sch.items.push(newLabel);
  C.settle(p, sch, defs);
  assert.ok(labels(sch).some(l => l.text === "TP_CH2") && labels(sch).some(l => l.text === "TP_CH4"), "new item inside Master frame clones into linked channels");

  C.prepareSettle(sch);
  sch.items = sch.items.filter(i => i.id !== newLabel.id);
  C.settle(p, sch, defs);
  assert.ok(!labels(sch).some(l => /^TP_CH/.test(l.text)), "deleting Master item removes cloned copies from linked channels");

  // F. Unlink CH3, add structural Master item (CH2/CH4 receive it, CH3 stays independent), then Relink CH3
  const ch3 = group.channels[2];
  assert.equal(C.unlinkChannel(sch, group.id, ch3.id), true);
  assert.equal(ch3.role, "unlinked");
  const testWire = {id: A.id(), kind: "wire", points: [[ch1Frame.x + 2.54, ch1Frame.y + 2.54], [ch1Frame.x + 7.62, ch1Frame.y + 2.54]]};
  const beforeWireCount = sch.items.filter(i => i.kind === "wire").length;
  C.prepareSettle(sch);
  sch.items.push(testWire);
  C.settle(p, sch, defs);
  assert.equal(sch.items.filter(i => i.kind === "wire").length, beforeWireCount + 3, "CH1, CH2, CH4 get new wire while unlinked CH3 skips it");

  assert.equal(C.relinkChannel(p, sch, defs, group.id, ch3.id), true);
  assert.equal(ch3.role, "linked");
  assert.equal(sch.items.filter(i => i.kind === "wire").length, beforeWireCount + 4, "relinking CH3 restores missing Master wire cleanly");

  // G. Scale channel count dynamically 4 -> 6 -> 3
  const up = C.setChannelCount(p, sch, defs, group.id, 6);
  assert.equal(up.added.length, 2, "added CH5 and CH6");
  assert.equal(group.channels.length, 6);
  assert.ok(partIn("CH5", "R1") && partIn("CH6", "R1"), "CH5 and CH6 parts generated");
  C.setChannelCount(p, sch, defs, group.id, 3);
  assert.equal(group.channels.length, 3);
  assert.ok(!partIn("CH5", "R1") && !partIn("CH4", "R1"), "contracting count cleans up removed channels");
  A.validate(p);
}

// 7. Regression checks from adversarial review
{
  // A. Re-repeating items already inside a channel group throws cleanly (no split ownership)
  const {p, sch, board, defs} = makeChannelFixture();
  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 4, prefix: "CH", layout: "row"});
  const {group} = C.applyPlan(p, sch, plan);
  const r1Ch1 = parts(sch).find(i => i.ref === "R1_CH1");
  assert.throws(() => C.buildPlan(p, sch, defs, [r1Ch1.id], {count: 2}), /already belongs/i);

  // B. Copy/Paste (`WafflePlacement.newInstance`) strips channel, channelGroup & sourceLink
  const pasted = A.clone(r1Ch1);
  WafflePlacement.newInstance(pasted, A.id());
  assert.equal(pasted.channel, undefined, "pasted copy strips channel");
  assert.equal(pasted.channelGroup, undefined, "pasted copy strips channelGroup");
  assert.equal(pasted.sourceLink, undefined, "pasted copy strips sourceLink");

  // C. settle() returns touched linked items for UndoStore + frameOnly Ctrl+drag does not corrupt dx/dy + grid relayout computes 2x2 columns
  const r1Ch2 = parts(sch).find(i => i.ref === "R1_CH2");
  C.prepareSettle(sch);
  r1Ch1.dnp = true;
  const touched = C.settle(p, sch, defs);
  assert.ok(Array.isArray(touched) && touched.includes(r1Ch2) && touched.length >= 3, "settle returns mutated linked items for UndoStore");
  assert.equal(r1Ch2.dnp, true, "dnp syncs to linked channels");

  const ch2Frame = sch.items.find(i => i.id === group.channels[1].frameId);
  const prevDx = group.channels[1].dx;
  C.prepareSettle(sch);
  ch2Frame.x += 10.16; // frameOnly move without moving members
  C.settle(p, sch, defs);
  assert.equal(group.channels[1].dx, prevDx, "frameOnly move leaves channel dx/dy anchored cleanly");

  assert.equal(C.relayoutGroup(sch, group.id, {layout: "grid"}), true);
  assert.equal(group.columns, 2, "switching row -> grid resets columns cleanly");
  assert.ok(group.channels[2].dy > 0, "3rd channel moves onto second row in grid");

  // D. Unlinked channel excluded from Copy Room Formats auto-targets cleanly
  C.unlinkChannel(sch, group.id, group.channels[2].id);
  board.items = []; board.rooms = [];
  const ecoPlan = WaffleECO.plan(p, {board: board.id, scope: sch.id, rooms: true});
  WaffleECO.execute(p, ecoPlan);
  const repPlan = WaffleMultichannel.replicatePlan(p, board.id, defs, {reference: sch.name + " CH1"});
  assert.ok(!repPlan.rooms.some(r => r.name === sch.name + " CH3"), "Copy Room Formats auto-targets skip unlinked CH3");
  assert.equal(repPlan.rooms.length, 2, "Copy Room Formats targets linked CH2 and CH4");
}

{
  // E. startIndex: 0 & index mode expansion produce clean channel names/refs
  const {p, sch, defs} = makeChannelFixture();
  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, prefix: "CH", startIndex: 0, designatorMode: "index"});
  const {group} = C.applyPlan(p, sch, plan);
  C.setChannelCount(p, sch, defs, group.id, 5);
  assert.deepEqual(group.channels.map(c => c.label), ["CH0", "CH1", "CH2", "CH3", "CH4"]);
  const ch4Refs = parts(sch).filter(i => i.channel === group.channels[4].id).map(i => i.ref);
  assert.ok(ch4Refs.every(r => !/^R400/.test(r) && /^.\d+$/.test(r)), "index mode strips master ordinal cleanly when expanding");
}

{
  // F. Collapse as 45° stack hides secondary items visually while keeping connectivity, ECO and settle active
  const {p, sch, board, defs} = makeChannelFixture();
  const plan = C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 4, prefix: "CH", layout: "row"});
  const {group} = C.applyPlan(p, sch, plan);
  const r1Ch1 = parts(sch).find(i => i.ref === "R1_CH1");
  const r1Ch2 = parts(sch).find(i => i.ref === "R1_CH2");

  assert.equal(C.hiddenItems(sch), null, "expanded group hides nothing");
  const resCollapse = C.setGroupCollapsed(sch, group.id, true);
  assert.ok(resCollapse && resCollapse.collapsed === true);
  A.validate(p);

  const hideSet = C.hiddenItems(sch);
  assert.ok(hideSet && !hideSet.has(r1Ch1) && hideSet.has(r1Ch2), "collapsed group hides CH2..CH4 items but keeps CH1 visible");

  // Electrical connectivity, ECO & settle still see all 4 channels while collapsed
  board.items = []; board.rooms = [];
  const ecoPlan = WaffleECO.plan(p, {board: board.id, scope: sch.id, rooms: true});
  WaffleECO.execute(p, ecoPlan);
  assert.equal(board.items.filter(i => i.kind === "part").length, parts(sch).length, "ECO includes all channels even when visually collapsed");
  assert.equal(board.rooms.length, 4, "ECO still builds all 4 PCB rooms when schematic channels are collapsed");

  C.prepareSettle(sch);
  r1Ch1.value = "4.7k";
  C.settle(p, sch, defs);
  assert.equal(r1Ch2.value, "4.7k", "master edits still propagate to collapsed channels");

  const resExpand = C.setGroupCollapsed(sch, group.id, false);
  assert.ok(resExpand && resExpand.collapsed === false);
  A.validate(p);
  assert.equal(C.hiddenItems(sch), null, "expanding clears hidden items");
}

console.log("Channeled schematics headless tests passed.");
