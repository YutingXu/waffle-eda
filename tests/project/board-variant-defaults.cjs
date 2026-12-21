"use strict";
// The board and variant an output uses when none is named, and a board-bound output's BOM. The kernel owns the
// omitted board (Waffle.boardSelection: the first board, or the panel's first source); the BOM collector, output
// jobs, the release BOM check, DFM, the netlist, panelizing, KiCad export and MCP all ask it. A job that names its
// board lists that board's parts in its BOM, as its pick and place does; with no board named the BOM is the project's.
// A BOM view pinned to a removed variant refuses, as an output pin does.
require("../support/utc.cjs");
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "project-session", "hierarchy", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance",
  "pcb-pours", "stackup", "board-shape", "rigid-flex", "zip", "variants", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom",
  "step-export", "kicad-export", "sch-objects", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs", "netlist", "dfm", "ipc356",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "release-worker-modules", "release"]) require(appFile(m + ".js"));
require("../../mcp/headless.js");
const A = Waffle, B = WaffleBOM, J = WaffleOutputJobs, V = WaffleVariants;
const date = new Date(Date.UTC(2026, 10, 18, 12));
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const call = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]);
const headless = p => call("load", {}, JSON.stringify(p));
const refsOf = rows => rows.flatMap(r => r.refs).sort();
const bomOf = r => {
  const row = r.report.outputs.find(o => o.kind === "bom"), file = r.files.find(f => /BOM\.csv$/.test(f.name));
  return {row, csv: file && text(file.data)};
};

// An empty board listed before the populated one: every consumer takes the kernel's first board.
{
  const p = WaffleParts.example(), populated = p.documents.find(d => d.kind === "pcb");
  p.documents.splice(p.documents.indexOf(populated), 0, {...A.sheet("pcb", "Bare card"), id: "card"});
  assert.equal(A.boardSelection(p, {}).board.id, "card");
  assert.equal(J.selection(p, {}).board.id, "card");
  assert.equal(B.collect(p, {source: "pcb"}).board.id, "card", "the BOM collector asks the kernel");
  assert.equal(B.collect(p).board.id, "card", "a schematic BOM pairs with the same board");
  const page = B.report(p, {source: "pcb"}), job = J.run(p, {name: "BOM", outputs: [{kind: "bom", options: {source: "pcb"}}]}, {date});
  assert.equal(job.report.board_id, "card");
  assert.equal(bomOf(job).row.summary, page.lineCount + " lines, " + page.totalParts + " parts");
  headless(p);
  assert.deepEqual([call("bom", {source: "pcb"}).total_parts, page.totalParts], [0, 0], "MCP generate_bom agrees with the page");
  assert.equal(call("dfm_check", {}).document_id, "card");
  assert.equal(WaffleDFM.headless({}, {project: () => p}).document_id, "card");
  assert.equal(WaffleNetlist.extract(p, {source: "pcb"}).document, "card");
  assert.equal(WafflePanel.create(p, {}).panel.board, "card");
  assert.ok(WaffleKiCad.exportProject(p).files.some(f => f.name === "Bare card.kicad_pcb"), "KiCad project export writes the same board");
  // A named board stays strict and wins.
  assert.equal(B.collect(p, {source: "pcb", board: populated.id}).board.id, populated.id);
  assert.equal(call("bom", {source: "pcb", board: populated.name}).total_parts, B.report(p, {source: "pcb", board: populated.id}).totalParts);
  assert.throws(() => B.collect(p, {board: "removed"}), /^Error: The project has no board removed\.$/);
}

// Two boards with stored scopes. A job that names a board lists that board's parts in its BOM, BOM cost and release BOM
// check, as its pick and place does. A job that names none keeps the project's BOM; a release names the board it resolves.
{
  const p = WaffleParts.example();
  const sheet1 = p.documents.find(d => d.kind === "schematic"), board1 = p.documents.find(d => d.kind === "pcb");
  const r1s = sheet1.items.find(i => i.kind === "part" && i.ref === "R1"), r1b = board1.items.find(i => i.kind === "part" && i.ref === "R1");
  const sheet2 = {...A.sheet("schematic", "Card sheet"), id: "sheet2"};
  sheet2.items.push({...A.clone(r1s), id: "s2-R50", ref: "R50", link: "link-R50"});
  const card = {...A.sheet("pcb", "Card"), id: "card", sync: {scope: ["sheet2"]}};
  card.items.push({...A.clone(r1b), id: "c-R50", ref: "R50", link: "link-R50"});
  board1.sync = {scope: [sheet1.id]};
  p.documents.push(sheet2, card);
  const outputs = [{kind: "bom"}, {kind: "pnp", options: {style: "jlc"}}, {kind: "bomcost", options: {format: "csv"}}];
  const run = board => J.run(p, {name: "Job", ...(board ? {board} : {}), outputs}, {date});
  const bound = run("card"), {row, csv} = bomOf(bound);
  assert.equal(row.summary, "1 lines, 1 parts");
  assert.match(csv, /^Source,Schematic · 1 sheet$/m);
  assert.match(csv, /^1,10 kΩ,,R50,/m);
  assert.equal(bound.report.outputs.find(o => o.kind === "pnp").summary, "1 placements");
  assert.match(bound.report.outputs.find(o => o.kind === "bomcost").summary, /\/1 lines priced$/);
  const set = {name: "Job", board: "card", outputs: [{id: "b", kind: "bom", enabled: true, options: {}}]};
  assert.deepEqual([...J.releaseBOMs(p, set, undefined)].map(b => refsOf(b.rows)), [["R50"]], "the release BOM check takes the same path");
  const unbound = bomOf(run(null));
  assert.equal(unbound.row.summary, "7 lines, 8 parts", "with no board named the BOM is the project's, as on main");
  assert.match(unbound.csv, /^Source,Schematic · 2 sheets$/m);
  assert.match(unbound.csv, /"R1, R50"/);
  const whole = {...set, board: undefined};
  assert.deepEqual([...J.releaseBOMs(p, whole, undefined)].map(b => refsOf(b.rows).includes("R50")), [true]);
  // A release names the board it resolves (the kernel's first board here), so its BOM is that board's.
  const released = WaffleRelease.releaseSync(p, whole, {date, force: true}).record.packages[0].bom.flatMap(r => r[0].split(","));
  assert.ok(released.length && !released.includes("R50"));
  const releasedCard = WaffleRelease.releaseSync(p, set, {date, force: true}).record.packages[0].bom.flatMap(r => r[0].split(","));
  assert.deepEqual(releasedCard, ["R50"]);
  // The BOM dialog and generate_bom with a board still group the whole project, pairing with that board.
  assert.equal(B.report(p, {source: "schematic", board: "card"}).totalParts, 8);
}

// A BOM view pinned to a removed variant refuses with the message an output pinned to it gives, in the page and headless.
{
  const p = WaffleParts.example();
  const lite = V.create(p, {name: "Lite"}), pro = V.create(p, {name: "Pro"});
  V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted: false});
  B.saveView(p, {name: "Lite view", variant: lite.id});
  B.saveView(p, {name: "Base view", variant: ""});
  V.setActive(p, pro.id);
  assert.equal(B.report(p, {view: "Lite view"}).variant, "Lite");
  V.remove(p, lite.id);
  const message = "There is no assembly variant called " + lite.id + ". Variants: Pro.";
  assert.throws(() => J.run(p, {name: "O", outputs: [{kind: "bom", options: {variant: {id: lite.id}}}]}, {date}), {message});
  // The view is read where the BOM is built, so the refusal is that output's, as for a view that does not exist.
  const viewed = J.run(p, {name: "V", outputs: [{kind: "bom", options: {view: "Lite view"}}]}, {date}).report.outputs[0];
  assert.deepEqual([viewed.status, viewed.message], ["error", message]);
  assert.throws(() => B.report(p, {view: "Lite view"}), {message});
  headless(p);
  assert.throws(() => call("bom", {view: "Lite view"}), {message});
  // A variant named with the view still wins over its pin, and "" keeps the base design.
  assert.equal(B.report(p, {view: "Lite view", variant: pro.id}).variant, "Pro");
  assert.equal(call("bom", {view: "Lite view", variant: "Pro"}).variant, "Pro");
  assert.equal(B.report(p, {view: "Base view"}).variant ?? null, null);
}

// A panel with every cell skipped reports the strict path's message, never a TypeError, with incomplete sources too.
{
  const p = WaffleParts.example(), board = p.documents.find(d => d.kind === "pcb");
  const panel = WafflePanel.create(p, {board: board.id, rows: 1, cols: 1, cells: {"0,0": {skip: true}}});
  p.documents.push(panel);
  const incomplete = (q, ref) => WafflePanel.sourceBoards(q, ref, {allowIncomplete: true});
  const empty = {name: "Error", message: "The panel has no boards."};
  assert.throws(() => A.boardSelection(p, {panel: panel.id}, incomplete), empty);
  assert.throws(() => J.selection(p, {panel: panel.id}), empty);
  assert.throws(() => WaffleDFM.releaseGate(p, {panel: panel.id}), empty);
  // A board named on a panel that holds it still resolves.
  panel.panel.cells = {};
  assert.equal(A.boardSelection(p, {board: board.id, panel: panel.id}, incomplete).board, board);
}
console.log("board and variant defaults ok");
