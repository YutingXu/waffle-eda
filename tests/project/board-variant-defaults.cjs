"use strict";
// Board and variant defaults across outputs, release checks, BOM views, missing variants.js, and skipped panels.
require("../support/utc.cjs"); const assert = require("node:assert/strict"), zlib = require("node:zlib");
const {loadApp, withGlobals, boardOf, sheetOf} = require("../support/project-test.cjs"); if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
loadApp("@fab", "project-session", "hierarchy", "altium-rules", "rules", "connectivity", "drc", "messages", "erc", "spatial",
  "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "step-export", "kicad-export", "sch-objects",
  "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs", "netlist", "dfm", "ipc356",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "release", "netlist-text", "sch-appearance",
  "canvas", "path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "pdf-fonts", "print", "drawing-views",
  "drawing", "bom-optimiser", "proposal", "commit", "headless-keeper", "atrium-api", "translator-table",
  "translator-registry", "translator-worker-modules", "translator-provenance", "translator-exports", "translator-manufacturing", "translators");
require("../support/api-calls.cjs"); require("../../mcp/headless.js"); const A = Waffle, B = WaffleBOM, F = WaffleFabOutputs, J = WaffleOutputJobs, V = WaffleVariants;
const date = new Date(Date.UTC(2026, 10, 18, 12)), WHOLE_SHEETS = ["kicad", "pdf", "erc"];
const call = (op, args, body) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), body).split("\n", 1)[0]); const headless = p => call("load", {}, JSON.stringify(p));
const marks = (t, word, of = "\\d+|board|sheet|drawing|net") => [...new Set(t.match(new RegExp(word + "(?:" + of + ")", "g")) || [])];
const reportRows = (t, ...words) => t.match(/<tr>.*?<\/tr>/g).filter(row => words.some(w => row.includes(w)));
const outputOf = (kind, variant) => ({kind, id: kind, enabled: true, folder: kind, options: {...(kind === "pdf" && {compress: false}), ...(variant !== undefined && {variant})}});
function inflated(data) {
  if (typeof data === "string") return data; const bytes = Buffer.from(data), raw = bytes.toString("latin1");
  if (raw.startsWith("\x1f\x8b")) return zlib.gunzipSync(bytes).toString("latin1"); if (!raw.startsWith("%PDF")) return raw;
  const utf16 = hex => Buffer.from(hex, "hex").swap16().toString("utf16le");
  const all = raw + [...raw.matchAll(/stream\r?\n/g)].map(m => { try { return zlib.inflateSync(bytes.subarray(m.index + m[0].length)).toString("latin1"); } catch { return ""; } }).join("\n");
  const glyphs = new Map([...all.matchAll(/^<(\w{4})> <(\w+)>$/gm)].map(m => [m[1].toLowerCase(), utf16(m[2])]));
  return all + [...raw.matchAll(/<FEFF([0-9A-F]+)>/gi)].map(m => utf16(m[1])).join("\n")
    + [...all.matchAll(/<(\w+)> Tj/g)].map(m => m[1].match(/.{4}/g).map(g => glyphs.get(g)).join("")).join("\n");
}
const contents = files => files.map(f => f.name + "\n" + inflated(f.data)).join("\n");
const made = (p, kind, board, variant, translate) => {
  const r = J.run(p, {name: "Job", board, outputs: [outputOf(kind, variant)]}, {date, translate}); assert.ok(r.files.length, kind); return contents(r.files);
};

// Empty board listed before populated board: kernel's first board wins everywhere; named board stays strict
{
  const p = WaffleParts.example(), pop = boardOf(p), sheet = sheetOf(p); p.documents.splice(p.documents.indexOf(pop), 0, {...A.sheet("pcb", "Bare card"), id: "card"});
  const page = B.report(p, {source: "pcb"}), job = J.run(p, {name: "BOM", outputs: [{kind: "bom", options: {source: "pcb"}}]}, {date}); headless(p);
  assert.deepEqual([A.boardSelection(p, {}).board.id, J.selection(p, {}).board.id, B.collect(p, {source: "pcb"}).board.id, B.collect(p).board.id,
    job.report.board_id, call("dfm_check", {}).document_id, WaffleDFM.headless({}, {project: () => p}).document_id,
    WaffleNetlist.extract(p, {source: "pcb"}).document, WafflePanel.create(p, {}).panel.board, A.currentBoard(p, sheet).id], Array(10).fill("card"));
  assert.deepEqual([job.report.outputs.find(o => o.kind === "bom").summary, call("bom", {source: "pcb"}).total_parts, page.totalParts],
    [page.lineCount + " lines, " + page.totalParts + " parts", 0, 0]);
  assert.ok(WaffleKiCad.exportProject(p).files.some(f => f.name === "Bare card.kicad_pcb"));
  assert.deepEqual([B.collect(p, {source: "pcb", board: pop.id}).board.id, call("bom", {source: "pcb", board: pop.name}).total_parts, A.currentBoard(p, pop.id)],
    [pop.id, B.report(p, {source: "pcb", board: pop.id}).totalParts, pop]);
  assert.throws(() => B.collect(p, {board: "removed"}), /^Error: The project has no board removed\.$/);
  assert.deepEqual([A.currentBoard(null, sheet), A.currentBoard(undefined), A.currentBoard({documents: [sheet]}, sheet),
    B.collect(p, {pair: A.currentBoard(p, sheet).id}).mismatches.length, B.collect(p).mismatches.length], [null, null, null, 7, 7]);
}
function twoBoards(shared) {
  const p = WaffleParts.example(), sheet = sheetOf(p), main = boardOf(p), card = A.clone(main), cardSheet = A.clone(sheet);
  for (const [word, docs] of [["MAIN", [sheet, main]], ["CARD", [cardSheet, card]]]) {
    const refs = [...new Set(docs.flatMap(d => d.items).filter(i => i.kind === "part").map(i => i.ref))];
    for (const d of docs) for (const i of d.items) {
      if (word === "CARD") { i.id = d.kind + "-" + i.id; if (i.link) i.link = "card-" + i.link; } if (i.kind === "part") i.ref = word + (refs.indexOf(i.ref) + 1);
    }
  }
  main.name = "MAINboard"; Object.assign(card, {id: "card", name: "CARDboard"}); sheet.name = "MAINsheet"; Object.assign(cardSheet, {id: "card-sheet", name: "CARDsheet"});
  sheet.items.push({id: "main-net", kind: "netlabel", text: "MAINnet", x: 500, y: 500});
  if (shared) {
    sheet.items.push(...cardSheet.items.filter(i => i.kind === "part").map(i => ({...i, y: i.y + 300}))); p.documents.push(card);
  } else {
    cardSheet.items.push({id: "card-net", kind: "netlabel", text: "CARDnet", x: 500, y: 500});
    main.sync = {scope: [sheet.id]}; card.sync = {scope: [cardSheet.id]}; p.documents.push(cardSheet, card);
    const root = {...A.sheet("schematic", "ROOT"), id: "root"}, S = WaffleSchObjects;
    p.library.push({id: "out", name: "Driver", prefix: "BOTH", symbol: {width: 10, height: 10, shapes: [], pins: [{number: "1", name: "OUT", x: 0, y: 0, electrical: "output"}]}});
    for (const [n, doc] of [sheet, cardSheet].entries()) {
      const word = doc.name.slice(0, 4), y = n * 50.8;
      doc.items.push({id: "both" + n, kind: "part", def: "out", ref: "BOTH" + (n + 1), value: "", x: 508, y: 0, angle: 0}, {...S.make("port", [508, 0], {text: "BOTHnet"}), id: "port" + n});
      root.items.push({...S.make("sheetsymbol", [50.8, y], {w: 25.4, h: 20.32, name: word + "block", sheet: doc.id, entries: [
        {id: "both", name: "BOTHnet", side: "left", offset: 5.08, io: "output"}, {id: "bad", name: word + "entry", side: "left", offset: 10.16, io: "input"}]}), id: "symbol" + n});
    }
    root.items.push({...A.clone(sheet.items.find(i => i.kind === "part")), id: "lost", ref: "LOST1", x: 254, y: 254},
      {id: "join", kind: "wire", points: [[50.8, 5.08], [25.4, 5.08], [25.4, 55.88], [50.8, 55.88]]});
    p.documents.push(root);
  }
  for (const [b, name] of [[main, "MAINdrawing"], [card, "CARDdrawing"], [main, "ANYdrawing"]]) p.documents.push(WaffleDrawing.create(p, {board: b.id, name}));
  const [byView, any] = p.documents.slice(-2).map(d => d.drawing); delete byView.board; for (const v of byView.views) v.board = card.id;
  delete any.board; any.views = [{id: "notes", type: "notes", x: 20, y: 20}, {id: "bom", type: "bom", x: 20, y: 90}]; A.validate(p); return {p, main, card};
}
async function outputsCoverTheirTarget() {
  const translators = new Map(J.ORDER.flatMap(k => J.translatorNeeds({outputs: [outputOf(k)]}, {odbEnabled: true}).map(id => [k, id])));
  for (const id of [...translators.values(), "netlist-kicad"]) for (const root of WaffleTranslatorRegistry.get(id).modules.export) loadApp(...WaffleTranslatorWorkerModules[root]);
  for (const shared of [false, true]) {
    const {p, main, card} = twoBoards(shared), boards = [["MAIN", main, "CARD"], ["CARD", card, "MAIN"]]; const whole = new Map(J.ORDER.map(k => [k, made(p, k)]));
    const both = J.ORDER.filter(k => marks(whole.get(k), "MAIN").length && marks(whole.get(k), "CARD").length);
    assert.deepEqual(both.sort(), ["bom", "bomcost", "drawing", "erc", "kicad", "pdf"]);
    for (const [own, board, other] of boards) {
      for (const kind of J.ORDER) {
        const of = shared && WHOLE_SHEETS.includes(kind) ? "board|drawing" : undefined;
        for (const translate of translators.has(kind) ? [undefined, WaffleTranslators.exportSession()] : [undefined]) {
          const t = made(p, kind, board.id, undefined, translate); assert.ok(marks(t, own).length, kind + " " + own);
          if (both.includes(kind)) assert.deepEqual(marks(whole.get(kind), own).filter(m => !t.includes(m)), []); assert.deepEqual(marks(t, other, of), []);
          if (kind === "pdf" || kind === "drawing") assert.ok(t.includes("ANYdrawing"));
          if (kind === "erc" && !shared) {
            const found = reportRows(t, own + "entry", "BOTHnet");
            assert.deepEqual([found.length, found, reportRows(t, other + "entry")], [3, reportRows(whole.get(kind), own + "entry", "BOTHnet"), []]);
          }
        }
      }
      headless(p);
      for (const [op, args] of [["bom", {board: board.name, preview: 50}], ["bom", {board: board.name, source: "pcb", preview: 50}],
        ["bom_optimise", {board: board.name}], ["read_netlist", {document_id: board.id}]]) {
        const t = WaffleHeadless(JSON.stringify({op, args})); assert.ok(marks(t, own, "\\d").length); assert.deepEqual(marks(t, other, "\\d+"), []);
      }
      const nl = WaffleTranslators.export("netlist-kicad", p, {documentId: board.id, source: "schematic", date: date.toISOString()});
      assert.deepEqual([marks(contents(nl.files.map(f => ({name: f.name, data: f.text}))), other, "\\d+"), nl.report.kinds.find(k => k.kind === "Component").dropped], [[], 0]);
      const scripted = WaffleAPI.headless(A.clone(p), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.bom({board: board.id});
      assert.deepEqual(scripted.rows, B.report(p, {pair: board.id}).rows); assert.ok(marks(JSON.stringify(scripted.rows), other, "\\d+").length);
    }
    p.library.find(d => d.id === main.items.find(i => i.kind === "part").def).generic = {role: "placeholder", family: "part"};
    const checked = board => ["erc", "placeholders"].flatMap(id =>
      WaffleRelease.preflight(p, {name: "Job", board, outputs: [outputOf("bom")]}, {date}).checks.find(c => c.id === id).items.map(i => id + ": " + i.text));
    for (const found of [board => reportRows(made(p, "erc", board), ""), checked]) {
      const each = boards.map(([, b]) => new Set(found(b.id))); assert.deepEqual(found().filter(row => !each.some(rows => rows.has(row))), []);
      if (!shared) assert.deepEqual(each.map(rows => [...rows].some(r => r.includes("LOST1"))), [true, true]);
    }
    for (const [name, board, listed] of [["MAINdrawing", undefined, ["MAIN"]], ["CARDdrawing", undefined, ["CARD"]], ["ANYdrawing", undefined, ["MAIN", "CARD"]], ["ANYdrawing", card.id, ["CARD"]]]) {
      const t = contents(J.run(p, {name: "Job", board, outputs: [{kind: "drawing", options: {drawings: name}}]}, {date}).files);
      assert.deepEqual(["MAIN", "CARD"].filter(w => marks(t, w, "\\d+").length), listed);
    }
    for (const board of [undefined, main, card]) {
      const set = {name: "Job", board: board?.id, outputs: J.ORDER.filter(k => k !== "readme").map(k => outputOf(k))};
      const r = WaffleRelease.releaseSync(p, set, {date, force: true, odbEnabled: true});
      for (const {kind} of set.outputs) {
        const row = r.packages[0].report.outputs.find(o => o.kind === kind), files = J.run(p, {...set, outputs: [outputOf(kind)]}, {date}).files;
        assert.deepEqual(row.files.map(f => [f.name.split("/").pop(), f.sha256]), files.map(f => [f.name.split("/").pop(), J.sha256(f.data)]));
      }
      assert.equal(r.record.board, (board || main).id); const checks = JSON.stringify(WaffleRelease.preflight(p, set, {date}).checks.filter(c => !shared || !WHOLE_SHEETS.includes(c.id)));
      for (const [own, one] of boards) assert.equal(marks(checks, own, shared ? "\\d+" : undefined).length > 0, !board || board === one);
    }
  }

  // Active variant == explicit variant; removed active variant warns across Run and Release
  const {p, main} = twoBoards(false), lite = V.create(p, {name: "Lite"});
  V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "MAIN2").keys, {fitted: false, alternate: {value: "LITEVAL"}}); V.setActive(p, lite.id);
  const active = new Map(J.ORDER.map(k => [k, made(p, k, main.id)])); for (const kind of J.ORDER) assert.equal(active.get(kind), made(p, kind, main.id, lite.id));
  assert.deepEqual(J.ORDER.filter(k => active.get(k) === made(p, k, main.id, "")).sort(), ["drc", "erc", "gerber", "ipc356", "notes", "readme"]); p.variants = [];
  const lost = "The active assembly variant no longer exists. The base design was used.";
  const set = v => ({name: "Job", board: main.id, outputs: J.ORDER.filter(k => k !== "readme").map(k => outputOf(k, v))});
  const says = (rep, wanted) => { for (const row of rep.outputs) assert.equal(row.warnings.includes(lost), wanted, row.kind); };
  says(J.run(p, set(), {date}).report, true); says(J.run(p, set(""), {date}).report, false);
  const rel = WaffleRelease.releaseSync(p, set(), {date, force: true, odbEnabled: true}).packages[0];
  says(rel.report, true); assert.equal(rel.manifest.gates.find(g => g.id === "variants").status, "warn");
}

// BOM view pinned to removed variant; missing variants.js; panel with all cells skipped
{
  const p = WaffleParts.example(), lite = V.create(p, {name: "Lite"}), pro = V.create(p, {name: "Pro"}); V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted: false});
  B.saveView(p, {name: "Lite view", variant: lite.id}); B.saveView(p, {name: "Base view", variant: ""});
  V.setActive(p, pro.id); assert.equal(B.report(p, {view: "Lite view"}).variant, "Lite"); V.remove(p, lite.id);
  const message = "There is no assembly variant called " + lite.id + ". Variants: Pro.";
  assert.throws(() => J.run(p, {name: "O", outputs: [{kind: "bom", options: {variant: {id: lite.id}}}]}, {date}), {message});
  const viewed = J.run(p, {name: "V", outputs: [{kind: "bom", options: {view: "Lite view"}}]}, {date}).report.outputs[0];
  assert.deepEqual([viewed.status, viewed.message], ["error", message]);
  assert.throws(() => B.report(p, {view: "Lite view"}), {message}); headless(p); assert.throws(() => call("bom", {view: "Lite view"}), {message});
  assert.deepEqual([B.report(p, {view: "Lite view", variant: pro.id}).variant, call("bom", {view: "Lite view", variant: "Pro"}).variant, B.report(p, {view: "Base view"}).variant ?? null],
    ["Pro", "Pro", null]);
}
{
  const p = WaffleParts.example(), board = boardOf(p), lite = V.create(p, {name: "Lite"}); V.setParts(p, lite.id, V.rows(p).find(r => r.ref === "R1").keys, {fitted: false});
  const page = {bom: v => B.report(p, {variant: v}), fabrication: v => F.analyse(p, board.id, {variant: v}),
    pdf: v => WafflePrint.build(p, {variant: v, compress: false}), job: v => J.run(p, {name: "O", outputs: [{kind: "bom", options: {variant: v}}]}, {date})};
  const both = {...page, generate_bom: v => call("bom", {variant: v}), export_pdf: v => call("export_pdf", {variant: v})}, missing = "Load assembly variants before generating this output.";
  headless(p);
  try {
    withGlobals({WaffleVariants: undefined}, () => {
      WaffleKernelHost.provide("variants", null);
      for (const [name, out] of Object.entries(both)) {
        assert.throws(() => out("Lite"), {message: missing}, name); assert.throws(() => out("Nope"), {message: "There is no assembly variant called Nope. Variants: Lite."}, name);
        assert.doesNotThrow(() => out(""), name);
      }
      p.activeVariant = lite.id; for (const [name, out] of Object.entries(page)) if (name !== "job") assert.throws(() => out(undefined), {message: missing}, name);
    });
  } finally { WaffleKernelHost.provide("variants", V); }
  assert.equal(B.report(p).variant, "Lite");
}
{
  const p = WaffleParts.example(), board = boardOf(p), panel = WafflePanel.create(p, {board: board.id, rows: 1, cols: 1, cells: {"0,0": {skip: true}}}); p.documents.push(panel);
  const incomplete = (q, ref) => WafflePanel.sourceBoards(q, ref, {allowIncomplete: true}), empty = {name: "Error", message: "The panel has no boards."};
  for (const f of [() => A.boardSelection(p, {panel: panel.id}, incomplete), () => J.selection(p, {panel: panel.id}), () => WaffleDFM.releaseGate(p, {panel: panel.id})])
    assert.throws(f, empty);
  panel.panel.cells = {}; assert.equal(A.boardSelection(p, {board: board.id, panel: panel.id}, incomplete).board, board);
}
require("../support/async-suite.cjs")(async () => { await outputsCoverTheirTarget(); console.log("board and variant defaults ok"); });
