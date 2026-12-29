"use strict";
// The board and variant an output uses when none is named, and a board-bound output's BOM. The kernel owns the
// omitted board (Waffle.boardSelection: the first board, or the panel's first source); the BOM collector, output
// jobs, the release BOM check, DFM, the netlist, panelizing, KiCad export and MCP all ask it, and a tool asks
// Waffle.currentBoard (the board the user is on, else the kernel's). An output that names its board is about that
// board alone (Waffle.coverage), whatever its kind; with no board named, Run and Release give the project's. A BOM
// view pinned to a removed variant refuses, as an output pin does.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), zlib = require("node:zlib");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "project-session", "hierarchy", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "parts", "spatial", "pcb-appearance",
  "pcb-pours", "stackup", "board-shape", "rigid-flex", "zip", "variants", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "bom",
  "step-export", "kicad-export", "sch-objects", "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs", "netlist", "dfm", "ipc356",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "release", "netlist-text", "sch-appearance", "canvas",
  "path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "pdf-fonts", "print", "drawing-views", "drawing", "bom-optimiser", "proposal", "commit", "headless-keeper", "atrium-api",
  "translator-table", "translator-registry", "translator-worker-modules", "translator-provenance", "translator-exports", "translator-manufacturing", "translators"]) require(appFile(m + ".js"));
require("../support/api-calls.cjs");
require("../../mcp/headless.js");
const A = Waffle, B = WaffleBOM, F = WaffleFabOutputs, J = WaffleOutputJobs, V = WaffleVariants;
const date = new Date(Date.UTC(2026, 10, 18, 12));
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const call = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]);
const headless = p => call("load", {}, JSON.stringify(p));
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
  assert.deepEqual([B.collect(p, {pair: A.currentBoard(p, sheet).id}).mismatches.length, B.collect(p).mismatches.length], [7, 7]);
}

// What an output is about is settled once, for every kind, by the job's board and variant. Every part, document and net of
// the main board carries MAIN in its name, and of the card CARD, so each file says itself what it covers.
const marks = (t, word, of = "\\d+|board|sheet|drawing|net") => [...new Set(t.match(new RegExp(word + "(?:" + of + ")", "g")) || [])];
// shared: both boards implement one sheet. Else each has its own below ROOT, which gives each board one bad sheet entry
// and joins a pair of outputs, BOTH1 and BOTH2, of the two sheets. ROOT belongs to no board and holds a part, LOST1, of its own.
function twoBoards(shared) {
  const p = WaffleParts.example(), sheet = p.documents.find(d => d.kind === "schematic"), main = p.documents.find(d => d.kind === "pcb");
  const card = A.clone(main), cardSheet = A.clone(sheet);
  for (const [word, docs] of [["MAIN", [sheet, main]], ["CARD", [cardSheet, card]]]) {
    const refs = [...new Set(docs.flatMap(d => d.items).filter(i => i.kind === "part").map(i => i.ref))];
    for (const d of docs) for (const i of d.items) {
      if (word === "CARD") { i.id = d.kind + "-" + i.id; if (i.link) i.link = "card-" + i.link; }
      if (i.kind === "part") i.ref = word + (refs.indexOf(i.ref) + 1);
    }
  }
  Object.assign(main, {name: "MAINboard"}); Object.assign(card, {id: "card", name: "CARDboard"});
  Object.assign(sheet, {name: "MAINsheet"}); Object.assign(cardSheet, {id: "card-sheet", name: "CARDsheet"});
  sheet.items.push({id: "main-net", kind: "netlabel", text: "MAINnet", x: 500, y: 500});
  if (shared) {
    sheet.items.push(...cardSheet.items.filter(i => i.kind === "part").map(i => ({...i, y: i.y + 300})));
    p.documents.push(card);
  } else {
    cardSheet.items.push({id: "card-net", kind: "netlabel", text: "CARDnet", x: 500, y: 500});
    main.sync = {scope: [sheet.id]}; card.sync = {scope: [cardSheet.id]};
    p.documents.push(cardSheet, card);
    const root = {...A.sheet("schematic", "ROOT"), id: "root"}, S = WaffleSchObjects;
    p.library.push({id: "out", name: "Driver", prefix: "BOTH", symbol: {width: 10, height: 10, shapes: [], pins: [{number: "1", name: "OUT", x: 0, y: 0, electrical: "output"}]}});
    for (const [n, doc] of [sheet, cardSheet].entries()) {
      const word = doc.name.slice(0, 4), y = n * 50.8;
      doc.items.push({id: "both" + n, kind: "part", def: "out", ref: "BOTH" + (n + 1), value: "", x: 508, y: 0, angle: 0}, {...S.make("port", [508, 0], {text: "BOTHnet"}), id: "port" + n});
      root.items.push({...S.make("sheetsymbol", [50.8, y], {w: 25.4, h: 20.32, name: word + "block", sheet: doc.id, entries: [
        {id: "both", name: "BOTHnet", side: "left", offset: 5.08, io: "output"}, {id: "bad", name: word + "entry", side: "left", offset: 10.16, io: "input"}]}), id: "symbol" + n});
    }
    root.items.push({...A.clone(sheet.items.find(i => i.kind === "part")), id: "lost", ref: "LOST1", x: 254, y: 254});
    root.items.push({id: "join", kind: "wire", points: [[50.8, 5.08], [25.4, 5.08], [25.4, 55.88], [50.8, 55.88]]});
    p.documents.push(root);
  }
  // A drawing is of a board, its views are, or neither.
  for (const [board, name] of [[main, "MAINdrawing"], [card, "CARDdrawing"], [main, "ANYdrawing"]]) p.documents.push(WaffleDrawing.create(p, {board: board.id, name}));
  const [byView, any] = p.documents.slice(-2).map(d => d.drawing);
  delete byView.board; for (const v of byView.views) v.board = card.id;
  delete any.board; any.views = [{id: "notes", type: "notes", x: 20, y: 20}, {id: "bom", type: "bom", x: 20, y: 90}];
  A.validate(p);
  return {p, main, card};
}
const inflated = data => {
  if (typeof data === "string") return data;
  const bytes = Buffer.from(data), raw = bytes.toString("latin1");
  if (raw.startsWith("\x1f\x8b")) return zlib.gunzipSync(bytes).toString("latin1");
  if (!raw.startsWith("%PDF")) return raw;
  // A PDF's attachments are compressed, its page names are UTF-16 and its text is glyphs of one font.
  const utf16 = hex => Buffer.from(hex, "hex").swap16().toString("utf16le");
  const all = raw + [...raw.matchAll(/stream\r?\n/g)].map(m => { try { return zlib.inflateSync(bytes.subarray(m.index + m[0].length)).toString("latin1"); } catch { return ""; } }).join("\n");
  const glyphs = new Map([...all.matchAll(/^<(\w{4})> <(\w+)>$/gm)].map(m => [m[1].toLowerCase(), utf16(m[2])]));
  return all + [...raw.matchAll(/<FEFF([0-9A-F]+)>/gi)].map(m => utf16(m[1])).join("\n") + [...all.matchAll(/<(\w+)> Tj/g)].map(m => m[1].match(/.{4}/g).map(g => glyphs.get(g)).join("")).join("\n");
};
const outputOf = (kind, variant) => ({kind, id: kind, enabled: true, folder: kind, options: {...(kind === "pdf" && {compress: false}), ...(variant !== undefined && {variant})}});
const contents = files => files.map(f => f.name + "\n" + inflated(f.data)).join("\n");
const made = (p, kind, board, variant, translate) => {
  const r = J.run(p, {name: "Job", board, outputs: [outputOf(kind, variant)]}, {date, translate});
  assert.ok(r.files.length, kind + " makes a file");
  return contents(r.files);
};
// The kinds that show documents whole: on a shared sheet they show the other board's parts too.
const WHOLE_SHEETS = ["kicad", "pdf", "erc"];
const reportRows = (t, ...words) => t.match(/<tr>.*?<\/tr>/g).filter(row => words.some(word => row.includes(word)));
async function outputsCoverTheirTarget() {
  const translators = new Map(J.ORDER.flatMap(kind => J.translatorNeeds({outputs: [outputOf(kind)]}, {odbEnabled: true}).map(id => [kind, id])));
  for (const id of [...translators.values(), "netlist-kicad"]) for (const root of WaffleTranslatorRegistry.get(id).modules.export)
    for (const name of WaffleTranslatorWorkerModules[root]) require(appFile(name));
  for (const shared of [false, true]) {
    const {p, main, card} = twoBoards(shared), boards = [["MAIN", main, "CARD"], ["CARD", card, "MAIN"]];
    const whole = new Map(J.ORDER.map(kind => [kind, made(p, kind)]));
    const both = J.ORDER.filter(kind => marks(whole.get(kind), "MAIN").length && marks(whole.get(kind), "CARD").length);
    assert.deepEqual(both.sort(), ["bom", "bomcost", "drawing", "erc", "kicad", "pdf"], "with no board named these cover the project, the others its first board");
    for (const [own, board, other] of boards) {
      for (const kind of J.ORDER) {
        const of = shared && WHOLE_SHEETS.includes(kind) ? "board|drawing" : undefined;
        for (const translate of translators.has(kind) ? [undefined, WaffleTranslators.exportSession()] : [undefined]) {
          const t = made(p, kind, board.id, undefined, translate), what = (translate ? "translated " : "") + kind + " of the " + own + " board";
          assert.ok(marks(t, own).length, what + " shows it");
          if (both.includes(kind)) assert.deepEqual(marks(whole.get(kind), own).filter(m => !t.includes(m)), [], what + " loses nothing of it");
          assert.deepEqual(marks(t, other, of), [], what + " shows nothing of the other");
          if (kind === "pdf" || kind === "drawing") assert.ok(t.includes("ANYdrawing"), what + " keeps a drawing that shows no board");
          // A finding on a sheet of no board belongs to the boards whose sheets it is about.
          if (kind === "erc" && !shared) {
            const found = reportRows(t, own + "entry", "BOTHnet");
            assert.equal(found.length, 3, "the joined pins, the joined entries and the bad entry");
            assert.deepEqual([found, reportRows(t, other + "entry")], [reportRows(whole.get(kind), own + "entry", "BOTHnet"), []], what + " has each finding about it");
          }
        }
      }
      headless(p);
      for (const [op, args] of [["bom", {board: board.name, preview: 50}], ["bom", {board: board.name, source: "pcb", preview: 50}], ["bom_optimise", {board: board.name}], ["read_netlist", {document_id: board.id}]]) {
        const t = WaffleHeadless(JSON.stringify({op, args}));
        assert.ok(marks(t, own, "\\d").length, op);
        assert.deepEqual(marks(t, other, "\\d+"), [], op + " of the " + own + " board lists its parts alone");
      }
      const netlist = WaffleTranslators.export("netlist-kicad", p, {documentId: board.id, source: "schematic", date: date.toISOString()});
      assert.deepEqual([marks(contents(netlist.files.map(f => ({name: f.name, data: f.text}))), other, "\\d+"), netlist.report.kinds.find(k => k.kind === "Component").dropped], [[], 0], "the netlist of the " + own + " board leaves out none of its parts");
      // For a script, board names the board the project's BOM is compared with.
      const scripted = WaffleAPI.headless(A.clone(p), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.bom({board: board.id});
      assert.deepEqual(scripted.rows, B.report(p, {pair: board.id}).rows);
      assert.ok(marks(JSON.stringify(scripted.rows), other, "\\d+").length, "a script's BOM is the project's");
    }
    // Whatever a check finds in the project, it finds for a board too: a finding on a sheet of no board alone for each.
    p.library.find(d => d.id === main.items.find(i => i.kind === "part").def).generic = {role: "placeholder", family: "part"};
    const checked = board => ["erc", "placeholders"].flatMap(id => WaffleRelease.preflight(p, {name: "Job", board, outputs: [outputOf("bom")]}, {date}).checks.find(c => c.id === id).items.map(i => id + ": " + i.text));
    for (const [what, found] of [["ERC report", board => reportRows(made(p, "erc", board), "")], ["release checks", checked]]) {
      const each = boards.map(([, board]) => new Set(found(board.id)));
      assert.deepEqual(found().filter(row => !each.some(rows => rows.has(row))), [], what + " of the boards lose nothing");
      if (!shared) assert.deepEqual(each.map(rows => [...rows].some(row => row.includes("LOST1"))), [true, true], what);
    }
    // A drawing lists the parts of its own board, else of the board the job names, else the project's.
    for (const [name, board, listed] of [["MAINdrawing", undefined, ["MAIN"]], ["CARDdrawing", undefined, ["CARD"]], ["ANYdrawing", undefined, ["MAIN", "CARD"]], ["ANYdrawing", card.id, ["CARD"]]]) {
      const t = contents(J.run(p, {name: "Job", board, outputs: [{kind: "drawing", options: {drawings: name}}]}, {date}).files);
      assert.deepEqual(["MAIN", "CARD"].filter(word => marks(t, word, "\\d+").length), listed, "the parts in " + name);
    }
    // A release makes the files Run makes, and its checks read what it covers.
    for (const board of [undefined, main, card]) {
      const set = {name: "Job", board: board?.id, outputs: J.ORDER.filter(kind => kind !== "readme").map(kind => outputOf(kind))};
      const r = WaffleRelease.releaseSync(p, set, {date, force: true, odbEnabled: true});
      for (const {kind} of set.outputs) {
        const digests = files => files.map(f => [f.name.split("/").pop(), J.sha256(f.data)]);
        const row = r.packages[0].report.outputs.find(o => o.kind === kind);
        assert.deepEqual(row.files.map(f => [f.name.split("/").pop(), f.sha256]), digests(J.run(p, {...set, outputs: [outputOf(kind)]}, {date}).files), "released " + kind + " of " + (board?.name || "the project"));
      }
      assert.equal(r.record.board, (board || main).id, "a release records the board it resolved");
      const checks = JSON.stringify(WaffleRelease.preflight(p, set, {date}).checks.filter(c => !shared || !WHOLE_SHEETS.includes(c.id)));
      for (const [own, one] of boards) assert.equal(marks(checks, own, shared ? "\\d+" : undefined).length > 0, !board || board === one, "release checks of " + (board?.name || "the project") + " and " + own);
    }
  }
  // Following the active variant and naming it are one thing, for every kind.
  const {p, main} = twoBoards(false), lite = V.create(p, {name: "Lite"});
  V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "MAIN2").keys, {fitted: false, alternate: {value: "LITEVAL"}});
  V.setActive(p, lite.id);
  const active = new Map(J.ORDER.map(kind => [kind, made(p, kind, main.id)]));
  for (const kind of J.ORDER) assert.equal(active.get(kind), made(p, kind, main.id, lite.id), kind + " follows the active variant");
  assert.deepEqual(J.ORDER.filter(kind => active.get(kind) === made(p, kind, main.id, "")).sort(), ["drc", "erc", "gerber", "ipc356", "notes", "readme"], "the variant changes every other kind");
  // An active variant that is gone leaves the base design, and every output that follows it says so.
  p.variants = [];
  const lost = "The active assembly variant no longer exists. The base design was used.", set = variant => ({name: "Job", board: main.id, outputs: J.ORDER.filter(kind => kind !== "readme").map(kind => outputOf(kind, variant))});
  const says = (r, wanted, what) => { for (const row of r.outputs) assert.equal(row.warnings.includes(lost), wanted, what + " " + row.kind); };
  says(J.run(p, set(), {date}).report, true, "Run");
  says(J.run(p, set(""), {date}).report, false, "Run of the base design");
  const released = WaffleRelease.releaseSync(p, set(), {date, force: true, odbEnabled: true}).packages[0];
  says(released.report, true, "Release");
  assert.equal(released.manifest.gates.find(g => g.id === "variants").status, "warn");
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
    WaffleKernelHost.provide("variants", null);
    for (const [name, output] of Object.entries(both)) {
      assert.throws(() => output("Lite"), {message: missing}, name);
      assert.throws(() => output("Nope"), {message: "There is no assembly variant called Nope. Variants: Lite."}, name);
      assert.doesNotThrow(() => output(""), name);
    }
    p.activeVariant = lite.id;
    for (const [name, output] of Object.entries(page)) if (name !== "job") assert.throws(() => output(undefined), {message: missing}, name);
  } finally { globalThis.WaffleVariants = V; WaffleKernelHost.provide("variants", V); }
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
require("../support/async-suite.cjs")(async () => {
  await outputsCoverTheirTarget();
  console.log("board and variant defaults ok");
});
