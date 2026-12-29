"use strict";
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {ok, eq, deq, match, json, load, revFields} = require("../support/history-test.cjs"); load("model", "revision-review", "revision-present"); require("../../mcp/board-runner.js");
const project = Waffle.project("Receiver"), [sheet, board] = project.documents;
sheet.sourceName = "Receiver.SchDoc"; sheet.sourceSha256 = "a".repeat(64); board.sourceName = "Receiver.PcbDoc"; board.sourceSha256 = "b".repeat(64);
board.items.push({id: "feed", kind: "track", net: "RF", layer: "Top", width: .2, points: [[0, 0], [4, 3]]});
const current = Waffle.clone(project), [sch, pcb] = current.documents, cachedText = "SOURCE_ONLY_TEMPLATE_DRAWING";
const page = {width: 292, height: 193, grid: 1.27, frame: [{kind: "text", text: cachedText, x: 1, y: 1}]};
sch.schRestored = {sheet: page, items: {}, definitions: {r: {fingerprint: "c".repeat(64), shapes: [], pins: []}}};
for (let i = 0; i < 2000; i++) sch.schRestored.items[i + ":item"] = {paint: {ink: "#123456"}};
const vertices = 40000, contours = Buffer.alloc(vertices * 16 + 4); contours.writeUInt32LE(vertices);
for (let i = 0; i < vertices; i++) { contours.writeDoubleLE(i, 4 + i * 16); contours.writeDoubleLE(i % 2, 12 + i * 16); }
const data = contours.toString("base64"), sentinel = data.slice(-100); pcb.pcbDrawing = {pours: [{layer: "Top", net: "RF", bounds: [0, 0, 1, 1], count: 1, data}], annotations: {}};
pcb.sourcePourSignature = "0".repeat(16); pcb.items[0].width = .4; pcb.items[0].sourceRecord = "tracks6/data#7"; pcb.sourceName = "Receiver B.PcbDoc"; pcb.sourceSha256 = "d".repeat(64);
const R = WaffleRevisionReview, report = R.compare(project, current), key = (...p) => json(p), fields = (res, k) => revFields(res, res.rows.find(r => r.key === k));
const appKey = key("document", sch.id), boardKey = key("document", pcb.id), feedKey = key("item", "feed");
const restored = {label: "Restored sheet appearance", before: "Absent", after: "2000 objects · 1 symbol definition"};
deq([fields(report, appKey), fields(R.compare(current, project), appKey)], [[restored], [{...restored, before: restored.after, after: "Absent"}]]);
deq(fields(report, boardKey).map(v => v.after).sort(), ["1 pour region · 0 annotated components", pcb.sourceName, pcb.sourceSha256].sort());
deq(fields(report, feedKey).map(v => v.after).sort(), ["0.4 mm", "tracks6/data#7"].sort());
ok(json(report.rows).length < 8000 && R.findRows(report, "", "", sentinel).length === 0 && R.findRows(report, "", "", cachedText).length === 0);
match(WaffleRevisionPresent.row(report, report.rows.find(r => r.key === appKey)).detail, /2000 objects/);
match(WaffleRevisionPresent.row(report, report.rows.find(r => r.locate === "feed")).detail, /tracks6\/data#7/);
const refreshed = Waffle.clone(current); contours.writeDoubleLE(123, 4); refreshed.documents[1].pcbDrawing.pours[0].data = contours.toString("base64");
refreshed.documents[1].sourcePourSignature = "1".repeat(16); refreshed.documents[0].schRestored.items["0:item"].paint.ink = "#234567"; deq(R.compare(current, refreshed).rows, []);
const modern = Waffle.clone(project); modern.documents[0].schDrawing = page;
const modernEdit = Waffle.clone(modern); modernEdit.documents[0].schDrawing.width++; modernEdit.documents[0].schDrawing.frame[0].text += " edited";
deq(fields(R.compare(modern, modernEdit), appKey), [{label: "Sheet appearance · Width", before: "292 mm", after: "293 mm"}]);
WaffleBoardReport(json({tool: "load_git_comparison"}), json(project), json(current));
for (const k of [appKey, boardKey, feedKey])
  deq(JSON.parse(WaffleBoardReport(json({tool: "compare_git_head", options: {section: "fields", key: k, offset: 0, limit: 20}}))).items, fields(report, k));
WaffleBoardReport(json({tool: "clear_git_comparison"}));
if (process.versions.node) {
  const {spawnSync} = require("node:child_process"), dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-native-textconv-"));
  const run = file => spawnSync("python3", [path.join(__dirname, "../../scripts/git-waffle-diff.py"), file], {encoding: "utf8"});
  try {
    const native = path.join(__dirname, "../fixtures/cad-native/sample-sensor/Sensor board.wpcb"); eq(run(native).stdout, fs.readFileSync(native, "utf8"));
    const eco = path.join(dir, "Change.waffle-eco"); fs.writeFileSync(eco, '{"format":"atrium-eco","rows":[{"targetId":"U2","field":"value","after":10000000000000001}]}');
    const rendered = run(eco); ok(rendered.status === 0 && rendered.stdout.includes("U2") && rendered.stdout.includes("10000000000000001"));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
console.log("PASS revision appearance");
