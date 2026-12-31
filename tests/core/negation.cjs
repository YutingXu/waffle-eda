"use strict";
// Active-low negation overlines: parser, schematic/native objects, PDF, PCB silk, netlists, net-intent & conventions.
const {assert, eq, load, eqTable, docOf} = require("../support/kernel-test.cjs");
load("model", "parts", "sch-objects", "hierarchy", "sch-appearance", "pcb-text", "net-intent", "altium-rules", "query", "signals", "rules",
  "net-intent-index", "pcb-appearance", "pcb-edit", "eco", "library-panel", "footprint-wizard", "starter-library", "netlist", "canvas", "path-record", "pdf", "print");
const A = Waffle, S = WaffleSchAppearance, O = WaffleSchObjects, T = WafflePCBText, NI = WaffleNetIntent, X = WaffleNetIntentIndex, NL = WaffleNetlist;
const mode = (on, fn) => { const was = S.singleNegation(); S.singleNegation(on); try { return fn(); } finally { S.singleNegation(was); } };
const recorder = () => {
  const r = {text: [], bars: []};
  r.ctx = {save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, getTransform: () => ({a: 10, b: 0, c: 0, d: 10, e: 0, f: 0}),
    measureText: s => ({width: s.length, actualBoundingBoxAscent: 1.5}), fillText: t => r.text.push(t), fillRect: (x, _y, w) => r.bars.push([x, w]),
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, arc() {}, fill() {}, rect() {}, setLineDash() {}, drawImage() {}};
  return r;
};
assert.equal(S.singleNegation(), true);
eqTable((t, on) => { const r = S.negation(t, on); return [r.text, r.all ? "all" : (r.bars || []).join(",")]; }, [
  [["\\RESET", true], ["RESET", "all"]], [["\\RESET", false], ["\\RESET", ""]], [["\\R\\E\\S\\E\\T\\", true], ["RESET", "all"]],
  [["\\\\RESET", true], ["\\RESET", ""]], [["\\\\C\\S\\", true], ["\\CS", "1,2"]],
  ...[true, false].flatMap(b => [[["R\\E\\S\\E\\T\\", b], ["RESET", "0,1,2,3,4"]], [["C\\S\\_EN", b], ["CS_EN", "0,1"]], [["RESET", b], ["RESET", ""]], [["\\", b], ["\\", ""]]])]);
const r = recorder(), off = recorder();
mode(true, () => S.glyph(r.ctx, "\\RESET", 0, 0, {size: 2, family: "Arial", align: "center"}, 10));
mode(false, () => S.glyph(off.ctx, "\\RESET", 0, 0, {size: 2, family: "Arial"}, 10)); eq([r.text, r.bars, off.text, off.bars], [["RESET"], [[-2.5, 5]], ["\\RESET"], []]);
const def = {schDrawing: {pins: [{start: [0, 0], end: [2.54, 0], direction: [1, 0], name: "\\RESET", number: "1"}]}};
const items = [{id: "a", kind: "port", x: 0, y: 0, text: "\\RESET", io: "input"}, {id: "b", kind: "offsheet", x: 0, y: 0, text: "\\RESET"},
  {id: "c", kind: "power", x: 0, y: 0, text: "\\RESET", style: "bar"},
  {id: "d", kind: "sheetsymbol", x: 0, y: 0, w: 20, h: 20, name: "\\Sub", file: "sub\\sheet.SchDoc", entries: [{id: "e", name: "\\RESET", side: "left", offset: 5, io: "input"}]}];
for (const on of [true, false]) {
  const p = recorder(); mode(on, () => S.pinText(p.ctx, {x: 0, y: 0, angle: 0}, def, 10, false));
  assert.ok(p.text.includes(on ? "RESET" : "\\RESET") && p.bars.length === (on ? 1 : 0));
  for (const i of items) {
    const rec = recorder(); mode(on, () => O.draw(rec.ctx, i, {scale: 10, selected: false, lit: false}));
    assert.ok(rec.text.includes(on ? "RESET" : "\\RESET") && rec.bars.length === (on ? 1 : 0), i.kind);
    if (i.kind === "sheetsymbol") assert.ok(rec.text.includes("\\Sub") && rec.text.includes("sub\\sheet.SchDoc"));
  }
}
const pdfCount = t => { const rec = WafflePDF.recorder(200, 200); S.glyph(rec.ctx, t, 20, 20, {size: 2, family: "Arial"}, 4); return rec.list.length; }, plainPdf = pdfCount("RESET");
eq([mode(true, () => pdfCount("\\RESET")), mode(false, () => pdfCount("\\RESET")), mode(false, () => pdfCount("R\\E\\S\\E\\T\\"))], [plainPdf + 1, plainPdf, plainPdf + 5]);
const prim = (text, on) => mode(on, () => { T.clearCache(); return T.toPrimitives({kind: "label", text, x: 0, y: 0, size: 1, layer: "Top Overlay"}, {layer: "Top Overlay"}); });
const plain = prim("RESET", true), whole = prim("\\RESET", true), per = prim("R\\E\\S\\E\\T\\", false), literal = prim("\\RESET", false);
const right = l => Math.max(...l.strokes.flatMap(s => s.points.map(p => p[0])));
const bar = whole.strokes.at(-1).points, ys = plain.strokes.flatMap(s => s.points.map(p => p[1])), xs = plain.strokes.flatMap(s => s.points.map(p => p[0]));
eq([whole.strokes.length, per.strokes.length, prim("A\\BC\\D", false).strokes.length], [plain.strokes.length + 1, plain.strokes.length + 1, prim("ABCD", false).strokes.length + 2]);
assert.ok(right(literal) > right(plain) + .5 && Math.abs(right(whole) - right(plain)) < 1e-9 && bar.length === 2 && bar[0][1] === bar[1][1] && bar[0][1] < Math.min(...ys));
assert.ok(Math.abs(bar[0][0] - Math.min(...xs)) < .2 && Math.abs(bar[1][0] - Math.max(...xs)) < .2); T.clearCache();
const extractMap = p => Object.fromEntries(NL.extract(p, {source: "schematic"}).nets.map(x => [x.name, x.nodes.map(y => y.ref + "-" + y.pin).sort().join(" ")]));
const renameVdd = () => { const p = WaffleParts.example(); for (const l of docOf(p, "schematic").items) if (l.kind === "netlabel" && l.text === "VDD") l.text = "\\VDD"; return p; };
const bf = extractMap(WaffleParts.example()), onM = mode(true, () => extractMap(renameVdd())), offM = mode(false, () => extractMap(renameVdd()));
eq([onM, onM["\\VDD"], onM.VDD], [offM, bf.VDD, undefined]);
assert.match(NL.kicad(mode(true, () => NL.extract(renameVdd(), {source: "schematic"})), {name: "N", date: "2026-01-01T00:00:00Z"}), /\(name "\\\\VDD"\)|\(name "\\VDD"\)/);
const pSp = WaffleParts.example(); docOf(pSp, "schematic").items.find(l => l.kind === "netlabel" && l.text === "VDD").text = "\\VDD";
const sp = NL.extract(pSp, {source: "schematic"}).nets.map(x => x.name); assert.ok(sp.includes("\\VDD") && sp.includes("VDD"));
const niR = NI.read("\\RESET"), niG = NI.read("\\FOO"), lp = A.project("Low", []);
["\\RESET", "\\CS_FLASH", "\\INT", "\\EN_PWR"].forEach((t, k) => lp.documents[0].items.push({id: "n" + k, kind: "netlabel", text: t, x: 0, y: k * 5}));
const low = X.conventions(lp).learned.find(c => c.id === "activeLow");
eq([niR.role, niR.activeLow, niR.core, niR.explain.some(e => /active low by its \\ prefix/.test(e)), niG.activeLow, niG.explain.includes("active low by its \\ prefix"),
  NI.read("\\R\\E\\S\\E\\T\\").core, NI.read("\\\\RESET").activeLow !== true, NI.read("RESET_N").activeLow, NI.read("RESET_N").role, NI.read("R\\S\\T\\").activeLow,
  NI.read("/CS").activeLow, NI.read("nRST").activeLow, NI.read("CLK_N").role, X.lowStyleOf("\\RESET"), X.renderLow("CS", "\\"), X.lowStyleOf("\\\\RESET"),
  low.value, low.describe, X.complete(lp, "WR").map(c => c.name).includes("\\WR")],
["control", true, "RESET", true, true, true, "RESET", true, true, "control", true, true, true, "pairMember", "\\", "\\CS", null, "\\", "\\RST, \\CS", true]);
console.log("PASS negation");
