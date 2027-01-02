"use strict";
const assert = require("node:assert/strict"), {appFile, appFileFrom} = require("./app-source-paths.cjs");
const enc = new TextEncoder(), dec = new TextDecoder(), utf8 = s => enc.encode(s), str = b => dec.decode(b);
const clone = v => JSON.parse(JSON.stringify(v)), errCode = code => e => e?.code === code;
const hex = b => Array.from(b, v => v.toString(16).padStart(2, "0")).join("");
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=";
const STEP_MIN = "ISO-10303-21;\nEND-ISO-10303-21;\n";
let _fs, _path, _vm;
const fs = () => _fs || (_fs = require("node:fs")), path = () => _path || (_path = require("node:path")), vm = () => _vm || (_vm = require("node:vm"));
const load = (...names) => { for (const n of names.flat()) require(appFile(n.endsWith(".js") ? n : n + ".js")); };
function loadFormat2(...extra) {
  load("model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-quantize", "format-2-model", ...extra);
  const g = globalThis;
  return {A: g.Waffle, F: g.WaffleFormat2, M: g.WaffleFormat2Model, U: g.WaffleFormat2Units, V: g.WaffleFormat2Values,
    C: g.WaffleFormat2Closure, E: g.WaffleFolderProjectEngine, I: g.WaffleImportSidecars, T: g.WaffleTableData, R: g.WaffleTableFormulas, Z: g.WaffleProjectArchive};
}
function loadCalc(...extra) {
  load("model", "parts", "sch-objects", "hierarchy", "undo-store", "note-fields", "calculation-intent", "calculation-core",
    "calculators", "calculation-helpers", "calculation-records", "calculation-graph", "calculation-design", "calculation-checks", "calculations", ...extra);
  const g = globalThis;
  return {A: g.Waffle, C: g.WaffleCalculations, core: g.WaffleCalculationCore, R: g.WaffleCalculationRecords, U: g.WaffleUndoStore, J: g.WaffleJournal};
}
const loadPrint = (...extra) => load("model", "parts", "spatial", "connectivity", "pcb-appearance", "pcb-pours", "stackup", "sch-appearance", "sch-objects",
  "hierarchy", "multichannel", "rules", "erc", "netlist", "netlist-text", "vectorize", "pcb-text-rich", "pcb-text", "canvas", "zip",
  "bom", "fab-outputs", "path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "pdf-fonts", "print",
  "shared/pdf-fonts/vendor/stix-two-math", "math-font", "math-tex", "math", "math-pdf", "note-fields", "calculation-helpers",
  "calculation-intent", "calculation-core", "calculation-records", "calculation-design", "calculation-graph", "calculation-checks",
  "calculations", "calculation-display", "widget-catalogue", "sheet-widgets", "notebook-output", ...extra);
const fileText = f => str(globalThis.WaffleFormat2.serialize(f)), physText = f => str(globalThis.WaffleFormat2.serializePhysical(f));
const docRoundTrip = doc => globalThis.WaffleFormat2Model.document(globalThis.WaffleFormat2Model.parse(
  globalThis.WaffleFormat2.serialize(globalThis.WaffleFormat2Model.createDocument(doc))));
function makeRec(p, input) {
  const bytes = input instanceof Uint8Array ? input : typeof input === "string" ? utf8(input) : globalThis.WaffleFormat2.serialize(input);
  return {path: p, bytes, sha256: globalThis.WaffleFormat2.sha256(bytes), length: bytes.length};
}
function applySplicesBytes(bytes, edits) {
  const parts = []; let at = 0, len = 0;
  for (const {offset, remove, insert} of edits) {
    assert.ok(offset >= at); const pre = bytes.subarray(at, offset), ins = utf8(insert); parts.push(pre, ins); len += pre.length + ins.length; at = offset + remove;
  }
  const tail = bytes.subarray(at); parts.push(tail); const out = new Uint8Array(len + tail.length); let pos = 0;
  for (const part of parts) { out.set(part, pos); pos += part.length; }
  return out;
}
const applySplices = (b, edits) => str(applySplicesBytes(b, edits)), fixturePath = (...p) => path().join(__dirname, "..", "fixtures", ...p);
const readFixture = (...p) => fs().readFileSync(fixturePath(...p), "utf8"), readFixtureBytes = (...p) => new Uint8Array(fs().readFileSync(fixturePath(...p)));
const jsonLines = s => s.trimEnd().split("\n").map(JSON.parse);
function loadSchema() {
  const {checkSchema, nativeRowSchema} = require("../../integrations/vscode/lib/validate.js");
  const schema = JSON.parse(fs().readFileSync(path().join(__dirname, "../../integrations/vscode/schema/waffle-folder-record.schema.json"), "utf8"));
  const def = name => ({$defs: schema.$defs, $ref: "#/$defs/" + name});
  return {schema, checkSchema, nativeRowSchema, def,
    ok: (row, name, hint = row?.kind) => assert.deepEqual(checkSchema(row, def(name)), [], hint),
    bad: (row, name, hint = row?.kind) => assert.ok(checkSchema(row, def(name)).length > 0, hint)};
}
function reopenFromEditor(model, options) {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model, saved = M.fromEditor(model, options);
  const files = new Map(saved.files.map(f => [f.path, F.serialize(f.file)]));
  return {saved, reopened: M.projectOfFiles(files, saved.manifestPath)};
}
function roundTripMemory(model) {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model, storage = M.fromEditor(model), recovered = M.manifest(storage.manifest).project;
  for (const {file} of storage.files) {
    const read = M.parse(F.serialize(file));
    if (read.header.kind === "library") recovered.library.push(M.library(read));
    else if (F.documentSuffix[read.header.kind]) recovered.documents.push(M.document(read));
  }
  return {storage, recovered};
}
async function openFolder(manifestPath, getContent, engine = globalThis.WaffleFolderProjectEngine.create()) {
  const root = await engine.run({op: "manifest", record: makeRec(manifestPath, getContent(manifestPath))}), owners = new Map(), refs = new Map();
  for (const ref of root.members) {
    refs.set(ref.path, ref); if (ref.kind === "import-index" || ref.kind === "opaque") continue;
    owners.set(ref.path, (await engine.run({op: "owner", ref, record: makeRec(ref.path, getContent(ref.path))})).owner);
  }
  return {engine, root, owners, refs};
}
async function spyParse(fn, onParse) {
  const orig = JSON.parse; JSON.parse = (t, ...a) => { const v = orig(t, ...a); onParse(t, v); return v; };
  try { return await fn(); } finally { JSON.parse = orig; }
}
function withGlobals(overrides, fn) {
  const prev = Object.keys(overrides).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, v] of Object.entries(overrides)) Object.defineProperty(globalThis, k, {value: v, configurable: true, writable: true});
  const restore = () => { for (const [k, d] of prev) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; };
  try { const r = fn(); return r?.then ? r.finally(restore) : (restore(), r); } catch (e) { restore(); throw e; }
}
const eq = assert.equal, deq = assert.deepEqual, ok = assert.ok, match = assert.match;
const throwsAll = cases => { for (const [fn, pat, msg] of cases) assert.throws(fn, pat, msg); };
const rejectsAll = async cases => { for (const [p, pat, msg] of cases) await assert.rejects(typeof p === "function" ? p() : p, pat, msg); };
const near = (a, b, eps = 1e-12, l) => assert.ok(a === b || Math.abs(a - b) <= Math.max(1e-22, eps * Math.abs(b)), (l ? l + ": " : "") + a + " vs " + b);
const approx = (a, b, eps = 1e-7, l) => assert.ok(Math.abs(a - b) < eps, (l ? l + ": " : "") + a + " ~= " + b);
function mockCanvasCtx() {
  const texts = [], ops = [], stack = [], noop = () => {};
  const ctx = {fillStyle: "#000", strokeStyle: "#000", font: "", textAlign: "left", textBaseline: "top", lineWidth: 1, lineCap: "butt",
    lineJoin: "miter", shadowColor: "", shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    save() { stack.push({fillStyle: this.fillStyle, strokeStyle: this.strokeStyle}); ops.push("save"); },
    restore() { const s = stack.pop(); if (s) Object.assign(this, s); ops.push("restore"); },
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arcTo: noop, arc: noop, quadraticCurveTo: noop, bezierCurveTo: noop,
    rect: noop, clip: noop, fill: noop, stroke: noop, setLineDash: noop, fillRect: noop, strokeRect: noop, translate: noop, scale: noop,
    measureText: s => ({width: String(s).length * 0.9}), beginActualText(t) { ops.push("beginActual:" + t); },
    endActualText() { ops.push("endActual"); }, fillText(t, x, y) { texts.push({text: String(t), x, y, fill: this.fillStyle}); }};
  return {ctx, texts, ops};
}
function makeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k),
    key: i => [...m.keys()][i] ?? null, get length() { return m.size; }, map: m};
}
function loadInContext(files, extra = {}) {
  const app = path().join(__dirname, "../../app"), ctx = vm().createContext({console, setTimeout: () => 0, clearTimeout: () => {}, ...extra});
  for (const f of ["kernel-host.js", ...files]) vm().runInContext(fs().readFileSync(appFileFrom(app, f), "utf8"), ctx);
  return ctx;
}
function calcBench() {
  const A = globalThis.Waffle, C = globalThis.WaffleCalculations, R = globalThis.WaffleCalculationRecords;
  const res = {id: "res", name: "Resistor", category: "Resistors", prefix: "R", symbol: {shapes: [], pins: []}};
  const cap = {id: "cap", name: "Capacitor", category: "Capacitors", prefix: "C", symbol: {shapes: [], pins: []}};
  const project = A.project("Binding bench", [res, cap]), a = project.documents[0], b = {...a, items: [], id: "cross-sheet", name: "Power"};
  a.id = "logic-sheet"; a.name = "Logic"; project.documents.push(b);
  const r = {id: "r5-old", kind: "part", ref: "R5", def: res.id, value: "10k", x: 1, y: 1}, c = {id: "c3", kind: "part", ref: "C3", def: cap.id, value: "1n", x: 2, y: 2};
  a.items.push(r); b.items.push(c);
  const place = async (doc, id, source, assertions = [], o = {}) => {
    const bind = s => C.bindSource(project, {documentId: doc.id, source: s, ...o}), bound = await bind(source), clauses = [];
    for (const [n, s] of assertions.entries()) clauses.push({id: id + "-" + n, source: s, bindings: (await bind(s)).bindings});
    const row = R.backing({id, x: 0, y: 2, source, assertions: clauses, ...bound}); assert.ok(R.valid(row)); doc.items.push(row); return row;
  };
  return {project, a, b, r, c, place, resultOf: id => C.evaluateSnapshot(project).records.find(x => x.blockId === id)};
}
const tableSeq = (prefix = "") => { let n = 0; return () => prefix + (++n); };
const tableLit = (s, r, c, text) => globalThis.WaffleTableData.change(s, r, c, {content: {kind: "literal", text}});
const tableBatch = (s, rows) => globalThis.WaffleTableData.batch(s, rows.map(([rowId, columnId, content, style]) => ({
  rowId, columnId, content: typeof content === "string" ? {kind: "literal", text: content} : content, ...(style && {style})})));
function crdtPair(project, leftId = "alice", rightId = "bob", opts = {}) {
  const C = globalThis.WaffleCollabCRDT, left = C.create({replica: leftId, project, ...opts}), right = C.create({replica: rightId, project, ...opts});
  const agree = (a = left, b = right) => (eq(C.canon(a.project()), C.canon(b.project())), globalThis.WaffleTableData?.validate(a.project().documents[0].items[0].widget.state));
  return {left, right, agree, cross: (lb, rb) => (rb && left.receive(rb, {author: right.replica}), lb && right.receive(lb, {author: left.replica}), agree())};
}
module.exports = {
  assert, eq, deq, ok, match, throwsAll, rejectsAll, appFile, appFileFrom, load, loadFormat2, loadCalc, loadPrint,
  utf8, str, clone, errCode, hex, PNG_1X1, STEP_MIN, fileText, physText, docRoundTrip, makeRec, applySplices, applySplicesBytes,
  fixturePath, readFixture, readFixtureBytes, jsonLines, loadSchema, roundTripMemory, reopenFromEditor, openFolder, spyParse, withGlobals,
  near, approx, mockCanvasCtx, makeStorage, loadInContext, calcBench, tableSeq, tableLit, tableBatch, crdtPair,
};
