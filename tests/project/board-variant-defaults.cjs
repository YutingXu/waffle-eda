"use strict";
// The board and variant an output uses when none is named, and a board-bound output's BOM. The kernel owns the
// omitted board (Waffle.boardSelection: the first board, or the panel's first source); the BOM collector, output
// jobs, the release BOM check, DFM, the netlist, panelizing, KiCad export and MCP all ask it, and a tool asks
// Waffle.currentBoard (the board the user is on, else the kernel's). A job that names its board lists that board's
// parts in its BOM, PDF attachment and release, and its PDF and KiCad outputs cover that board's sheets, as its pick
// and place does; with no board named, Run and Release give the project's. generate_bom follows the same rule. A BOM
// view pinned to a removed variant refuses, as an output pin does.
require("../support/utc.cjs");
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "project-session", "hierarchy", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance",
  "pcb-pours", "stackup", "board-shape", "rigid-flex", "zip", "variants", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom",
  "step-export", "kicad-export", "sch-objects", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs", "netlist", "dfm", "ipc356",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "release-worker-modules", "release", "netlist-text", "sch-appearance", "canvas",
  "path-record", "pdf", "print"]) require(appFile(m + ".js"));
require("../../mcp/headless.js");
const A = Waffle, B = WaffleBOM, F = WaffleFabOutputs, J = WaffleOutputJobs, V = WaffleVariants;
const date = new Date(Date.UTC(2026, 10, 18, 12));
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const call = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]);
const headless = p => call("load", {}, JSON.stringify(p));
const refsOf = rows => rows.flatMap(r => r.refs).sort();
const releasedRefs = (p, set) => WaffleRelease.releaseSync(p, set, {date, force: true}).record.packages[0].bom.flatMap(r => r[0].split(","));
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
  // A tool works against the board the user is on, else the kernel's. The BOM dialog opened from a schematic
  // (Waffle.currentBoard(project, ctx.doc)) pairs with the board generate_bom pairs with, so both see the same mismatches.
  const sheet = p.documents.find(d => d.kind === "schematic");
  assert.equal(A.currentBoard(p, sheet).id, "card");
  assert.equal(A.currentBoard(p, populated.id), populated);
  // The tools it replaced tolerated no open project and a project with no board.
  assert.deepEqual([A.currentBoard(null, sheet), A.currentBoard(undefined), A.currentBoard({documents: [sheet]}, sheet)], [null, null, null]);
  assert.deepEqual([B.collect(p, {board: A.currentBoard(p, sheet).id}).mismatches.length, B.collect(p).mismatches.length], [7, 7]);
}

// Two boards with stored scopes. A job that names a board lists that board's parts in its BOM, BOM cost, PDF attachment,
// release BOM check and release, and its PDF and KiCad outputs cover that board's sheets, as its pick and place does.
// A job that names none keeps the project's, in Run and in Release.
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
  // A release of a job that names no board lists the project, as Run does, and still records the board it resolved.
  const release = WaffleRelease.releaseSync(p, {...whole}, {date, force: true});
  assert.equal(release.record.board, board1.id);
  assert.ok(release.record.packages[0].bom.flatMap(r => r[0].split(",")).includes("R50"));
  assert.deepEqual(releasedRefs(p, set), ["R50"]);
  // The PDF attaches the BOM of the job's board only when the job names it, and then prints only that board and its sheets.
  const raw = r => text(r.files.find(f => /\.pdf$/.test(f.name)).data);
  const pdf = board => raw(J.run(p, {name: "P", ...(board ? {board} : {}), outputs: [{kind: "pdf", options: {compress: false}}]}, {date}));
  const pdfCard = pdf("card"), pdfWhole = pdf(null);
  const attached = forBoard => B.csv(B.report(p, {titleBlock: false, board: "card", forBoard})).replace(/^\uFEFF/, "");
  assert.ok(pdfCard.includes(attached(true)) && !pdfCard.includes(attached(false)));
  assert.ok(pdfWhole.includes(B.csv(B.report(p, {titleBlock: false, board: board1.id})).replace(/^\uFEFF/, "")));
  const pages = t => t.match(/\/Type \/Page\b/g).length;
  assert.ok(pages(pdfCard) < pages(pdfWhole));
  // KiCad output: the named board and its sheets; with no board named, every sheet.
  const kicad = board => J.run(p, {name: "K", ...(board ? {board} : {}), outputs: [{kind: "kicad"}]}, {date}).files.map(f => f.name.split("/").pop()).sort();
  assert.deepEqual(kicad("card"), ["Card sheet.kicad_sch", "Card.kicad_pcb"]);
  assert.deepEqual(kicad(null).filter(n => n.endsWith(".kicad_sch")).length, 2);
  // generate_bom lists what the job lists: the named board's parts, or the project's with no board named.
  headless(p);
  const generated = args => { const r = call("bom", {title_block: false, columns: ["designator"], preview: 50, ...args}); return [r.total_parts, r.preview.flat()]; };
  assert.deepEqual(generated({board: "Card"}), [1, ["R50"]]);
  assert.deepEqual(generated({board: "Card", source: "pcb"}), [1, ["R50"]]);
  assert.equal(generated({})[0], 8);
  // The BOM dialog groups the whole project, pairing with the board the user is on.
  assert.equal(B.report(p, {source: "schematic", board: "card"}).totalParts, 8);
}

// Two boards with no stored scope share the sheets: a job for one board lists the parts that board holds, as its pick
// and place does, and leaves out the parts the other board holds. With no board named the BOM is the project's.
{
  const p = WaffleParts.example();
  const sheet1 = p.documents.find(d => d.kind === "schematic"), board1 = p.documents.find(d => d.kind === "pcb");
  const r1s = sheet1.items.find(i => i.kind === "part" && i.ref === "R1"), r1b = board1.items.find(i => i.kind === "part" && i.ref === "R1");
  sheet1.items.push({...A.clone(r1s), id: "s1-R50", ref: "R50", link: "link-R50"});
  const card = {...A.sheet("pcb", "Card"), id: "card"};
  card.items.push({...A.clone(r1b), id: "c-R50", ref: "R50", link: "link-R50"});
  p.documents.push(card);
  const outputs = [{id: "b", kind: "bom", enabled: true}, {id: "p", kind: "pnp", enabled: true, options: {style: "jlc"}}];
  const run = board => J.run(p, {name: "Job", ...(board ? {board} : {}), outputs}, {date}).report.outputs.map(o => o.summary);
  assert.deepEqual(run("card"), ["1 lines, 1 parts", "1 placements"]);
  assert.deepEqual(run(board1.id), ["7 lines, 7 parts", "7 placements"]);
  assert.equal(run(null)[0], "7 lines, 8 parts");
  headless(p);
  assert.deepEqual([call("bom", {board: "Card"}), call("bom", {board: board1.name}), call("bom", {})].map(r => r.total_parts), [1, 7, 8]);
  assert.deepEqual(releasedRefs(p, {name: "Job", board: "card", outputs}), ["R50"]);
  assert.ok(releasedRefs(p, {name: "Job", outputs}).includes("R50"));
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

// Without variants.js an output of a variant refuses, whichever way the variant was chosen; the base design needs no
// module. A name the project has no variant for refuses as it does with the module loaded.
{
  const p = WaffleParts.example(), board = p.documents.find(d => d.kind === "pcb");
  const lite = V.create(p, {name: "Lite"});
  V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted: false});
  const job = variant => J.run(p, {name: "O", outputs: [{kind: "bom", options: {variant}}]}, {date});
  const page = {
    bom: variant => B.report(p, {variant}), fabrication: variant => F.analyse(p, board.id, {variant}),
    pdf: variant => WafflePrint.build(p, {variant, compress: false}), job
  };
  const both = {...page, generate_bom: variant => call("bom", {variant}), export_pdf: variant => call("export_pdf", {variant})};
  headless(p);
  const missing = "Load assembly variants before generating this output.";
  try {
    delete globalThis.WaffleVariants;
    for (const [name, output] of Object.entries(both)) {
      assert.throws(() => output("Lite"), {message: missing}, name);
      assert.throws(() => output("Nope"), {message: "There is no assembly variant called Nope. Variants: Lite."}, name);
      assert.doesNotThrow(() => output(""), name);
    }
    p.activeVariant = lite.id;
    for (const [name, output] of Object.entries(page)) if (name !== "job") assert.throws(() => output(undefined), {message: missing}, name);
  } finally { globalThis.WaffleVariants = V; }
  assert.equal(B.report(p).variant, "Lite");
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
