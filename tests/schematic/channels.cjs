"use strict";
// Single-sheet channeled schematic repeater (app/packages/schematic-authoring/channels.js):
// selection collection, attached wire/label discovery, designator modes (suffix/index/sequence),
// net isolation vs shared power/toggled nets, row/col/grid layout on grid, frames,
// ERC/connectivity/ECO compatibility, and model validation.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "placement", "sch-objects", "hierarchy", "rules", "messages", "erc", "eco", "bom", "annotate", "multichannel", "rooms", "connectivity", "component-match", "channels", "wire-edit", "paste-plan", "edit-selection", "pcb-edit", "sch-author", "proposal", "commit", "headless-keeper", "sheet-followers", "frame-conversion"]) {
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
      masked: () => "masked",
      draw(_ctx, item, _doc, _defs, _scale, opts) { ops.push("draw:" + item.kind + ":" + opts.masked); }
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
  assert.ok(ops.every(o => o.endsWith(":masked")), "it is told what a compile mask leaves out");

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

// 4b. A frame keeps a compile mask whose caption runs past it: moved, made a sheet or copied as a channel,
// the masked part stays out of the BOM.
{
  const g = 2.54, setup = () => {
    const p = WaffleParts.example(), sch = p.documents.find(d => d.kind === "schematic"), part = parts(sch)[0], defs = new Map(p.library.map(d => [d.id, d]));
    Object.assign(part, {x: 27 * g, y: 19 * g, angle: 0});
    const frame = S.make("frame", [10 * g, 10 * g], {w: 24 * g, h: 16 * g, text: "Supply"});
    const mask = S.make("compilemask", [22 * g, 15 * g], {w: 10 * g, h: 8 * g, text: "Only fit this block for the 5 V version of the board, see the order notes"});
    const live = {...structuredClone(part), id: A.id(), ref: "LIVE1", x: 15 * g, link: A.id()};
    sch.items = [frame, part, live, mask];
    return {p, sch, part, defs, frame, mask};
  };
  const bom = p => WaffleBOM.collect(p, {source: "schematic"}).parts.map(x => x.ref).sort();
  {
    const {p, sch, defs, frame, mask} = setup();
    assert.deepEqual(bom(p), ["LIVE1"]);
    assert.deepEqual(A.bounds(A.itemPoints(mask, null, "schematic")), S.frameBounds(mask), "a rectangle drawn around the mask selects it");
    const move = WaffleEditSelection.translation(sch, defs, [frame]); move.apply(0, 6 * g); move.finish();
    assert.equal(mask.y, 21 * g); assert.deepEqual(bom(p), ["LIVE1"]);
  }
  {
    const {p, sch, frame, mask} = setup(), plan = WaffleFrameConversion.plan(p, sch.id, frame.id, {scope: "hierarchical"});
    plan.apply(p);
    assert.ok(plan.child.items.some(i => i.id === mask.id)); assert.deepEqual(bom(p), ["LIVE1"]);
  }
  {
    const {p, sch, defs, frame} = setup(), plan = C.buildPlan(p, sch, defs, [frame.id], {count: 3, layout: "row"});
    for (const group of plan.channelItemGroups) assert.equal(S.maskedIds({...sch, items: group.items}, defs).size, 1, "a copy not placed yet has its own mask");
    C.applyPlan(p, sch, plan);
    assert.equal(sch.items.filter(i => i.kind === "compilemask").length, 3); assert.equal(bom(p).length, 3); assert.ok(bom(p).every(r => r.includes("LIVE1")));
  }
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
    const copper = WaffleRooms.roomCopper(board).get(tkRoom).owned;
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
    assert.ok(WaffleRooms.roomCopper(board).get(r).owned.length > 0, name + " cloned copper from pre-routed CH1");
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

  // delete_items (sch-author.js) deletes as the editor does: a linked copy is refused, and the Master's takes its copies along.
  const copy = labels(sch).find(l => l.text === "TP_CH2"), remove = id => WaffleCommit.run(WaffleHeadlessKeeper.inPlace(p, WaffleProposal.changedDocuments), () => WaffleSchAuthor.deleteItems(p, {document: sch.id, ids: [id]}));
  assert.throws(() => remove(copy.id), /is a linked channel and follows its master/);
  assert.ok(sch.items.includes(copy));
  remove(newLabel.id);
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
  // Moving a channel with its frame records the new offset on the sheet's snap grid; with snap off, exactly as dragged.
  const moveChannel = d => { C.prepareSettle(sch); ch2Frame.x += d; for (const id of Object.values(group.channels[1].members)) { const it = sch.items.find(i => i.id === id); if (it) A.moveItem(it, d, 0); } C.settle(p, sch, defs); };
  sch.snapGridOn = false;
  moveChannel(1);
  const masterFrame = sch.items.find(i => i.id === group.channels[0].frameId);
  assert.ok(Math.abs(group.channels[1].dx - (ch2Frame.x - masterFrame.x)) < 1e-9 && Math.abs(group.channels[1].dx / sch.grid - Math.round(group.channels[1].dx / sch.grid)) > 1e-3, "snap-off sheet keeps the dragged channel offset");
  delete sch.snapGridOn;
  moveChannel(0.3);
  const raw = ch2Frame.x - masterFrame.x;
  assert.ok(Math.abs(raw / sch.grid - Math.round(raw / sch.grid)) > 1e-3, "the frame was dropped off the grid");
  assert.ok(Math.abs(group.channels[1].dx - A.snap(raw, sch.grid)) < 1e-9, "snap-on sheet rounds the recorded offset to its grid");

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

// 8. Membership, not geometry (review of #373): settle and count changes act on member lists only
const frameOf = (sch, ch) => sch.items.find(i => i.id === ch.frameId);
const centreIn = (f, x, y) => x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h;
{
  // A. Repeating J1 and J2 only repeats J1 and J2, though their frame spans the other parts, and an
  //    unrelated edit afterwards neither adopts those parts nor the attached wires left out.
  const {p, sch, defs} = makeChannelFixture();
  const ps = parts(sch).sort((a, b) => a.x - b.x), wires = sch.items.filter(i => i.kind === "wire").length;
  const picked = [ps[0].id, ps.at(-1).id];
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, picked, {count: 4, includeAttached: false}));
  C.settle(p, sch, defs); // the settle that runs in the same edit as applyPlan
  assert.equal(parts(sch).length, ps.length + 2 * 3, "only the two picked parts are repeated");
  assert.deepEqual(Object.keys(group.channels[0].members).sort(), [...picked].sort());
  C.prepareSettle(sch);
  sch.items.push({id: A.id(), kind: "label", x: -500, y: -500, text: "note"});
  assert.equal(C.settle(p, sch, defs).length, 0, "an unrelated edit changes no channel");
  assert.equal(parts(sch).length, ps.length + 6);
  assert.equal(sch.items.filter(i => i.kind === "wire").length, wires, "unpicked wires stay out of the channels");
  assert.ok(labels(sch).every(l => !/_CH\d$/.test(l.text)), "unpicked labels keep their names");

  // Moving an existing item into the Master frame does not make it a member; a new one placed there does.
  const f1 = frameOf(sch, group.channels[0]);
  const loose = sch.items.find(i => i.kind === "label" && i.text === "note");
  C.prepareSettle(sch);
  A.moveItem(loose, f1.x + 2.54 - loose.x, f1.y + 2.54 - loose.y);
  C.settle(p, sch, defs);
  assert.ok(!C.findOwner(sch, loose.id), "moved-in item stays outside the channel");
  const added = {id: A.id(), kind: "netlabel", x: f1.x + 5.08, y: f1.y + 5.08, text: "TP"};
  C.prepareSettle(sch);
  sch.items.push(added);
  C.settle(p, sch, defs);
  assert.equal(C.findOwner(sch, added.id)?.channel, group.channels[0], "new item inside the Master frame joins Master");
  assert.ok(labels(sch).some(l => l.text === "TP_CH4"), "and is cloned into the linked channels");
}

{
  // B. Adding or deleting inside a linked channel unlinks it in the same step and says so; a count
  //    change refuses to drop that channel; after relinking, lowering the count removes only the
  //    channel's members and frame (not a wire crossing it, a note in it, or another group in it).
  const {p, sch, defs} = makeChannelFixture();
  const {group: gA} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, layout: "row"}));
  const ch3 = gA.channels[2], f3 = frameOf(sch, ch3);
  const x = A.snap(f3.x + f3.w / 2, sch.grid);
  const crossing = {id: A.id(), kind: "wire", points: [[x, f3.y - 10.16], [x, f3.y + f3.h + 10.16]]};
  const note = {id: A.id(), kind: "label", x: f3.x + 2.54, y: f3.y + 2.54, text: "my note"};
  C.prepareSettle(sch);
  sch.items.push(crossing, note);
  const res = C.settle(p, sch, defs);
  assert.equal(ch3.role, "unlinked", "adding inside a linked channel unlinks it");
  assert.match(res.message, /CH3 unlinked because its contents changed/);
  assert.ok(!C.findOwner(sch, crossing.id) && !C.findOwner(sch, note.id), "added items do not become members");

  // A deletion that bypassed the delete guard unlinks the channel too, rather than leaving a hole.
  const ch2 = gA.channels[1], gone = Object.values(ch2.members)[0];
  C.prepareSettle(sch);
  sch.items = sch.items.filter(i => i.id !== gone);
  assert.match(C.settle(p, sch, defs).message, /CH2 unlinked/);
  assert.equal(ch2.role, "unlinked");
  C.relinkChannel(p, sch, defs, gA.id, ch2.id);
  assert.ok(sch.items.some(i => i.id === ch2.members[Object.keys(ch2.members)[0]]), "relink restores the deleted copy");

  const refused = C.setChannelCount(p, sch, defs, gA.id, 2);
  assert.match(refused.message, /CH3 has channel-specific changes/);
  assert.equal(gA.channels.length, 3, "an unlinked channel is not dropped");

  // Another group built inside CH3's frame.
  const r9 = A.clone(parts(sch).find(i => i.ref === "R1_CH1"));
  WafflePlacement.newInstance(r9, A.id());
  r9.ref = "R90";
  A.moveItem(r9, f3.x + f3.w / 2 - r9.x, f3.y + f3.h / 2 - r9.y);
  sch.items.push(r9);
  const {group: gB} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, [r9.id], {count: 2, layout: "col"}));
  assert.ok(centreIn(f3, frameOf(sch, gB.channels[0]).x + 1, frameOf(sch, gB.channels[0]).y + 1), "group B sits in CH3's frame");

  assert.equal(C.relinkChannel(p, sch, defs, gA.id, ch3.id), true);
  const ch3Items = [...Object.values(ch3.members), ch3.frameId];
  C.prepareSettle(sch);
  const down = C.setChannelCount(p, sch, defs, gA.id, 2);
  C.settle(p, sch, defs);
  assert.equal(down.removedCount, 1);
  assert.ok(ch3Items.every(id => !sch.items.some(i => i.id === id)), "CH3's members and frame are removed");
  assert.ok(sch.items.includes(crossing) && sch.items.includes(note), "a crossing wire and a note in the frame stay");
  assert.ok(sch.channelGroups.includes(gB) && parts(sch).some(i => i.ref === "R90_CH1") && parts(sch).some(i => i.ref === "R90_CH2"), "group B stays whole");
  A.validate(p);
}

{
  // C. Channel ids are stable: shrinking and growing again brings back the same channel ids, so ECO
  //    matches the footprints left on the board instead of adding duplicates. Overrides block the drop.
  const {p, sch, board, defs} = makeChannelFixture();
  board.items = []; board.rooms = [];
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3}));
  assert.deepEqual(group.channels.map(c => c.id), [1, 2, 3].map(n => group.id + "#" + n));
  const eco = () => WaffleECO.execute(p, WaffleECO.plan(p, {board: board.id, scope: "*", rooms: true}));
  assert.equal(eco().failed, 0);
  C.setChannelCount(p, sch, defs, group.id, 2);
  eco();
  C.setChannelCount(p, sch, defs, group.id, 3);
  assert.equal(group.channels[2].id, group.id + "#3", "the re-added channel has its old id");
  assert.equal(eco().failed, 0, "ECO matches the re-added channel's footprints");
  const refs = board.items.filter(i => i.kind === "part").map(i => i.ref);
  assert.equal(new Set(refs).size, refs.length, "no duplicate footprints");

  C.setChannelCount(p, sch, defs, group.id, 6);
  const r1c5 = parts(sch).find(i => i.ref === "R1_CH5");
  C.prepareSettle(sch);
  r1c5.value = "999k";
  C.settle(p, sch, defs);
  const res = C.setChannelCount(p, sch, defs, group.id, 4);
  assert.match(res.message, /CH5 has channel-specific changes/);
  assert.equal(group.channels.length, 6, "an overridden channel is kept");
  assert.equal(r1c5.value, "999k");
  assert.deepEqual(C.itemOverrides(sch, r1c5.id), ["value"]);
  C.resetOverride(p, sch, defs, r1c5.id, "value");
  assert.equal(C.setChannelCount(p, sch, defs, group.id, 4).removedCount, 2, "after a reset the count goes down");
}

{
  // D. A generated per-channel net name that a net outside the channels already uses is reported.
  const {p, sch, defs} = makeChannelFixture();
  const ids = sch.items.map(i => i.id);
  assert.deepEqual(C.buildPlan(p, sch, defs, ids, {count: 3}).netConflicts, []);
  sch.items.push({id: A.id(), kind: "netlabel", x: -500, y: -500, text: "FILTER_CH2"});
  const plan = C.buildPlan(p, sch, defs, ids, {count: 3});
  assert.deepEqual(plan.netConflicts, [{name: "FILTER_CH2", channel: "CH2"}]);
  const {group} = C.applyPlan(p, sch, plan);
  sch.items.push({id: A.id(), kind: "netlabel", x: -600, y: -500, text: "VIN_CH4"});
  assert.deepEqual(C.setChannelCount(p, sch, defs, group.id, 4).netConflicts, [{name: "VIN_CH4", channel: "CH4"}]);
}

{
  // E. Validation and loading: dangling member ids and doubly claimed items are pruned, not followed;
  //    a lenient (newer) file opens with more channels than this version makes.
  const {p, sch, defs} = makeChannelFixture();
  C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3}));
  const json = JSON.parse(JSON.stringify(p));
  const s2 = json.documents.find(d => d.id === sch.id), defs2 = new Map(json.library.map(d => [d.id, d]));
  const g = s2.channelGroups[0], key = Object.keys(g.channels[0].members)[0];
  const linkedCopies = g.channels.slice(1).map(c => c.members[key]);
  g.channels[0].members[key] = "does-not-exist";
  s2.channelGroups.push({...JSON.parse(JSON.stringify(g)), id: "g2", channels: g.channels.map((c, k) => ({...JSON.parse(JSON.stringify(c)), id: "g2#" + k}))});
  A.validate(json);
  const n = s2.items.length;
  C.prepareSettle(s2);
  C.settle(json, s2, defs2);
  assert.equal(s2.items.length, n, "a dangling Master reference deletes nothing");
  assert.ok(linkedCopies.every(id => s2.items.some(i => i.id === id)), "its linked copies stay on the sheet");
  assert.ok(!(key in g.channels[0].members) && !(key in g.channels[1].members), "the dangling member is dropped");
  assert.equal(Object.keys(s2.channelGroups[1]?.channels[0].members || {}).length, 0, "a second claim on the same items is dropped");

  const wide = JSON.parse(JSON.stringify(p)), wg = wide.documents.find(d => d.id === sch.id).channelGroups[0];
  for (let k = 4; k <= 70; k++) wg.channels.push({...JSON.parse(JSON.stringify(wg.channels[1])), id: wg.id + "#" + k, ordinal: k, label: "CH" + k});
  assert.throws(() => A.validate(wide), /Invalid/, "a strict open keeps the channel limit");
  wide.atriumCompat = {newer: true};
  A.validate(wide);
  const bad = JSON.parse(JSON.stringify(p));
  bad.atriumCompat = {newer: true};
  bad.documents.find(d => d.id === sch.id).channelGroups[0].channels[1].members = [];
  assert.throws(() => A.validate(bad), /Invalid/, "a lenient open still checks the shape");
}

// 9. Re-review of #373: what settling tells the undo journal, editor-made stubs, board-led designators
function declaredBySettle(p, sch, defs) {
  const keep = globalThis.WaffleJournal; let said;
  globalThis.WaffleJournal = {wrote: hint => { said = hint; }};
  try { C.settle(p, sch, defs); } finally { globalThis.WaffleJournal = keep; }
  return said;
}
{
  // A. settle() declares the sheet's channel groups exactly when it, or the edit, changed them.
  const {p, sch, defs} = makeChannelFixture();
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3}));
  const ref = r => parts(sch).find(i => i.ref === r);
  C.prepareSettle(sch);
  ref("R1_CH1").value = "47k";
  const said = declaredBySettle(p, sch, defs);
  assert.ok(said.items.includes(ref("R1_CH2")) && !said.fields, "a Master value that only syncs leaves the groups alone");
  C.prepareSettle(sch);
  ref("R1_CH2").value = "1M";
  assert.deepEqual(declaredBySettle(p, sch, defs).fields, ["channelGroups"], "a new override changes the groups");
  C.prepareSettle(sch);
  sch.items = sch.items.filter(i => i !== ref("R2_CH1"));
  assert.deepEqual(declaredBySettle(p, sch, defs).fields, ["channelGroups"], "a Master delete changes every channel's members");
  C.prepareSettle(sch);
  sch.items.push({id: A.id(), kind: "label", x: -500, y: -500, text: "note"});
  assert.equal(declaredBySettle(p, sch, defs).fields, undefined, "an unrelated edit does not");
  assert.equal(group.channels[1].role, "linked");
}

{
  // B. A wire the editor adds to keep a moved linked member connected (a rubber-band stub) keeps the
  //    channel linked: the move is an override. The same wire drawn without a move unlinks it.
  const stubCase = moved => {
    const {p, sch, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, layout: "col", includeAttached: true}));
    const c1 = parts(sch).find(i => i.ref === "C1_CH3"), lower = A.pins(c1, defs.get(c1.def), "schematic").map(q => q.at).sort((a, b) => b[1] - a[1])[0];
    const stub = {id: A.id(), kind: "wire", points: [lower.slice(), [lower[0], lower[1] + 5.08]]};
    C.prepareSettle(sch);
    if (moved) A.moveItem(c1, 0, 5.08);
    sch.items.push(stub);
    return {res: C.settle(p, sch, defs), ch3: group.channels[2], sch, c1, stub};
  };
  const {res, ch3, sch, c1, stub} = stubCase(true);
  assert.equal(ch3.role, "linked", "the stub of a moved member keeps the channel linked");
  assert.equal(res.message, undefined);
  assert.deepEqual(C.itemOverrides(sch, c1.id), ["pos"], "the move is the channel's override");
  assert.ok(!C.findOwner(sch, stub.id) && sch.items.includes(stub), "the stub stays on the sheet as the channel's own wire");
  const drawn = stubCase(false);
  assert.equal(drawn.ch3.role, "unlinked", "a wire drawn in a linked channel unlinks it");
  assert.match(drawn.res.message, /CH3 unlinked/);
}

{
  // C. A designator set in a copy in the same edit as its Master's (PCB Annotate, Update Schematic from
  //    PCB) is the copy's override, not rewritten from Master; sequence mode keeps its own numbers.
  for (const [mode, before, after] of [["suffix", "R1_CH2", "R2"], ["index", "R201", "R2"], ["sequence", null, "R2"]]) {
    const {p, sch, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 2, designatorMode: mode}));
    const masterId = Object.entries(group.channels[0].members).find(([, id]) => sch.items.find(i => i.id === id)?.ref?.startsWith("R1"))[0];
    const m = sch.items.find(i => i.id === group.channels[0].members[masterId]), c = sch.items.find(i => i.id === group.channels[1].members[masterId]);
    if (before) assert.equal(c.ref, before);
    C.prepareSettle(sch);
    m.ref = "R1"; c.ref = after;
    C.settle(p, sch, defs);
    assert.deepEqual([m.ref, c.ref], ["R1", after], mode + ": board-led designators stay");
    assert.deepEqual(C.itemOverrides(sch, c.id), mode === "sequence" ? [] : ["ref"], mode + ": the copy's designator is an override where Master would derive another");
    C.prepareSettle(sch);
    m.value = "33k";
    C.settle(p, sch, defs);
    assert.deepEqual([c.ref, c.value], [after, "33k"], mode + ": a later Master change keeps the override and syncs the rest");
  }
}

// Channel edits finish the wires (#364): resetting a channel wire that ended on a bare crossing
// takes away the junction it left there, so the crossing wires do not short.
{
  const {p, sch, defs} = makeChannelFixture(), g = 2.54;
  const X = {id: A.id(), kind: "wire", points: [[60 * g, 40 * g], [66 * g, 40 * g]]}, Y = {id: A.id(), kind: "wire", points: [[63 * g, 37 * g], [63 * g, 43 * g]]};
  const W = {id: A.id(), kind: "wire", points: [[60 * g, 46 * g], [66 * g, 46 * g]]};
  sch.items.push(X, Y, W);
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 2, prefix: "CH", layout: "row"}));
  const ch2 = group.channels[1], byId = id => sch.items.find(i => i.id === id);
  const [Xc, Yc, Wc] = [X, Y, W].map(w => byId(ch2.members[w.id]));
  const separate = () => { const c = A.connectivity(sch, defs); return c.byWire.get(Xc.id) !== c.byWire.get(Yc.id); };
  assert.ok(separate());
  C.prepareSettle(sch);
  Wc.points = [[60 * g + ch2.dx, 46 * g + ch2.dy], [63 * g + ch2.dx, 46 * g + ch2.dy], [63 * g + ch2.dx, 40 * g + ch2.dy]];
  WaffleWireEdit.finish(sch, defs, [Wc]);
  C.settle(p, sch, defs);
  assert.equal(ch2.role, "linked");
  assert.ok(!separate(), "the channel wire ending on the crossing joins both");
  C.resetOverride(p, sch, defs, Wc.id, "points");
  assert.ok(separate(), "Reset leaves no junction shorting the bare crossing");
}

// A channel copy of an automatic junction is automatic too (#382): deleting the copy's T wire prunes it.
{
  const {p, sch, defs} = makeChannelFixture(), g = 2.54;
  const X = {id: A.id(), kind: "wire", points: [[60 * g, 40 * g], [66 * g, 40 * g]]}, T = {id: A.id(), kind: "wire", points: [[63 * g, 40 * g], [63 * g, 44 * g]]};
  sch.items.push(X, T);
  const [dot] = WaffleWireEdit.finish(sch, defs, [T]);
  assert.equal(dot?.auto, true, "the T gets an automatic junction");
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, [X.id, T.id, dot.id], {count: 2, prefix: "CH", layout: "row"}));
  const members = group.channels[1].members, copy = sch.items.find(i => i.id === members[dot.id]), stem = sch.items.find(i => i.id === members[T.id]);
  assert.equal(copy?.auto, true, "the channel copy of the junction is automatic");
  const before = WaffleWireEdit.wireSnapshot(sch, defs, [stem]);
  A.takeItems(sch, new Set([stem.id]));
  WaffleWireEdit.finish(sch, defs, [], {beforePolys: before});
  assert.ok(!sch.items.includes(copy), "deleting the copy's T wire prunes the copied junction");
}

// Repeat finishes the copies' wires: a copy whose wire ends on a wire already on the sheet gets the
// T-junction any other edit would place; with no such contact the nets are the same as without defs.
{
  const {p, sch, defs} = makeChannelFixture(), g = 2.54;
  const W = {id: A.id(), kind: "wire", points: [[60 * g, 40 * g], [64 * g, 40 * g]]};
  sch.items.push(W);
  const plan = C.buildPlan(p, sch, defs, [W.id], {count: 2, prefix: "CH", layout: "row"});
  const ch2 = plan.channels[1], end = [64 * g + ch2.dx, 40 * g + ch2.dy];
  const E = {id: A.id(), kind: "wire", points: [[end[0], end[1] - 5 * g], [end[0], end[1] + 5 * g]]};
  sch.items.push(E);
  const res = C.applyPlan(p, sch, plan, {defs});
  assert.deepEqual(res.wired.map(i => i.kind), ["junction"], "the copy ending on a wire gets its T-junction");
  assert.ok(A.same([res.wired[0].x, res.wired[0].y], end));
  // Nets as groups of designator.pin, so two fixtures with different item ids compare.
  const nets = (q, d) => {
    const c = A.connectivity(q, d), byNet = new Map();
    for (const i of q.items) if (i.kind === "part") for (const pin of A.pins(i, d.get(i.def), "schematic")) {
      const n = c.byPin.get(i.id + "/" + pin.number);
      if (n != null) byNet.set(n, [...(byNet.get(n) || []), i.ref + "." + pin.number]);
    }
    return [...byNet.values()].map(v => v.sort().join(" ")).sort();
  };
  const a = makeChannelFixture(), b = makeChannelFixture();
  for (const [f, o] of [[a, {}], [b, {defs: b.defs}]]) {
    const ids = f.sch.items.map(i => i.id);
    C.applyPlan(f.p, f.sch, C.buildPlan(f.p, f.sch, f.defs, ids, {count: 3, prefix: "CH", layout: "row"}), o);
  }
  assert.deepEqual(nets(b.sch, b.defs), nets(a.sch, a.defs), "finishing the copies leaves the fixture's nets as they were");
}

// Every channel mutator finishes the wires it moves, adds or drops: a copy that ends on a wire
// outside the group gets its T-junction, and a dropped copy takes its junction with it.
{
  const g = 2.54, jAt = (sch, pt) => sch.items.filter(i => i.kind === "junction" && A.same([i.x, i.y], pt)).length;
  const across = pt => ({id: A.id(), kind: "wire", points: [[pt[0], pt[1] - 5 * g], [pt[0], pt[1] + 5 * g]]});
  const setup = (count = 2) => {
    const f = makeChannelFixture(), W = {id: A.id(), kind: "wire", points: [[60 * g, 40 * g], [64 * g, 40 * g]]};
    f.sch.items.push(W);
    const {group} = C.applyPlan(f.p, f.sch, C.buildPlan(f.p, f.sch, f.defs, [W.id], {count, prefix: "CH", layout: "row"}));
    return {...f, W, group, copy: ch => f.sch.items.find(i => i.id === ch.members[W.id])};
  };
  const endOf = (ch, x = 64) => [x * g + ch.dx, 40 * g + ch.dy];
  { // settle: Master's wire grows, so the copy now ends on a wire outside the group
    const s = setup(), ch2 = s.group.channels[1], end = endOf(ch2, 66);
    s.sch.items.push(across(end));
    C.prepareSettle(s.sch);
    s.W.points = [[60 * g, 40 * g], [66 * g, 40 * g]];
    C.settle(s.p, s.sch, s.defs);
    assert.deepEqual(s.copy(ch2).points.at(-1), end);
    assert.equal(jAt(s.sch, end), 1, "settle finishes the synced copy");
  }
  { // relinkChannel: the copy goes back to Master's shape, onto the wire outside
    const s = setup(), ch2 = s.group.channels[1], c = s.copy(ch2), end = endOf(ch2);
    C.unlinkChannel(s.sch, s.group.id, ch2.id);
    c.points = [c.points[0], endOf(ch2, 62)];
    s.sch.items.push(across(end));
    C.relinkChannel(s.p, s.sch, s.defs, s.group.id, ch2.id);
    assert.equal(jAt(s.sch, end), 1, "relinkChannel finishes the restored copy");
  }
  { // pushOverrideToAll: CH2's longer wire goes to CH3 too, onto the wire outside
    const s = setup(3), [, ch2, ch3] = s.group.channels, end = endOf(ch3, 66);
    C.prepareSettle(s.sch);
    s.copy(ch2).points = [endOf(ch2, 60), endOf(ch2, 66)];
    C.settle(s.p, s.sch, s.defs);
    s.sch.items.push(across(end));
    C.pushOverrideToAll(s.p, s.sch, s.defs, s.copy(ch2).id, "points");
    assert.equal(jAt(s.sch, end), 1, "pushOverrideToAll finishes the copies it writes");
  }
  { // relayoutGroup: CH2 moves under a column layout, onto the wire outside
    const s = setup(), probe = structuredClone(s.sch);
    C.relayoutGroup(probe, s.group.id, {layout: "col"});
    const end = endOf(probe.channelGroups[0].channels[1]);
    s.sch.items.push(across(end));
    C.relayoutGroup(s.sch, s.group.id, {layout: "col", defs: s.defs});
    assert.equal(jAt(s.sch, end), 1, "relayoutGroup finishes the channels it moves");
  }
  { // setChannelCount: a new channel lands on the wire outside; removing it takes its junction
    const s = setup(), ch2 = s.group.channels[1], end = [64 * g + 2 * ch2.dx, 40 * g + 2 * ch2.dy];
    s.sch.items.push(across(end));
    C.setChannelCount(s.p, s.sch, s.defs, s.group.id, 3);
    assert.equal(jAt(s.sch, end), 1, "setChannelCount finishes the channels it adds");
    C.setChannelCount(s.p, s.sch, s.defs, s.group.id, 2);
    assert.equal(jAt(s.sch, end), 0, "setChannelCount prunes the junctions of the channels it drops");
  }
}

// 10. Annotate + channel groups (#356): suffix, index, sequence, explicit override preservation,
//     collision avoidance, PCB back-annotation, and zero spurious overrides through WaffleCommit.
{
  const commitEdit = (p, fn) => {
    const keeper = WaffleHeadlessKeeper.inPlace(p, (was, now) => WaffleProposal.changedDocuments(was, now));
    const res = WaffleCommit.run(keeper, fn);
    assert.ok(!res.refused, JSON.stringify(res.refused));
    return res;
  };

  // A. Suffix mode: renumbering Master derives linked channel designators cleanly without overrides,
  //    preserves explicit user overrides, avoids colliding with overrides, and back-annotates PCB.
  {
    const {p, sch, board, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, designatorMode: "suffix"}));
    WaffleECO.update(p, {board: board.id, rooms: true});
    const r1ch2 = parts(sch).find(i => i.ref === "R1_CH2");
    commitEdit(p, () => { r1ch2.ref = "R99"; });
    assert.deepEqual(C.itemOverrides(sch, r1ch2.id), ["ref"], "explicit override recorded on CH2");
    const plan = WaffleAnnotate.plan(p, {action: "annotate", order: "across-down"});
    assert.equal(plan.duplicates.length, 0, "no duplicates proposed");
    const job = WaffleAnnotate.prepare(p, plan, {boards: "*"});
    commitEdit(p, () => job.execute());
    const byId = id => sch.items.find(i => i.id === id);
    const master = group.channels[0], ch2 = group.channels[1], ch3 = group.channels[2];
    for (const [mId, id] of Object.entries(master.members)) {
      const m = byId(id);
      if (m?.kind !== "part") continue;
      assert.ok(m.ref.endsWith("_CH1"), "Master keeps _CH1 suffix: " + m.ref);
      const p3 = byId(ch3.members[mId]);
      assert.equal(p3.ref, m.ref.replace(/_CH1$/, "_CH3"), "CH3 derives from Master");
      assert.deepEqual(C.itemOverrides(sch, p3.id), [], "no spurious override on CH3");
      const bp3 = board.items.find(i => i.kind === "part" && i.link === p3.link);
      assert.equal(bp3?.ref, p3.ref, "CH3 PCB footprint back-annotated");
    }
    assert.equal(r1ch2.ref, "R99", "explicit user ref override on CH2 preserved");
    assert.deepEqual(C.itemOverrides(sch, r1ch2.id), ["ref"], "explicit override stays marked");
    assert.ok(C.inStep(p, sch, defs, group), "group remains in step after annotate");

    // Collision avoidance: an explicit override claiming R1_CH3 forces Master to skip n=1 for R.
    const r2ch2 = parts(sch).find(i => i.ref.startsWith("R") && i.channel === ch2.id && i !== r1ch2);
    commitEdit(p, () => { r2ch2.ref = "R1_CH3"; });
    const plan2 = WaffleAnnotate.plan(p, {action: "annotate", order: "up-across"});
    assert.equal(plan2.duplicates.length, 0, "collision with explicit override avoided");
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan2, {boards: "*"}).execute());
    assert.equal(r2ch2.ref, "R1_CH3", "colliding override preserved");
    assert.ok(C.inStep(p, sch, defs, group));
    A.validate(p);
  }

  // B. Index mode (R101, R201, R301): renumbering preserves index scheme without overrides.
  {
    const {p, sch, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, designatorMode: "index"}));
    const r201 = parts(sch).find(i => i.ref === "R201");
    commitEdit(p, () => { r201.ref = "R888"; });
    const plan = WaffleAnnotate.plan(p, {action: "annotate", order: "across-down"});
    assert.equal(plan.duplicates.length, 0);
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan, {boards: "*"}).execute());
    assert.equal(r201.ref, "R888", "index mode override preserved");
    const masterR = parts(sch).filter(i => i.channel === group.channels[0].id && i.ref.startsWith("R")).map(i => i.ref).sort();
    const ch3R = parts(sch).filter(i => i.channel === group.channels[2].id && i.ref.startsWith("R")).map(i => i.ref).sort();
    assert.deepEqual(masterR, ["R101", "R102"]);
    assert.deepEqual(ch3R, ["R301", "R302"]);
    for (const part of parts(sch).filter(i => i.channel === group.channels[2].id)) assert.deepEqual(C.itemOverrides(sch, part.id), []);
    assert.ok(C.inStep(p, sch, defs, group));
  }

  // C. Sequence mode & two-step Reset All -> Update flow.
  {
    const {p, sch, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 2, designatorMode: "sequence"}));
    const reset = WaffleAnnotate.plan(p, {action: "reset-all"});
    const updated = WaffleAnnotate.plan(p, {action: "update", proposed: reset.proposed});
    assert.equal(updated.duplicates.length, 0);
    commitEdit(p, () => WaffleAnnotate.prepare(p, updated, {boards: "*"}).execute());
    assert.ok(C.inStep(p, sch, defs, group), "sequence mode stays in step without overrides");
    for (const part of parts(sch).filter(i => i.channel === group.channels[1].id)) assert.deepEqual(C.itemOverrides(sch, part.id), []);
  }

  // D. Index mode with sheet suffixes containing '_', '-', or digits ('_A', '-S1') terminates cleanly without overrides.
  for (const sheetSuffix of ["_A", "-S1"]) {
    const {p, sch, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, designatorMode: "index"}));
    const plan = WaffleAnnotate.plan(p, {action: "annotate", sheets: {[sch.id]: {suffix: sheetSuffix}}});
    assert.equal(plan.duplicates.length, 0, "index + " + sheetSuffix + ": no duplicates");
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan, {boards: "*"}).execute());
    const masterR = parts(sch).filter(i => i.channel === group.channels[0].id && i.ref.startsWith("R")).map(i => i.ref).sort();
    const ch2R = parts(sch).filter(i => i.channel === group.channels[1].id && i.ref.startsWith("R")).map(i => i.ref).sort();
    assert.deepEqual(masterR, ["R101" + sheetSuffix, "R102" + sheetSuffix], "Master keeps index + " + sheetSuffix);
    assert.deepEqual(ch2R, ["R201" + sheetSuffix, "R202" + sheetSuffix], "CH2 derives index + " + sheetSuffix);
    for (const part of parts(sch).filter(i => i.channel === group.channels[1].id)) assert.deepEqual(C.itemOverrides(sch, part.id), []);
    assert.ok(C.inStep(p, sch, defs, group));
  }

  // E. Multi-unit packages in Annotate + channel groups: unannotated autoUnit gates and matching:'sheet'
  //    propagate unit numbers and unify component links on linked channels with zero duplicates.
  {
    const p = A.project("MultiUnitCh", WaffleParts.catalogue), [sch] = p.documents;
    const def = p.library.find(d => d.id === "std-opamp");
    def.unitCount = 2;
    sch.items.push(
      {id: "ua", kind: "part", def: "std-opamp", ref: "U?", value: "", x: 10, y: 10, angle: 0, link: "lu-a", pinNets: {}},
      {id: "ub", kind: "part", def: "std-opamp", ref: "U?", value: "", x: 30, y: 10, angle: 0, link: "lu-b", pinNets: {}}
    );
    const defs = new Map(p.library.map(d => [d.id, d]));
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, ["ua", "ub"], {count: 2, designatorMode: "suffix"}));
    const plan = WaffleAnnotate.plan(p, {action: "update", order: "across-down"});
    assert.deepEqual(plan.duplicates, [], "autoUnit multi-unit gates produce no duplicates on CH2");
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan, {boards: null}).execute());
    const ch2Gates = parts(sch).filter(i => i.channel === group.channels[1].id).sort((a, b) => (a.unit || 1) - (b.unit || 1));
    assert.deepEqual(ch2Gates.map(g => [g.ref, A.unitOf(g) || 1]), [["U1_CH2", 1], ["U1_CH2", 2]], "CH2 gates receive distinct units");
    assert.equal(ch2Gates[0].link, ch2Gates[1].link, "CH2 gates share unified component link");

    // matching: 'sheet' completing an existing package on Master also completes and unifies CH2's package.
    const p2 = A.project("MultiUnitMatch", WaffleParts.catalogue), [sch2] = p2.documents;
    p2.library.find(d => d.id === "std-opamp").unitCount = 2;
    sch2.items.push(
      {id: "g1", kind: "part", def: "std-opamp", ref: "U1", value: "", x: 10, y: 10, angle: 0, unit: 1, link: "lg1", pinNets: {}},
      {id: "g2", kind: "part", def: "std-opamp", ref: "U?", value: "", x: 30, y: 10, angle: 0, unit: 2, link: "lg2", pinNets: {}}
    );
    const defs2 = new Map(p2.library.map(d => [d.id, d]));
    const {group: g2} = C.applyPlan(p2, sch2, C.buildPlan(p2, sch2, defs2, ["g1", "g2"], {count: 2, designatorMode: "suffix"}));
    const plan2 = WaffleAnnotate.plan(p2, {action: "update", matching: "sheet", order: "across-down"});
    assert.deepEqual(plan2.duplicates, []);
    commitEdit(p2, () => WaffleAnnotate.prepare(p2, plan2, {boards: null}).execute());
    const ch2M = parts(sch2).filter(i => i.channel === g2.channels[1].id);
    assert.deepEqual(ch2M.map(g => g.ref), ["U1_CH2", "U1_CH2"]);
    assert.equal(ch2M[0].link, ch2M[1].link, "matching: 'sheet' unifies CH2 component links");

    // Already-annotated Master multi-unit pair + pending CH2 gate 2 still joins CH2 gate 1 cleanly.
    const ch2Gate2 = ch2M.find(g => (A.unitOf(g) || 1) === 2);
    ch2Gate2.ref = "U?_CH2"; ch2Gate2.link = "orphan-link";
    const plan3 = WaffleAnnotate.plan(p2, {action: "update", order: "across-down"});
    assert.deepEqual(plan3.duplicates, []);
    commitEdit(p2, () => WaffleAnnotate.prepare(p2, plan3, {boards: null}).execute());
    assert.equal(ch2Gate2.ref, "U1_CH2", "pending CH2 gate 2 joins already-numbered CH2 gate 1");
    assert.equal(ch2M[0].link, ch2Gate2.link, "pending CH2 gate 2 unifies link with CH2 gate 1");
  }

  // F. designatorLocked: true on a linked channel part is never overwritten by Annotate or WaffleSchChannels.settle/arrived.
  {
    const {p, sch, board, defs} = makeChannelFixture();
    const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3, designatorMode: "suffix"}));
    WaffleECO.update(p, {board: board.id, rooms: true});
    const locked = parts(sch).find(i => i.ref === "R2_CH2");
    locked.designatorLocked = true;
    const plan = WaffleAnnotate.plan(p, {action: "annotate", order: "across-down", sheets: {[sch.id]: {startIndex: 10}}});
    assert.equal(plan.duplicates.length, 0);
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan, {boards: "*"}).execute());
    assert.equal(locked.ref, "R2_CH2", "designatorLocked linked part was NOT silently renamed");
    assert.equal(C.inStep(p, sch, defs, group), true, "designatorLocked part does not report spurious drift");
    // Re-check reconcileArrived respects designatorLocked too.
    WaffleCommit.arrived(p);
    const masterR2 = parts(sch).find(i => i.channel === group.channels[0].id && i.sourceLink === locked.sourceLink);
    masterR2.ref = "R77_CH1";
    WaffleCommit.arrived(p, [{doc: sch}]);
    assert.equal(locked.ref, "R2_CH2", "reconcileArrived never overwrites designatorLocked ref");
  }

  // G. Selection scope ('only-selected' with only Master selected) keeps linked channel schematic & PCB in step.
  {
    const {p, sch, board, defs} = makeChannelFixture();
    C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 2, designatorMode: "suffix"}));
    WaffleECO.update(p, {board: board.id, rooms: true});
    const mR1 = parts(sch).find(i => i.ref === "R1_CH1"), cR1 = parts(sch).find(i => i.ref === "R1_CH2");
    const plan = WaffleAnnotate.plan(p, {
      action: "annotate",
      selected: [mR1.id],
      sheets: {[sch.id]: {scope: "only-selected", startIndex: 10}}
    });
    commitEdit(p, () => WaffleAnnotate.prepare(p, plan, {boards: "*"}).execute());
    const bpCH2 = board.items.find(i => i.kind === "part" && i.link === cR1.link);
    assert.equal(mR1.ref, "R10_CH1");
    assert.equal(cR1.ref, "R10_CH2");
    assert.equal(bpCH2.ref, "R10_CH2", "linked PCB footprint stays in sync with schematic under only-selected scope");
  }
}

// 11. Non-commit arrived sync paths (#356): Format 2 open / Git merge replaceProject never mutate
//     saved files on open; collaborative peer patches reconcile untouched in-step fields only and
//     never overwrite overrides, concurrent edits, pre-existing drift, or released revisions.
{
  const {p, sch, defs} = makeChannelFixture();
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3}));
  const r1m = parts(sch).find(i => i.ref === "R1_CH1");
  const r1c2 = parts(sch).find(i => i.ref === "R1_CH2");
  const r1c3 = parts(sch).find(i => i.ref === "R1_CH3");
  // Record explicit override on CH3, and simulate unrecorded drift on CH2 (e.g. hand-edited Format 2 / CLI merge).
  C.prepareSettle(sch);
  r1c3.value = "47k";
  C.settle(p, sch, defs);
  r1c2.value = "33k"; // unrecorded drift (no override in channelGroups)

  // A. File open / replaceProject (arrived with no touched): zero mutations, drift reported via driftNotes.
  const beforeOpen = JSON.stringify(p);
  assert.deepEqual(WaffleCommit.arrived(p), [], "open arrival mutates nothing");
  assert.equal(JSON.stringify(p), beforeOpen, "saved project opens byte-for-byte unchanged");
  assert.equal(C.inStep(p, sch, defs, group), false);
  const notes = C.driftNotes(p, defs);
  assert.equal(notes.length, 1, "only CH2 drift is reported, not CH3 explicit override");
  assert.match(notes[0], /CH2.*out of step.*CH1/i);

  // B. Peer patch while CH2 had pre-existing drift: Master changes 10k -> 12k; CH2's pre-existing 33k is NOT clobbered.
  r1m.value = "12k";
  assert.deepEqual(WaffleCommit.arrived(p, [{doc: sch}]), [], "pre-existing drift is never guessed over");
  assert.equal(r1c2.value, "33k", "CH2 pre-existing difference preserved");
  assert.equal(r1c3.value, "47k", "CH3 explicit override preserved");

  // C. Bring CH2 back in step, establish baseline, then simulate peer patch updating Master 12k -> 22k:
  //    CH2 (untouched & in step before patch) safely reconciles; CH3 (overridden) stays 47k.
  r1c2.value = "12k";
  WaffleCommit.arrived(p); // establish clean baseline
  assert.ok(C.inStep(p, sch, defs, group));
  r1m.value = "22k";
  const moved = WaffleCommit.arrived(p, [{doc: sch}]);
  assert.equal(moved.length, 1);
  assert.ok(moved[0].items.includes(r1c2), "untouched in-step CH2 reconciled on peer arrival");
  assert.equal(r1c2.value, "22k");
  assert.equal(r1c3.value, "47k", "CH3 explicit override still preserved");

  // D. Concurrent peer edit on BOTH Master and CH2: CH2's arriving value is NOT overwritten.
  r1m.value = "68k";
  r1c2.value = "82k";
  assert.deepEqual(WaffleCommit.arrived(p, [{doc: sch}]), [], "concurrent edit on linked channel is not overwritten");
  assert.equal(r1c2.value, "82k");
  assert.ok(C.driftNotes(p, defs).some(n => n.includes("CH2")), "remaining drift is warned");

  // E. Sub-nanometer float jitter on linked pos/points still allows safe reconcileArrived (matches settle's normVal).
  r1c2.value = "68k";
  r1c2.x = r1m.x + group.channels[1].dx + 1e-9;
  WaffleCommit.arrived(p); // establish baseline with 1e-9 jitter
  r1m.x += 5.08;
  const movedPos = WaffleCommit.arrived(p, [{doc: sch}]);
  assert.equal(movedPos.length, 1, "float jitter does not block safe reconcileArrived");
  assert.ok(Math.abs(r1c2.x - (r1m.x + group.channels[1].dx)) < 1e-6);

  // F. driftNotes scoped by group identity: two groups sharing prefix 'CH' do not leak drift notes across groups.
  const {p: pTwo, sch: sTwo, defs: dTwo} = makeChannelFixture();
  const r1 = parts(sTwo).find(i => i.ref === "R1"), r2 = parts(sTwo).find(i => i.ref === "R2");
  const {group: gA} = C.applyPlan(pTwo, sTwo, C.buildPlan(pTwo, sTwo, dTwo, [r1.id], {count: 2, prefix: "CH"}));
  const {group: gB} = C.applyPlan(pTwo, sTwo, C.buildPlan(pTwo, sTwo, dTwo, [r2.id], {count: 2, prefix: "CH"}));
  sTwo.items.find(i => i.id === gB.channels[1].members[r2.id]).value = "999k";
  assert.deepEqual(C.driftNotes(pTwo, dTwo, [sTwo], gA), [], "Group 1 gets no drift notes from Group 2");
  assert.equal(C.driftNotes(pTwo, dTwo, [sTwo], gB).length, 1, "Group 2 gets its own drift note");

  // G. Undo refreshes groupBaselines via host change({source:'undo'}), so a subsequent peer patch
  //    does not mistake the restored pre-undo Master value for a new peer change.
  const {p: pU, sch: sU, defs: dU} = makeChannelFixture();
  C.applyPlan(pU, sU, C.buildPlan(pU, sU, dU, sU.items.map(i => i.id), {count: 2}));
  const listeners = new Map();
  const mockHost = {
    registerAction() {},
    on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return () => listeners.get(ev).delete(fn); },
    doc: () => sU, project: () => pU, defs: () => dU, selection: () => [], currentId: () => sU.id
  };
  C.install(mockHost);
  const mU = parts(sU).find(i => i.ref === "R1_CH1"), cU = parts(sU).find(i => i.ref === "R1_CH2");
  C.prepareSettle(sU); mU.value = "22k"; C.settle(pU, sU, dU);
  assert.deepEqual([mU.value, cU.value], ["22k", "22k"]);
  // Simulate undo restoring R1_CH1 and R1_CH2 to "10k" and emitting change({source: "undo"}).
  mU.value = "10k"; cU.value = "10k";
  for (const fn of listeners.get("change") || []) fn({source: "undo"});
  // Now a peer patch changes ONLY R1_CH2 to "33k" (unrecorded drift) while Master stayed "10k".
  cU.value = "33k";
  assert.deepEqual(WaffleCommit.arrived(pU, [{doc: sU}]), [], "undo refreshed baseline so peer patch does not overwrite CH2");
  assert.equal(cU.value, "33k");
}

// 12. ECO opt-in stale-room removal (#356): removeRoom is opt-in by default, respects locked rooms,
//     and removes stale inline-channel rooms when opted in (removeRooms: true or only: ["removeRoom"]).
{
  const {p, sch, board, defs} = makeChannelFixture();
  const {group} = C.applyPlan(p, sch, C.buildPlan(p, sch, defs, sch.items.map(i => i.id), {count: 3}));
  WaffleECO.update(p, {board: board.id, rooms: true});
  assert.equal(board.rooms.length, 3, "3 channel rooms created");
  C.setChannelCount(p, sch, defs, group.id, 2);

  // Default plan: reports issue and lists removeRoom as unticked (opt-in).
  const planDefault = WaffleECO.plan(p, {board: board.id});
  const rmRow = planDefault.changes.find(c => c.action === "removeRoom");
  assert.ok(rmRow, "stale room appears as removeRoom change");
  assert.equal(rmRow.selected, false, "removeRoom is opt-in (default off)");
  assert.ok(planDefault.issues.some(i => i.includes("no longer in the schematic")), "issue note kept");
  WaffleECO.execute(p, planDefault);
  assert.equal(board.rooms.length, 3, "default ECO keeps stale room until opted in");

  // Locked stale room is never removed, and ECO warnings label it as a locked room (not a locked footprint).
  const stale = board.rooms.find(r => r.id === rmRow.roomId);
  stale.locked = true;
  const planLocked = WaffleECO.plan(p, {board: board.id, removeRooms: true});
  assert.ok(!planLocked.changes.some(c => c.action === "removeRoom"), "locked stale room has no removeRoom change");
  assert.ok(planLocked.issues.some(i => i.includes("is locked and is kept")));
  const lockedWarnings = WaffleECO.warnings(p, planLocked);
  assert.ok(lockedWarnings.some(w => w.kind === "locked" && /1 locked room is left unchanged/.test(w.text)), "locked room warning says room, not footprint");
  assert.ok(!lockedWarnings.some(w => /locked footprint/.test(w.text)), "no mislabelled locked footprint warning");
  delete stale.locked;

  // Opt-in removeRooms: true validates on a copy and removes only the stale room.
  const planRemove = WaffleECO.plan(p, {board: board.id, removeRooms: true});
  const rmSelected = planRemove.changes.find(c => c.action === "removeRoom");
  assert.equal(rmSelected.selected, true);
  assert.match(WaffleECO.describe(rmSelected), /^Remove room /);
  const dry = WaffleECO.validate(p, planRemove);
  assert.equal(dry.valid, true);
  assert.equal(board.rooms.length, 3, "dry validation leaves board untouched");
  const exec = WaffleECO.execute(p, planRemove);
  assert.equal(exec.failed, 0);
  assert.equal(board.rooms.length, 2, "stale room removed, 2 live rooms kept");
  assert.ok(!board.rooms.some(r => r.id === rmSelected.roomId));
  A.validate(p);
}

console.log("Channeled schematics headless tests passed.");
