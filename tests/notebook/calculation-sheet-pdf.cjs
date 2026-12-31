"use strict";
const fs = require("node:fs"), path = require("node:path"), {assert, deq, ok, match, loadPrint, mockCanvasCtx} = require("../support/format2-test.cjs");
const {nativeCAD} = require("../support/native-cad.cjs"); loadPrint();
require("../support/async-suite.cjs")(async () => {
  const project = nativeCAD("calculation"), doc = project.documents[0], item = doc.items.find(i => i.calculation);
  const clause = {id: "minimum", source: "assert f_c > 10 kHz", bindings: (await WaffleCalculations.bindSource(project, {documentId: doc.id, source: "assert f_c > 10 kHz"})).bindings};
  item.calculation.assertions.push(clause); item.h = 25;
  const opts = {documents: [doc.id], date: new Date("2026-01-05T00:00:00Z"), revision: "frozen-A", attachments: false, paper: "A4"};
  const snapshot = JSON.stringify(project), jobs = WaffleCalculations.stats().jobs;
  const tokens = page => page.list.filter(op => op.k === "t").map(op => op.actualText?.text || op.u || op.s).join(" ");
  const page = WafflePrint.build(project, opts).pages[0], math = page.list.find(op => op.k === "math");
  ok(math?.layout.commands.some(o => o.kind === "rule") && math.layout.plain === item.text && !tokens(page).includes("Loading input"));
  match(tokens(page), /15\.92 kHz/); match(tokens(page), /Pass/);
  const bytes = await WafflePrint.preparePDF(project, opts), raw = Buffer.from(bytes).toString("latin1");
  match(raw, /\/Type0\b/); match(raw, /\/CIDFontType2\b/); deq([JSON.stringify(project), WaffleCalculations.stats().jobs, await WafflePrint.preparePDF(project, opts)], [snapshot, jobs, bytes]);
  if (process.env.WAFFLE_CALC_ASSETS) { fs.mkdirSync(process.env.WAFFLE_CALC_ASSETS, {recursive: true}); fs.writeFileSync(path.join(process.env.WAFFLE_CALC_ASSETS, "timing-calculation.pdf"), bytes); }
  doc.items.find(i => i.id === "r5").value = "20k"; const next = WafflePrint.build(project, {...opts, revision: "frozen-B"});
  match(tokens(next.pages[0]), /7\.958 kHz/); match(tokens(next.pages[0]), /Fail/); match(tokens(page), /15\.92 kHz/);
  const status = Waffle.sheet("schematic", "Checks at release"), W = WaffleSheetWidgets, table = W.make("table", [20, 25]), checklist = W.make("todo", [20, 50], {argument: "Check the clock"});
  const [label, value] = table.widget.state.columns.map(c => W.keyFor(c.id));
  Object.assign(table.widget.state.rows[0], {[label]: {kind: "literal", text: "Cutoff frequency"}, [value]: {kind: "calculation", documentId: doc.id, blockId: item.id}});
  status.items.push(table, checklist, {id: "proof-math", kind: "textframe", x: 20, y: 75, w: 50, h: 14, math: true, text: "\\frac{a}{b}"});
  project.documents.push(status); const saved = Waffle.clone(project); saved.documents[0].items.find(i => i.id === "r5").value = "10k"; saved.documents[1].items[1].widget.state.rows[0].done = true;
  const onlyStatus = {...opts, documents: [status.id], compress: false}, currentPage = WafflePrint.build(project, onlyStatus).pages[0];
  match(tokens(currentPage), /7\.958 kHz/); match(tokens(currentPage), /☐ Check the clock/); ok(currentPage.list.some(op => op.k === "math"));
  let acquired = 0, released = 0, outputRows = [];
  const folder = WaffleFormat2Model.fromEditor(saved, {manifestPath: "Notebook.waffle"});
  const archive = WaffleZip.create(folder.files.map(r => ({name: r.path, data: WaffleFormat2.serialize(r.file)})), {date: opts.date});
  const exportBytes = await WafflePrint.preparePDF(project, {...onlyStatus, includeProject: true}, {
    acquireSavedExportSnapshot: async () => (acquired++, {project: saved, snapshotId: "revision-A",
      projectArchive: async () => ({name: "Notebook.zip", snapshotId: "revision-A", bytes: archive}), release: () => released++}),
    widgetView(source, pageDoc, widget, context) { assert.strictEqual(source, saved); deq([pageDoc.id, context.revision], [status.id, "revision-A"]);
      const view = W.view(source, pageDoc, widget, context); outputRows.push(...view.rows); return view; },
  });
  deq([acquired, released, outputRows[1].cells[1].text, outputRows[2].checked, WaffleCalculations.stats().jobs], [1, 1, "15.92 kHz", true, jobs]);
  match(Buffer.from(exportBytes).toString("latin1"), /\/Count 1\b/);
  const drawCalc = (ev, o = {}) => { const m = mockCanvasCtx(); WaffleCalculationDisplay.draw(m.ctx, item, ev, {frozen: true, ...o}); return m.texts; };
  const errT = drawCalc({result: {ok: false, message: "Division by zero"}, assertions: []});
  const warnT = drawCalc({result: {ok: true, display: "15.92 kHz"}, assertions: [{id: "minimum", status: "may-violate"}]});
  ok(errT.some(t => t.text === "Error" && t.fill === "#c4281c") && !errT.some(t => t.fill === "#156b2a") && !drawCalc(null).some(t => t.fill === "#156b2a")
    && warnT.some(t => t.text === "Warning" && t.fill === "#9a5b00") && warnT.some(t => t.text.includes("May violate")) && !warnT.some(t => t.text === "Pass")
    && drawCalc({result: {ok: true, display: "15.92 kHz"}, assertions: []}, {paper: "#1a1c20"}).some(t => t.text === "Calculation" && t.fill === "#e8ecf1")
    && drawCalc({result: {ok: true, display: "15.92 kHz"}, assertions: []}, {paper: "#1a1c20", print: true}).some(t => t.text === "Calculation" && t.fill === "#1d2530"));
  console.log("Public Print and prepared PDF preserve the frozen formula, selectable glyphs, current value, uncertainty and changing assertion state.");
});
