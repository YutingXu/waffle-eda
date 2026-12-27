"use strict";
// Flex and rigid-flex boards of open-source designs, drawn in Altium Designer: what each file holds of its stacks,
// regions, bends and stiffeners arrives, the regions fill the outline exactly, and nothing of it changes through a
// save, a reopen and an Altium copy. The files are not in the repository. The suite looks for them in
// $WAFFLE_ALTIUM_FLEX or ~/.cache/waffle/permissive-corpus/altium and says which ones it left out.
// Run: node tests/formats/altium-flex-boards.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs"), oracle = require("../support/pour-oracle.cjs");
for (const name of ["altium-ids", "pcb-draw", "pcb-text", "zip", "rigid-flex", "flex-fold", "fab-outputs", "altium-export", "ipc2581",
  "sch-patch", "pcb-patch", "source-copy"]) require(appFile(name + ".js"));
const A = Waffle, S = WaffleStackup, R = WaffleRigidFlex;
const root = process.env.WAFFLE_ALTIUM_FLEX || path.join(os.homedir(), ".cache/waffle/permissive-corpus/altium");

// main and flex: thickness in mm of the board's own stack, and of its other stacks. regions: all, flexible.
// holes: how many have no land on a layer they are drawn on, because their region lacks it.
// bends: angle and inside radius as the file has them. folds: how many of them the 3D view can fold, where that is all.
const boards = [
  ["cosmiic-pg4/NNP-DWG-125-001-000 PG4 PCB Files/PG4D.PcbDoc", {copper: 4, main: .386, other: [.157], regions: [12, 6], bends: "90/7.57 90/2.1 90/1.66 90/2.1 90/1.2 90/0.25 90/3.04", folds: 7}],
  ["cosmiic-bp2/NNP-DWG-165-001-000 BP2 PCB Files/NNP-DWG-165-001-000 BP2 Fabrication/NNP-DWG-165-001-000 BP2 PCB, Unpopulated.PcbDoc", {copper: 4, main: .37, other: [.11], regions: [14, 8], bends: "90/0.25 90/0.25 90/0.25 90/0.25"}],
  ["cosmiic-nova/64 Channel Recording Module/Design/PCB/NOVA V1/UM-64NNP-V1 rev 0.18.PcbDoc", {copper: 6, main: .554, other: [.193], regions: [6, 2], bends: "-90/0.7 -180/1.54", holes: "Top/5 Inner 1/5 Inner 4/5 Bottom/5"}],
  ["opennerve-ipg-gen1/Gen1 PCBA/PCBA-Altium/HORNET-1-IPG.PcbDoc", {copper: 8, main: .62, other: [.163], regions: [8, 3]}],
  ["gapses-electrodes/hardware/PCBs/electrodes_interface_pcb/electrodes_interface_pcb.PcbDoc", {copper: 4, main: .722, other: [.177], regions: [31, 15], holes: "Top/30 Bottom/30"}],
  ["osp-bte-flex/Hardware/DJB (Digital BTE-RIC)/djb_v2/djb_v2_flex/djb_v2_flex.PcbDoc", {copper: 2, main: .051, other: [.075], regions: [2, 1], bends: "-40/0.7 130/0.7 10/4.04 37/21.66", folds: 4}],
  ["densor-dental/TEG_harvester_battery_free/hardware/Dental Sensor V400/Dental Sensor - V400.PcbDoc", {copper: 2, main: .187, other: [], regions: [1, 1], bends: "15/2 15/2 15/2 15/2 15/2 20/20 15/2", folds: 7}],
  ["densor-dental/TEG_harvester_battery_free/hardware/Dental Sensor V110/Dental Sensor.PcbDoc", {copper: 2, main: .187, other: [], regions: [1, 1], bends: "40/30", folds: 1}],
  ["bci-fnirs-flex/Hardware/AltiumFiles/Multi_Channel_Flex/PCB2.PcbDoc", {copper: 4, main: .467, other: [.367], regions: [3, 3], stiffeners: "Bottom/0.1"}],
  ["dyneumo-light-io/PCB/Light_IO_flex/Light_IO_flex.PcbDoc", {copper: 2, main: .345, other: [.31], regions: [1, 1], stiffeners: "Bottom/0.2"}],
  ["senswear-ring/SensWear-V1R1-Main/PCB/SensWear-V1R1-MainBoard.PcbDoc", {copper: 4, main: .203, other: [], regions: [1, 1]}],
  ["senswear-ring/SensWear-V1R1-Touch/PCB/SensWear-V1R1-Touch.PcbDoc", {copper: 4, main: .203, other: [], regions: [1, 0]}],
  ["opennerve-xlboard/AMS Lead PCBA/XLBoard.PcbDoc", {copper: 2, main: .172, other: [], regions: [1, 0]}],
  ["buddie-fpc-l/PCB/FPC-L-V2.1.PcbDoc", {copper: 2, main: .411, other: [], regions: [1, 0]}],
  ["sensortape/Slave_hw/PCB_SensorTapeFlex_v1.PcbDoc", {copper: 2, main: .411, other: [], regions: [1, 0]}],
];
const mm = n => +n.toFixed(2);
const flexOf = d => JSON.parse(JSON.stringify([d.outline, d.stackup]));

// The copper layers without a land of a hole that is drawn on them, with the number of such holes.
function bare(board, defs) {
  const all = S.copperLayers(board, defs), count = new Map(), ask = (p, part) => {
    const here = WaffleLayers.holeLayers(p, part, board);
    if (here) for (const layer of all) if (WaffleLayers.onLayer("Multi", layer, p) && !here.includes(layer)) count.set(layer, (count.get(layer) || 0) + 1);
  };
  for (const i of board.items) if (i.kind === "via" || i.kind === "pad") ask(i, null); else if (i.kind === "part") for (const p of A.placedFootprint(defs, i, board)?.pads || []) ask(p, i);
  return all.filter(l => count.has(l)).map(l => l + "/" + count.get(l)).join(" ");
}

let read = 0;
for (const [file, want] of boards) {
  const at = path.join(root, file), name = path.basename(file);
  if (!fs.existsSync(at)) continue;
  read++;
  const bytes = fs.readFileSync(at), {project, board, defs} = oracle.load([{name, bytes: new Uint8Array(bytes)}]), s = board.stackup;
  const resolved = R.regionsResolved(board, defs);
  const [main, ...other] = S.substacks(s).map(x => +S.total(x).toFixed(3));
  assert.deepEqual({copper: S.copperLayers(board, defs).length, main, other,
    regions: [resolved.regions.length, resolved.regions.filter(r => r.flex).length], bends: (s.bends || []).map(b => mm(b.angle) + "/" + mm(b.radius)).join(" "),
    stiffeners: resolved.stiffeners.map(x => x.side + "/" + mm(x.thickness)).join(" ")},
  {copper: want.copper, main: want.main, other: want.other, regions: want.regions, bends: want.bends || "", stiffeners: want.stiffeners || ""}, name);
  assert.equal(bare(board, defs), want.holes || "", name + ": holes in a region without some of their layers");
  // regionsResolved() repairs regions that do not fit, so the ones it returns are the imported ones only if they fit.
  assert.ok(resolved.coverage.ok, name + ": " + JSON.stringify(resolved.coverage));
  if (s.regions) assert.deepEqual(R.regions(board).map(r => r.points), s.regions.map(r => r.points), name);
  if (want.folds) assert.equal(WaffleFlexFold.plan(board, defs, {}).bends.filter(b => b.folds).length, want.folds, name);

  const saved = JSON.parse(JSON.stringify(project));
  A.validate(saved);
  const kept = saved.documents.find(d => d.id === board.id), before = flexOf(board);
  assert.deepEqual(flexOf(kept), before, name + ": save and reopen");
  const copy = Buffer.from(WaffleSourceCopy.prepare(kept, saved.library, bytes).bytes);
  assert.ok(copy.equals(bytes), name + ": the Altium copy of an unchanged board is the file");
  assert.deepEqual(flexOf(oracle.load([{name, bytes: new Uint8Array(copy)}]).board), before, name + ": the copy imported again");
}
console.log(read ? "PASS Altium flex boards: " + read + " of " + boards.length + " files, with their stacks, regions, bends and stiffeners through a save and an Altium copy."
  : "SKIP Altium flex boards: no files in " + root);
