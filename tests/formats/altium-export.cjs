"use strict";
// Altium ASCII project export (app/packages/import-export-altium/altium-export.js, PREVIEW). Waffle's own Altium importers
// (sch-import.js, pcb-import.js, io.js) are the oracle: export, read the files back as an Altium
// import, and compare parts, pins and net partitions on the sheet, and pads, nets, tracks, vias,
// pours, outline and rules on the board.
//   1. The built-in example project (plus pours, a keep-out fill, text and rules).
//   2. The real Altium fixture (tests/fixtures/altium/pidp11-io-expander, BSD-2-Clause): binary
//      import -> ASCII export -> import.
// The independent Altium Designer PiDP-11 open and Save As control are documented in docs/importing.md.
// Native Designer's saved board uses DXPRule for the authoritative rule and
// Rule for its Protel companion. Check the transport separately from Waffle import.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "altium-rule-conversion", "project-rules", "import-rules", "pcb-text-rich", "pcb-text", "pcb-draw", "zip", "import-link", "source-file", "sch-import", "altium-rules", "pcb-import", "io", "sch-appearance", "altium-export"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, X = WaffleAltiumExport, R = WaffleRules;
const near = (a, b, tol = 2e-4) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 2e-4) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

function reimport(out) {
  const read = out.files.map(f => ({name: f.name, r: WaffleAltiumIO.read(f.name, f.bytes)}));
  const manifest = read.find(x => x.r.manifest)?.r.manifest;
  const p = A.project("Imported"); p.documents = []; p.library = [];
  for (const {r} of read) { p.documents.push(...(r.documents || [])); p.library.push(...(r.library || [])); }
  if (globalThis.WaffleImportLink?.reconcile) WaffleImportLink.reconcile(p, p.documents);
  A.validate(p);
  return {project: p, manifest};
}
const cleanSchText = value => String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "\u00a6").replace(/[\x00-\x1f]/g, " ");
const pinSwapGroup = pin => {
  const g = pin?.swapGroup ?? pin?.pinGroup;
  if (g == null) return "";
  const s = cleanSchText(g).trim();
  return s === "0" ? "" : s;
};
const RAW_CP1252 = {0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88, 0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b,
  0x152: 0x8c, 0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99, 0x161: 0x9a,
  0x203a: 0x9b, 0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f};
function decodeRawUtf8(v) {
  if (typeof v !== "string" || !/[^\x00-\x7f]/.test(v)) return v;
  const bytes = new Uint8Array(v.length);
  for (let i = 0; i < v.length; i++) { const c = v.charCodeAt(i), x = c < 0x100 ? c : RAW_CP1252[c]; if (x == null) return v; bytes[i] = x; }
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}
function parseRawSchRecord(line) {
  const fields = Object.create(null);
  for (const part of line.split("|")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  for (const key of Object.keys(fields)) if (key.startsWith("%UTF8%")) fields[key.slice(6)] = decodeRawUtf8(fields[key]);
  return fields;
}
function pinsOf(doc, defs, shift = [0, 0]) {
  return doc.items.filter(i => i.kind === "part").flatMap(i => A.pins(i, defs.get(i.def), "schematic").map(p => ({key: i.ref + "." + p.number, at: [p.at[0] + shift[0], p.at[1] + shift[1]], id: i.id + "/" + p.number, swapGroup: pinSwapGroup(p)})));
}
function partition(doc, defs, pins) {
  const c = A.connectivity(doc, defs), groups = new Map();
  for (const p of pins) { const n = c.byPin.get(p.id); if (n == null) continue; if (!groups.has(n)) groups.set(n, []); groups.get(n).push(p.key); }
  return [...groups.values()].filter(g => g.length > 1).map(g => g.sort().join(",")).sort();
}
const worldPads = (part, def) => A.pins(part, def, "pcb").map(p => ({n: p.number, at: p.at, w: p.w, h: p.h, drill: p.drill || 0, net: part.pinNets?.[p.number] ?? p.net ?? ""}));
const segs = doc => doc.items.filter(i => i.kind === "track").flatMap(t => t.points.slice(1).map((p, k) => {
  const a = t.points[k].map(v => v.toFixed(3)).join(","), b = p.map(v => v.toFixed(3)).join(",");
  return [a < b ? a + "|" + b : b + "|" + a, t.layer, t.width.toFixed(3), t.net || ""].join(" ");
}).filter(s => !/^(\S+)\|\1 /.test(s))).sort();
const vias = doc => doc.items.filter(i => i.kind === "via").map(v => [v.x, v.y, v.diameter, v.drill].map(n => n.toFixed(3)).join(",") + " " + (v.net || "")).sort();

function compareSheet(src, srcDefs, out, back, backDefs, label) {
  const records = out.content.trimEnd().split("\r\n"), header = records.shift();
  const weight = /\|WEIGHT=(\d+)(?:\||$)/i.exec(header);
  assert.equal(Number(weight?.[1]), records.filter(line => /^\|RECORD=/i.test(line)).length, label + " native schematic object count");
  assert.match(records[0], /^\|RECORD=31(?:\||$)/, label + " begins with a sheet object");
  const s1 = src, s2 = back;
  const shift = [out.offset[0], -out.offset[1]];
  const p1 = pinsOf(s1, srcDefs, shift), p2 = pinsOf(s2, backDefs);
  assert.equal(p2.length, p1.length, label + " pin count");
  for (const p of p1) {
    const match = p2.find(q => q.key === p.key && nearP(q.at, p.at, 1e-3));
    assert.ok(match, label + " pin " + p.key + " at " + p.at);
    assert.equal(match.swapGroup, p.swapGroup, label + " pin " + p.key + " swapGroup");
  }
  const parsed = records.map(parseRawSchRecord);
  const rawPinsByOwner = new Map();
  for (const rec of parsed) {
    if (rec.RECORD !== "2") continue;
    const owner = Number(rec.OWNERINDEX);
    if (!rawPinsByOwner.has(owner)) rawPinsByOwner.set(owner, []);
    rawPinsByOwner.get(owner).push(rec);
  }
  const compIndices = parsed.map((rec, idx) => rec.RECORD === "1" ? idx : -1).filter(idx => idx >= 0);
  const srcParts = s1.items.filter(i => i.kind === "part" && srcDefs.get(i.def)?.symbol);
  assert.equal(compIndices.length, srcParts.length, label + " raw RECORD=1 count");
  let rawPinTotal = 0;
  for (const [k, part] of srcParts.entries()) {
    const ownerIdx = compIndices[k], sym = srcDefs.get(part.def).symbol, view = A.gate ? A.gate(sym, part) : sym;
    const srcPins = view.pins || [], rawPins = rawPinsByOwner.get(ownerIdx) || [];
    assert.equal(rawPins.length, srcPins.length, label + " " + part.ref + " raw RECORD=2 count");
    for (const [pi, pin] of srcPins.entries()) {
      const r = rawPins[pi], tag = label + " " + part.ref + "." + (pin.number || "");
      assert.equal(r.DESIGNATOR, cleanSchText(pin.number || ""), tag + " raw DESIGNATOR");
      assert.equal(r.NAME, cleanSchText(pin.name || ""), tag + " raw NAME");
      assert.equal(Number(r.ELECTRICAL), Math.min(7, Math.max(0, pin.electrical ?? 4)), tag + " raw ELECTRICAL");
      const wantSwap = cleanSchText(pinSwapGroup(pin));
      if (wantSwap) {
        assert.ok(Object.hasOwn(r, "SWAPIDPIN"), tag + " raw SWAPIDPIN present");
        assert.equal(r.SWAPIDPIN, wantSwap, tag + " raw SWAPIDPIN");
      } else {
        assert.equal(Object.hasOwn(r, "SWAPIDPIN"), false, tag + " raw SWAPIDPIN omitted when unswappable");
      }
      rawPinTotal++;
    }
  }
  assert.equal(parsed.filter(r => r.RECORD === "2").length, rawPinTotal, label + " total raw RECORD=2 count");
  assert.deepEqual(partition(s2, backDefs, p2), partition(s1, srcDefs, p1), label + " net partition");
  // %UTF8% fields of an ASCII file come back as written (sch-import.js decodeAscii decodes them as UTF-8).
  const refs = d => d.items.filter(i => i.kind === "part").map(i => i.ref + "=" + i.value).sort();
  assert.deepEqual(refs(s2), refs(s1), label + " designators and values");
  return {parts: refs(s1).length, pins: p1.length, nets: partition(s1, srcDefs, p1).length};
}
// The board exporter moves Waffle boards (Y down) into Altium's positive workspace; compare
// against the source moved by the same whole-grid offset.
function shifted(doc, [dx, dy]) {
  if (!dx && !dy) return doc;
  const d = JSON.parse(JSON.stringify(doc)), mv = p => [p[0] + dx, p[1] + dy];
  d.outline = (d.outline || []).map(mv);
  for (const i of d.items) { if (typeof i.x === "number") { i.x += dx; i.y += dy; } if (Array.isArray(i.points)) i.points = i.points.map(mv); }
  return d;
}
function compareBoard(src, srcDefs, back, backDefs, label, offset = [0, 0]) {
  src = shifted(src, offset);
  const parts = d => d.items.filter(i => i.kind === "part");
  assert.equal(parts(back).length, parts(src).length, label + " components");
  let pads = 0;
  for (const part of parts(src)) {
    const other = parts(back).find(i => i.ref === part.ref);
    assert.ok(other, label + " missing " + part.ref);
    assert.equal(other.layer || "Top", part.layer || "Top", label + " " + part.ref + " side");
    const want = worldPads(part, srcDefs.get(part.def)), got = worldPads(other, backDefs.get(other.def));
    assert.equal(got.length, want.length, label + " " + part.ref + " pads");
    for (const w of want) {
      const g = got.find(x => x.n === w.n && nearP(x.at, w.at));
      assert.ok(g, label + " " + part.ref + " pad " + w.n + " moved");
      assert.ok(near(g.drill, w.drill) && near(Math.min(g.w, g.h), Math.min(w.w, w.h)) && near(Math.max(g.w, g.h), Math.max(w.w, w.h)), label + " " + part.ref + "." + w.n + " size");
      assert.equal(g.net, w.net, label + " " + part.ref + "." + w.n + " net");
      pads++;
    }
  }
  const free = d => d.items.filter(i => i.kind === "pad").map(i => [i.x, i.y, i.w, i.h, i.drill || 0].map(v => v.toFixed(3)).join(",") + " " + (i.net || "")).sort();
  assert.deepEqual(free(back), free(src), label + " free pads");
  assert.deepEqual(segs(back), segs(src), label + " track segments");
  assert.deepEqual(vias(back), vias(src), label + " vias");
  const outline = d => (d.outline || []).filter((p, k, a) => !(k === a.length - 1 && a.length > 3 && A.same(p, a[0])));
  assert.equal(outline(back).length, outline(src).length, label + " outline vertices");
  for (const p of outline(src)) assert.ok(outline(back).some(q => nearP(p, q)), label + " outline " + p);
  const pours = d => d.items.filter(i => i.kind === "polygon");
  assert.equal(pours(back).length, pours(src).length, label + " pours");
  for (const s of pours(src)) {
    const g = pours(back).find(b => b.layer === s.layer && (b.net || "") === (s.net || "") && b.points.length === s.points.length && s.points.every(q => b.points.some(r => nearP(q, r))));
    assert.ok(g, label + " pour " + (s.name || s.net));
    const dflt = {fillMode: "solid", removeDeadCopper: true, pourOverSameNet: true};
    for (const k of Object.keys(dflt)) assert.equal(g[k] ?? dflt[k], s[k] ?? dflt[k], label + " pour " + k);
    if ((s.fillMode || "solid") === "hatched") for (const k of ["hatchWidth", "hatchPitch", "hatchAngle"]) assert.ok(near(g[k], s[k]), label + " pour " + k);
    assert.equal(g.pourIndex ?? 0, Math.round(s.pourIndex ?? 0), label + " pour index");
    assert.equal(!!g.cutout, !!s.cutout, label + " pour cut-out");
  }
  return {parts: parts(src).length, pads, segments: segs(src).length, vias: vias(src).length, pours: pours(src).length};
}

// A legacy port can land on the far endpoint. Preserve that attachment, including
// for rotated ports, and retain copper tracks shorter than the connection key.
{
  const project = A.project("ASCII coordinate fidelity");
  const [sheet, board] = project.documents;
  sheet.items.push(
    {id:"far-port", kind:"netlabel", x:5.08, y:0, text:"RIGHT",
      schPaint:{type:"port", style:3, width:5.08, offset:[-5.08, 0]}},
    {id:"right-wire", kind:"wire", points:[[5.08, 0], [10.16, 0]]},
    {id:"upper-port", kind:"netlabel", x:0, y:-5.08, text:"UP",
      schPaint:{type:"port", style:7, width:5.08, offset:[0, 5.08]}},
    {id:"upper-wire", kind:"wire", points:[[0, -5.08], [0, -10.16]]});
  const sources = [
    {id:"short-track", kind:"track", points:[[1, -5], [1.0000254, -5]], width:.4, net:"SHORT", layer:"Top"},
    {id:"point-track", kind:"track", points:[[2, -5], [2, -5]], width:.2, net:"DOT", layer:"Bottom"}
  ];
  assert.ok(A.same(...sources[0].points), "track ends share a Waffle connection key");
  board.items.push(...sources);
  const body = {kind:"via", number:"", x:.3, y:.4, w:.6, h:.6, diameter:.6, drill:.3,
    layer:"Multi", fromLayer:"Top", toLayer:"Inner 1", net:"REF"};
  const definition = {id:"via-footprint", name:"Via footprint", footprint:{name:"Via footprint", pads:[body], shapes:[]}};
  project.library.push(definition);
  for (const [i, angle] of [90, 180].entries())
    board.items.push({id:"via-part-"+i, def:definition.id, kind:"part", ref:"V"+i, value:"Via footprint", x:5+i, y:-6, angle, layer:"Top"});
  board.items.push({id:"drill-note", kind:"label", x:3, y:-2, layer:"Drill drawing", text:"Drill note", size:1});
  board.items.push({id:"blank-note", kind:"label", x:4, y:-2, layer:"Silk", text:"", size:1});
  const exported = X.exportProject(project);
  const pcbText = exported.files.find(f => /\.pcbdoc$/i.test(f.name)).content;
  assert.equal(pcbText.match(/\|RECORD=Via\|LAYER=MULTILAYER\|COMPONENT=[01]\|/g)?.length, 2, "each via has an ASCII component owner");
  assert.match(pcbText, /\|RECORD=Text\|LAYER=DRILLDRAWING\|/);
  const {project: copy} = reimport(exported);
  const copiedSheet = copy.documents.find(d => d.kind === "schematic");
  for (const text of ["RIGHT", "UP"]) {
    const label = copiedSheet.items.find(i => i.text === text);
    assert.ok(label && copiedSheet.items.some(i => i.kind === "wire" && A.same([label.x, label.y], i.points[0])), text + " port stays attached");
  }
  const copiedBoard = copy.documents.find(d => d.kind === "pcb");
  assert.equal(copiedBoard.items.length, board.items.length);
  assert.ok(copiedBoard.items.some(i => i.kind === "label" && i.layer === "Drill drawing" && i.text === "Drill note"));
  assert.ok(copiedBoard.items.some(i => i.kind === "label" && i.layer === "Silk" && i.text === "" &&
    nearP([i.x, i.y], [4, -2], 3e-6)), "explicit blank text record retains its anchor");
  assert.ok(!copiedBoard.items.some(i => i.kind === "via"), "owned vias remain in their footprints");
  for (const peer of copiedBoard.items.filter(i => i.kind === "part")) {
    const [via] = copy.library.find(d => d.id === peer.def).footprint.pads;
    assert.equal(via.kind, "via");
    assert.deepEqual([via.layer, via.fromLayer, via.toLayer, via.net], [body.layer, body.fromLayer, body.toLayer, body.net]);
    assert.ok(nearP([via.x, via.y], [body.x, body.y], 3e-6) && near(via.drill, body.drill, 3e-6) &&
      near(via.diameter, body.diameter, 3e-6), "rotated footprint retains local via geometry");
  }
  for (const source of sources) {
    const track = copiedBoard.items.find(i => i.kind === "track" && i.net === source.net);
    assert.ok(track && track.layer === source.layer && near(track.width, source.width, 3e-6));
    assert.ok(track.points.every((p, k) => nearP(p, source.points[k], 3e-6)), source.net + " native endpoints");
  }
}

// A footprint's strokes come back as they were drawn: a dot (a stroke whose ends meet, a polarity mark), a
// stroke shorter than the connection key and a stroke of width zero, as Altium boards hold them.
{
  const project = A.project("Footprint strokes"), board = project.documents.find(d => d.kind === "pcb");
  const shapes = [
    {kind: "graphic", layer: "Silk", width: .2, points: [[1, 1], [1, 1]]},
    {kind: "graphic", layer: "Mechanical 9", width: .0127, points: [[2, 1], [2.0000762, 1.0000508]]},
    {kind: "graphic", layer: "Mechanical", width: 0, points: [[3, 1], [3.7, 1]]}];
  project.library.push({id: "strokes", name: "Strokes", footprint: {name: "STROKES", pads: [], shapes}});
  board.items.push({id: "u1", kind: "part", def: "strokes", ref: "U1", value: "Strokes", x: 10, y: -10, angle: 0, layer: "Top"});
  const out = X.exportBoard(project, board), back = WaffleAltiumIO.read(out.name, out.bytes);
  const placed = back.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  const again = back.library.find(d => d.id === placed.def).footprint.shapes;
  for (const s of shapes) {
    const copy = again.find(t => t.layer === s.layer);
    assert.ok(copy && near(copy.width, s.width, 3e-6) && copy.points.length === 2 &&
      copy.points.every((p, k) => nearP(p, s.points[k], 3e-6)), s.layer + " stroke comes back with its ends and width");
  }
  // A last vertex a few nanometres from the first is a vertex of its own in the file: a region keeps it, and a closed
  // outline keeps the short edge that closes it.
  const fill = {kind: "graphic", layer: "Bottom paste", fill: true, width: 0, points: [[4, 1], [5, 1], [5, 2], [4, 2], [4.000005, 1.000005]]};
  const outline = {kind: "graphic", layer: "Mechanical 2", closed: true, width: .1, points: [[6, 1], [7, 1], [7, 2], [6.000005, 1.000005]]};
  shapes.push(fill, outline);
  const out2 = X.exportBoard(project, board), back2 = WaffleAltiumIO.read(out2.name, out2.bytes);
  const placed2 = back2.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  const shapes2 = back2.library.find(d => d.id === placed2.def).footprint.shapes;
  const region = shapes2.find(t => t.layer === "Bottom paste");
  assert.ok(region?.points.length === 5 && region.points.every((p, k) => nearP(p, fill.points[k], 3e-6)), "the region keeps its last vertex");
  const edges = shapes2.filter(t => t.layer === "Mechanical 2");
  assert.equal(edges.length, 4, "the outline keeps its closing edge");
}

// The file has no fields for board regions and bend lines: they are drawn on a mechanical layer nothing else is on. Courtyards
// are on Mechanical 15 and 16.
{
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const m of ["rigid-flex", "flex-transfer"]) require(appFile(m + ".js"));
  const project = A.project("Drawn"), board = project.documents.find(d => d.kind === "pcb"), line = n => ({id: "m" + n, kind: "graphic", layer: "Mechanical " + n, width: .1, points: [[1, 1], [4, 1]]});
  board.outline = [[0, 0], [40, 0], [40, 10], [0, 10]];
  board.stackup = {...WaffleStackup.preset(2), bends: [{id: "b1", name: "Fold", a: [20, 0], b: [20, 10], angle: 90, radius: 1, width: 0, dynamic: false}]}; delete board.stackup.derived;
  project.library.push({id: "yard", name: "Yard", prefix: "U", footprint: {name: "YARD", pads: [], shapes: [{kind: "path", layer: "Mechanical 15", width: .05, points: [[0, 0], [2, 0]]}]}});
  const drawnOn = items => {
    board.items = items;
    const out = X.exportBoard(project, board), back = WaffleAltiumIO.read(out.name, out.bytes).documents[0], layer = back.items.find(i => i.kind === "label" && i.text.startsWith("Fold: 90")).layer;
    assert.ok(out.diagnostics.some(n => n.endsWith("bend lines are drawn on " + layer + " for reference.")), layer);
    return layer;
  };
  const part = {id: "u1", kind: "part", def: "yard", ref: "U1", x: 5, y: 5, angle: 0, layer: "Top"};
  assert.equal(drawnOn([]), "Mechanical 15");
  assert.equal(drawnOn([part]), "Mechanical 16", "a courtyard of a part is on 15");
  assert.equal(drawnOn([part, {...part, id: "u2", ref: "U2", x: 30, layer: "Bottom"}, line(16), line(14)]), "Mechanical 12", "part values are on 13");
  board.layerNames = {"Mechanical 12": "Fab"};
  assert.equal(drawnOn([part, line(16), line(14)]), "Mechanical 11", "nor on a layer with a name");
}

// Every mechanical layer is an Altium layer. Altium writes an object above Mechanical 16 with LAYER=MECHANICAL16 and its
// own layer in LAYER_V7 (in a binary record: layer byte 72 and the V7 layer ID), and names these layers in LAYERV7_<n>.
// The keys are those of a KiCad board: User.1 is Mechanical 32, User.11 and up Mechanical 20 and up, adhesive and Margin 17 to 19.
{
  const project = A.project("Mechanical layers"), board = project.documents.find(d => d.kind === "pcb");
  const numbers = [2, 9, 16, 17, 18, 19, 20, 21, 22, 31, 32, 46], key = n => (n > 32 ? "MECHANICAL" : "Mechanical ") + n, name = n => n > 16 ? "MECHANICAL" + n : key(n);
  board.items.push(...numbers.flatMap(n => [
    {id: "line" + n, kind: "graphic", layer: key(n), width: .1, points: [[1, n], [4, n]]},
    {id: "text" + n, kind: "label", layer: key(n), text: "On " + n, x: 6, y: n, size: 1, width: .1, angle: 0},
    {id: "area" + n, kind: "graphic", layer: key(n), fill: true, closed: true, width: 0, points: [[10, n], [12, n], [12, n + .5], [11, n + .7], [10, n + .5]]}]),
    WafflePCBDraw.dimensionItem("linear", [[0, 0], [8, 0]], {dir: "h", offset: -3, units: "mm", precision: 2, textHeight: 1, layer: "Mechanical 20"}));
  board.layerNames = {"Mechanical 32": "F.Stiffener", "Mechanical 20": "Fold lines"};
  const def = {id: "drawn", name: "Drawn", prefix: "U", footprint: {name: "DRAWN", pads: [], shapes: numbers.map(n => ({kind: "path", layer: key(n), width: .1, points: [[0, n], [3, n]]}))}};
  project.library.push(def);
  board.items.push({id: "u1", kind: "part", def: "drawn", ref: "U1", x: 20, y: 0, angle: 0, layer: "Top"});
  const out = X.exportBoard(project, board), back = WaffleAltiumIO.read(out.name, out.bytes), doc = back.documents[0];
  const layers = rows => rows.map(r => r.layer).sort(), want = numbers.map(name).sort();
  assert.deepEqual(layers(doc.items.filter(i => i.kind === "graphic" && !i.fill && !i.dimension)), want, "lines");
  assert.deepEqual(layers(doc.items.filter(i => i.kind === "graphic" && i.fill)), want, "areas");
  assert.deepEqual(layers(doc.items.filter(i => i.kind === "label")), want, "texts");
  assert.deepEqual(doc.items.filter(i => i.dimension).map(i => i.layer), ["MECHANICAL20"]);
  assert.deepEqual(layers(back.library.find(d => d.id === doc.items.find(i => i.ref === "U1").def).footprint.shapes), want, "footprint");
  assert.match(out.content, /\|RECORD=Track\|LAYER=MECHANICAL16\|LAYER_V7=MECHANICAL32\|/);
  assert.match(out.content, /\|LAYERV7_15LAYERID=16908320\|LAYERV7_15NAME=F\.Stiffener\|LAYERV7_15MECHENABLED=TRUE/);
  assert.ok(doc.notes.some(n => /MECHANICAL20 "Fold lines".*MECHANICAL32 "F\.Stiffener"/.test(n)), "the import reads the names");
  assert.ok(out.diagnostics.some(n => /^Mechanical 17, .*Mechanical 32 "F\.Stiffener", Mechanical 46: written on the same layers/.test(n)), "the notes name the layers");
  assert.ok(!out.diagnostics.some(n => /omitted/.test(n)), out.diagnostics.join("\n"));
  // One above 32 comes only from an Altium board, and has its row in the same table.
  assert.match(out.content, /\|LAYERV7_16LAYERID=16908334\|LAYERV7_16NAME=Mechanical 46\|LAYERV7_16MECHENABLED=TRUE/);
  // What came from Altium goes back on the same layer.
  const again = X.exportBoard(back, doc);
  assert.deepEqual(new Set(again.content.match(/LAYER_V7=MECHANICAL\d+/g)), new Set(out.content.match(/LAYER_V7=MECHANICAL\d+/g)));
  // Two keys for one Altium layer are not joined in silence.
  board.items.push({id: "raw", kind: "graphic", layer: "MECHANICAL20", width: .1, points: [[1, 30], [4, 30]]});
  assert.ok(X.exportBoard(project, board).diagnostics.includes("Mechanical 20 and MECHANICAL20 are one layer in Altium, MECHANICAL20."));
  // A board without such a layer has none of these fields.
  board.items = board.items.filter(i => i.layer === key(9));
  assert.doesNotMatch(X.exportBoard(project, board).content, /LAYER_?V7/);
  // Binary footprint library: a track's layer byte and its V7 layer ID.
  const track = R => { const bytes = WaffleAltiumRecords.trackRecord([0, 0], [1, 0], WaffleAltiumRecords.pcbLayerToByte(R), .1); return [bytes[5], new DataView(bytes.buffer, bytes.byteOffset).getUint32(5 + 41, true)]; };
  assert.deepEqual([track("Mechanical 16"), track("Mechanical 32"), track("MECHANICAL20")], [[72, 0x01020010], [72, 0x01020020], [72, 0x01020014]]);
}

// A slot and a land off its hole are written under Altium's own keys, and read back.
{
  const project = A.project("Slots"), board = project.documents.find(d => d.kind === "pcb"), land = {w: 2, h: 1, shape: "rect", x: 1, y: .25};
  project.library.push({id: "s", name: "S", prefix: "J", footprint: {name: "S", shapes: [], pads: [
    {number: "1", x: 1, y: 0, w: 2, h: 1, shape: "rect", drill: .5, slotLength: 1.2, slotAngle: 0, angle: 90, layer: "Multi", stackMode: "tmb", padStack: {Top: land, Mid: land, Bottom: {...land, y: 0}}}]}});
  board.items.push({id: "j1", kind: "part", def: "s", ref: "J1", x: 20, y: 20, angle: 30, layer: "Top"});
  const out = X.exportBoard(project, board), back = WaffleAltiumIO.read(out.name, out.bytes), pad = back.library.find(d => d.footprint?.pads?.length).footprint.pads[0];
  assert.match(out.content, /\|HOLETYPE=2\|HOLEWIDTH=/); assert.doesNotMatch(out.content, /HOLELENGTH/);
  assert.match(out.content, /\|PADYOFFSET30=/); assert.doesNotMatch(out.content, /PAD[XY]OFFSET31=/);
  const near = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-4, a + " is not " + b));
  near([pad.slotLength, pad.drill, pad.x, pad.y], [1.2, .5, 1, 0]);
  near(["Top", "Mid", "Bottom"].flatMap(k => [pad.padStack[k].x, pad.padStack[k].y]), [1, .25, 1, .25, 1, 0]);
}

// An empty sheet of a drawn schematic is still one of its sheets. An empty board, and the empty sheet of a project
// that has only a board, are left out; a project with nothing drawn has nothing to export.
{
  const project = A.project("Empty sheet"), board = project.documents.find(d => d.kind === "pcb"), sheet = project.documents.find(d => d.kind === "schematic");
  project.documents.push(A.sheet("schematic", "Block diagram"));
  project.documents.push(A.sheet("pcb", "Spare board"));
  assert.throws(() => X.exportProject(project), /no schematic or board to export/);
  board.items.push({id: "t1", kind: "track", layer: "Top", net: "", width: .25, points: [[1, 1], [5, 1]]});
  assert.deepEqual(X.exportProject(project).files.map(f => f.name).filter(n => /\.(SchDoc|PcbDoc)$/.test(n)), [board.name + ".PcbDoc"], "a board-only project writes no empty sheet");
  sheet.items.push({id: "w1", kind: "wire", points: [[0, 0], [10, 0]]});
  const out = X.exportProject(project), {project: back, manifest} = reimport(out);
  assert.ok(manifest.paths.includes("Block diagram.SchDoc") && !manifest.paths.some(p => /Spare board/.test(p)), manifest.paths.join(", "));
  assert.ok(back.documents.some(d => d.kind === "schematic" && d.name === "Block diagram" && !d.items.length));
}

// ------------------------------------------------------------------ 1. the example project
{
  const project = WaffleParts.example(), sheet = project.documents.find(d => d.kind === "schematic"), board = project.documents.find(d => d.kind === "pcb");
  const PP = WafflePolygonPour;
  board.items.push(PP.make(board.outline.map(p => [...p]), {net: "GND", layer: "Bottom", name: "GND plane"}));
  board.items.push(PP.make([[20, 12], [34, 12], [34, 20], [20, 20]], {net: "VDD", layer: "Top", fillMode: "hatched", hatchPitch: .8, hatchWidth: .25, hatchAngle: 45, removeDeadCopper: false, pourIndex: 1}));
  board.items.push(PP.make([[5, 15], [9, 15], [9, 19], [5, 19]], {layer: "Bottom", cutout: true}));
  board.items.push({id: "ko", kind: "graphic", layer: "Keepout", points: [[30, 2], [34, 2], [34, 6], [30, 6]], fill: true, closed: true, width: 0});
  board.items.push({id: "note", kind: "label", x: 4, y: 21, text: "Rev A — preview", size: 1, layer: "Silk"});
  const rules = R.create();
  rules.netClasses = {Power: ["VIN", "VDD", "GND"]};
  const width = rules.list.find(r => r.type === "width");
  rules.list.push({...width, id: "w-power", name: "PowerWidth", priority: 1, scope: WaffleDesignQueryRecord.selector("netclass","Power"), min: .4, preferred: .5, max: 2});
  width.priority = 2;
  R.store(board, project, rules);
  const frozen = JSON.stringify(project);
  const out = X.exportProject(project);
  assert.equal(JSON.stringify(project), frozen, "export leaves the project unchanged");
  assert.deepEqual(X.exportProject(project).files.map(f => f.content), out.files.map(f => f.content), "deterministic");
  const names = out.files.map(f => f.name);
  assert.equal(names[0], project.name + ".PrjPcb");
  assert.ok(out.bytes[0] === 0x50 && out.bytes[1] === 0x4b, "zip");
  assert.match(out.diagnostics[0], /^Preview export\..*\.PrjPcb in Altium Designer/, "preview note gives the native project opening workflow");
  for (const f of out.files) assert.ok(f.bytes.every(b => b !== 0x7c || true) && !/[^\x00-\xff]/.test(String.fromCharCode(...f.bytes.slice(0, 2000))), "single-byte encoding");
  const {project: p2, manifest} = reimport(out);
  assert.deepEqual(manifest.paths, names.slice(1), "PrjPcb lists every document");
  const d1 = defsOf(project), d2 = defsOf(p2);
  const sheetOut = X.exportSchematic(project, sheet);
  const s = compareSheet(sheet, d1, sheetOut, p2.documents.find(d => d.kind === "schematic"), d2, "example sheet");
  const b2 = p2.documents.find(d => d.kind === "pcb");
  const boardOut = X.exportBoard(project, board);
  assert.ok(boardOut.offset[0] >= 0 && boardOut.offset[1] < 0, "the example board moves into Altium's positive workspace");
  const b = compareBoard(board, d1, b2, d2, "example board", boardOut.offset);
  assert.ok(b2.items.some(i => i.kind === "label" && i.text === "Rev A — preview"), "board text");
  assert.equal(b2.items.filter(i => i.kind === "graphic" && i.layer === "Keepout" && i.fill).length, 1, "keep-out fill");
  // Rules come back as Altium source rules that convert to the same Waffle rules.
  assert.ok(b2.sourceRules?.length > 5, "rule records");
  const converted = b2.sourceRules.map(WaffleAltiumRuleConversion.fromAltium).filter(x => x.rule).map(x => x.rule);
  const pw = converted.find(r => r.name === "PowerWidth");
  // Lengths travel in mil to 1/10000 mil (Altium's resolution), so they come back within 2.54 nm.
  assert.deepEqual(pw.scope, WaffleDesignQueryRecord.selector("netclass","Power"));
  for (const [k, v] of [["min", .4], ["preferred", .5], ["max", 2]]) assert.ok(near(pw[k], v, 3e-6), "PowerWidth " + k);
  const clr = converted.find(r => r.type === "clearance");
  assert.ok(near(clr.gap, R.effective(board, project).list.find(r => r.type === "clearance").gap, 3e-6), "clearance gap");
  console.log("PASS Altium ASCII example: sheet " + s.parts + " parts, " + s.pins + " pins, " + s.nets + " nets; board " + b.parts + " parts, " + b.pads + " pads, " +
    b.segments + " segments, " + b.vias + " vias, " + b.pours + " pours; " + converted.length + " of " + b2.sourceRules.length + " rules convert back");
}

// A footprint's own special-string text (an assembly .Designator) travels as a free text of its component, and a
// pour's island area threshold, written in square ticks, comes back as the same number.
{
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
  const def = project.library.find(d => d.id === part.def);
  def.footprint.shapes = [...(def.footprint.shapes || []), {kind: "text", x: 0, y: 0, text: ".Designator", size: .8, layer: "Mechanical 13"}];
  board.items.push(WafflePolygonPour.make(board.outline.map(p => [...p]), {net: "GND", layer: "Bottom", islandAreaThreshold: .03}));
  // A pour whose arc starts 3.3 nm from the end of the line before it (the source's shared vertex is the line's),
  // in a union with a track.
  const B = WaffleBoardShape, end = [30.0000033, 2];
  const contour = [{kind: "line", a: [20, 2], b: end}, B.arc([30, 7], 5, 90, -90, false), {kind: "line", a: [30, 12], b: [20, 12]}, {kind: "line", a: [20, 12], b: [20, 2]}];
  const arcPour = WafflePolygonPour.make(B.flattenContour(contour).map(p => [...p]), {net: "GND", layer: "Top", name: "Arc pour"});
  arcPour.regionShape = {version: 1, contour}; arcPour.unionId = "union:mine";
  board.items.push(arcPour, {id: "union-track", kind: "track", layer: "Top", net: "GND", width: .25, points: [[21, 3], [24, 3]], unionId: "union:mine"});
  const out = X.exportBoard(project, board), back = WaffleAltiumIO.read(out.name, out.bytes);
  const again = back.documents[0].items.find(i => i.kind === "polygon" && i.name === "Arc pour");
  assert.ok(Math.hypot(again.regionShape.contour[0].b[0] - end[0] - out.offset[0], again.regionShape.contour[0].b[1] - end[1] - out.offset[1]) < 1.3e-6, "the arc starts where the line ends");
  assert.ok(again.unionId && back.documents[0].items.find(i => i.kind === "track" && i.unionId)?.unionId === again.unionId, "the pour and the track stay in one union");
  assert.ok(out.content.split(/\r?\n/).some(l => /\|TEXT=\.Designator\|/.test(l) && /\|COMPONENT=\d+\|/.test(l)), "the footprint text is written for its component");
  const placed = back.documents[0].items.find(i => i.kind === "part" && i.ref === part.ref);
  assert.ok(back.library.find(d => d.id === placed.def).footprint.shapes.some(t => t.kind === "text" && t.text === ".Designator"), "and read back into its footprint");
  assert.equal(back.documents[0].items.find(i => i.kind === "polygon").islandAreaThreshold, .03);
  // Every record ends with a line break: a file cut short inside its last record says so.
  const cutNote = r => (r.notes || []).some(n => /does not end with a line break/.test(n));
  assert.ok(!cutNote(back) && cutNote(WaffleAltiumIO.read(out.name, out.bytes.subarray(0, out.bytes.length - 9))), "a truncated ASCII board is noted");
}

// Sheet grids (#379): the snap grid, its on/off switch and the visible grid travel in the sheet
// record, including a metric grid, which Altium writes with _FRAC.
{
  const sheetRecord = out => parseRawSchRecord(out.content.split(/\r?\n/).find(l => /\|RECORD=31\|/.test(l)));
  const roundTrip = edit => {
    const project = WaffleParts.example(), sheet = project.documents.find(d => d.kind === "schematic");
    edit(sheet);
    const out = X.exportSchematic(project, sheet), back = WaffleAltiumIO.read(out.name, out.bytes).documents[0];
    return {rec: sheetRecord(out), back};
  };
  let {rec, back} = roundTrip(d => { d.grid = 1.27; d.snapGridOn = false; d.visibleGrid = 5.08; });
  assert.deepEqual([rec.SNAPGRIDON, rec.SNAPGRIDSIZE, rec.VISIBLEGRIDON, rec.VISIBLEGRIDSIZE], [undefined, "5", "T", "20"], "snap off (left out, as Altium writes it) on 50 mil, visible 200 mil");
  assert.deepEqual([back.grid, back.snapGridOn, WaffleSchAppearance.visibleGrid(back)], [1.27, false, 5.08], "the snap state and both grids come back");
  ({rec, back} = roundTrip(d => { d.grid = 1; d.visibleGrid = 2; }));
  assert.deepEqual([rec.SNAPGRIDON, rec.SNAPGRIDSIZE, rec.SNAPGRIDSIZE_FRAC], ["T", "3", "93701"], "a 1 mm snap grid in DXP units and fraction, as Altium writes it");
  // Altium keeps lengths to one tick (2.54 nm), so 1 mm comes back as 3.93701 DXP units.
  assert.ok(near(back.grid, 1, 3e-6) && back.snapGridOn === undefined && near(WaffleSchAppearance.visibleGrid(back), 2, 3e-6), "metric grids come back, snap on");
  ({rec, back} = roundTrip(d => { d.schDrawing = {width: 297, height: 210, grid: 2.54, showGrid: false, frame: []}; }));
  assert.equal(rec.VISIBLEGRIDON, undefined, "a hidden imported grid stays hidden");
  assert.equal(back.schDrawing.showGrid, false);
  // The electrical (hotspot) grid: its range and on/off state, metric with _FRAC; unset, Altium's default 4.
  ({rec, back} = roundTrip(d => { d.electricalGrid = 2; d.electricalGridOn = false; }));
  assert.deepEqual([rec.HOTSPOTGRIDON, rec.HOTSPOTGRIDSIZE, rec.HOTSPOTGRIDSIZE_FRAC], [undefined, "7", "87402"], "a 2 mm electrical grid, off");
  assert.ok(near(back.electricalGrid, 2, 3e-6) && back.electricalGridOn === false, "the electrical grid and its state come back");
  ({rec, back} = roundTrip(() => {}));
  assert.deepEqual([rec.HOTSPOTGRIDON, rec.HOTSPOTGRIDSIZE, back.electricalGrid, back.electricalGridOn], ["T", "4", 1.016, undefined], "an unset electrical grid is Altium's default");
  // Altium leaves a false flag out of the sheet record, so a missing ON flag is off, the same as =F.
  const out = X.exportSchematic(WaffleParts.example(), WaffleParts.example().documents.find(d => d.kind === "schematic"));
  const reread = edit => {
    const content = out.content.replace(/^.*\|RECORD=31\|.*$/m, edit);
    return WaffleAltiumIO.read(out.name, WaffleAltiumRecords.encodeCp1252(content, true)).documents[0];
  };
  for (const [flag, value] of [["absent", ""], ["=F", "=F"]]) {
    const d = reread(line => line.replace(/\|(SNAPGRIDON|VISIBLEGRIDON|HOTSPOTGRIDON)=T/g, value ? "|$1" + value : ""));
    assert.deepEqual([d.snapGridOn, d.schDrawing.showGrid, d.electricalGridOn], [false, false, false], "grid flags " + flag + " are off");
  }
  const on = reread(line => line);
  assert.deepEqual([on.snapGridOn, on.schDrawing.showGrid, on.electricalGridOn], [undefined, true, undefined], "grid flags =T are on");
  // Without a sheet record there are no flags to read, and the defaults (on) hold.
  const none = reread(() => "");
  assert.deepEqual([none.snapGridOn, none.schDrawing.showGrid, none.electricalGridOn], [undefined, true, undefined], "no sheet record: the grids are on");
  console.log("PASS Altium sheet grids: snap, visible and electrical grids, on/off (absent is off), metric fraction");
}

// ------------------------------------------------------------------ 2. the real Altium fixture
{
  const DIR = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const FILES = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"];
  const read = FILES.map(name => WaffleAltiumIO.read(name, new Uint8Array(fs.readFileSync(path.join(DIR, name)))));
  const p = A.project("PiDP-11 I/O Expander"); p.documents = []; p.library = [];
  for (const r of read) { p.documents.push(...(r.documents || [])); p.library.push(...(r.library || [])); }
  if (globalThis.WaffleImportLink?.reconcile) WaffleImportLink.reconcile(p, p.documents);
  A.validate(p);
  const out = X.exportProject(p), {project: p2} = reimport(out), d1 = defsOf(p), d2 = defsOf(p2);
  const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
  const s = compareSheet(sch, d1, X.exportSchematic(p, sch), p2.documents.find(d => d.kind === "schematic"), d2, "PiDP-11 sheet");
  const pcbOut = X.exportBoard(p, pcb);
  assert.ok(pcbOut.offset.every(v => v === 0), "boards from Altium keep their coordinates");
  const b = compareBoard(pcb, d1, p2.documents.find(d => d.kind === "pcb"), d2, "PiDP-11 board", pcbOut.offset);
  // Locks come back on every kind, not only on components: the source board locks 107 of its 325 objects.
  {
    const locks = d => Object.fromEntries(Object.entries(d.items.reduce((m, i) => ((m[i.kind] ||= {locked: 0, unlocked: 0})[i.locked === true ? "locked" : "unlocked"]++, m), {})).sort());
    const back = p2.documents.find(d => d.kind === "pcb");
    assert.deepEqual(locks(pcb), {graphic: {locked: 23, unlocked: 1}, label: {locked: 19, unlocked: 0}, pad: {locked: 4, unlocked: 0}, part: {locked: 23, unlocked: 0},
      polygon: {locked: 2, unlocked: 0}, track: {locked: 0, unlocked: 194}, via: {locked: 36, unlocked: 23}});
    assert.deepEqual(locks(back), locks(pcb), "locked and unlocked objects of each kind after export and reimport");
    assert.equal(back.sourceLockVersion, 1);
    const lockedRecords = kind => pcbOut.content.split("\r\n").filter(l => l.startsWith("|RECORD=" + kind + "|") && /\|LOCKED=TRUE(\||$)/.test(l)).length;
    assert.deepEqual(["Polygon", "Via", "Pad", "Text", "Track", "Region"].map(lockedRecords), [2, 36, 4, 19, 5, 18], "only the locked objects' own records say so");
    assert.ok(!/\|RECORD=(?!Component)\w+\|[^\r\n]*\|COMPONENT=\d+\|[^\r\n]*\|LOCKED=/.test(pcbOut.content), "a component's primitives carry no lock");
  }
  // Older Waffle previews declared zero records even when the source contained a complete sheet.
  const schFile = out.files.find(f => /\.SchDoc$/i.test(f.name));
  const firstLine = schFile.bytes.indexOf(13);
  const header = schFile.content.slice(0, firstLine).replace(/\|WEIGHT=\d+/, "|WEIGHT=0");
  const oldBytes = new Uint8Array(header.length + schFile.bytes.length - firstLine);
  oldBytes.set(new TextEncoder().encode(header)); oldBytes.set(schFile.bytes.subarray(firstLine), header.length);
  const legacy = WaffleAltiumIO.read(schFile.name, oldBytes);
  assert.equal(legacy.documents[0].items.filter(i => i.kind === "part").length, 23, "previous zero-weight Waffle files remain readable");
  const rules = p2.documents.find(d => d.kind === "pcb").sourceRules || [];
  const D = WaffleAltiumRules, P = WaffleProjectRules;
  const properties = records => records.map(line => D.describe(line).fields);
  const recordsOf = board => WafflePCB.asciiRuleRecords(new TextDecoder("windows-1252").decode(board.bytes));
  const original = properties(pcb.sourceRules);
  assert.equal(original.length, 41);
  assert.deepEqual(properties(rules),original,"keeping local checks preserves every original source rule field");
  assert.deepEqual([...pcbOut.content.matchAll(/^\|RECORD=DXPRule\|INDEXFORSAVE=(\d+)\|/gm)].map(m=>+m[1]),Array.from({length:41},(_,i)=>i));
  assert.doesNotMatch(pcbOut.content,/^\|RECORD=Rule\|/m);
  const adopted = WaffleImportRules.apply(pcb,p,d1);
  assert.ok(adopted.converted>0 && adopted.converted<original.length);
  assert.equal(pcb.appliedSourceRuleRecords.length,adopted.converted);
  const reopened=A.validate(JSON.parse(JSON.stringify(p))),saved=reopened.documents.find(d=>d.kind==="pcb");
  assert.deepEqual(properties(recordsOf(X.exportBoard(reopened,saved))),original,"adopt, save, reopen, export preserves all original properties and their order");
  const stockFanout = reopened.rules.list.find(r => r.type === "fanoutControl" && r.name === "Fanout_BGA" && r.origin?.kind === "default");
  assert.ok(stockFanout && WaffleUUID.isV7(stockFanout.id), "adoption gives untouched default rules durable identities and provenance");
  const earlier = A.clone(reopened), earlierBoard = earlier.documents.find(d => d.id === saved.id);
  for (const r of earlier.rules.list) if (r.origin?.kind === "default") delete r.origin;
  assert.deepEqual(properties(recordsOf(X.exportBoard(earlier,earlierBoard))),original,"earlier UUID rule books retain unchanged originals without stock annotations");
  const changedDefault = A.clone(reopened), changedBoard = changedDefault.documents.find(d => d.id === saved.id);
  P.edit(changedDefault, book => {book.list.find(r => r.id === stockFanout.id).comment = "Reviewed in Waffle";});
  assert.deepEqual(properties(recordsOf(X.exportBoard(changedDefault,changedBoard))),
    original.map(row => row.NAME === stockFanout.name ? Object.assign(Object.create(null), row, {COMMENT:"Reviewed in Waffle"}) : row),
    "editing the inherited stock slot updates its retained row and preserves the unsupported fields");
  const nameOf=r=>D.describe(r).name;
  const sourceName=r=>r.origin?.record?nameOf(saved.sourceRules[r.origin.record-1]):"";
  const rawWidth=original.find(f=>f.NAME==="Width_1A"),rawMask=original.find(f=>f.NAME==="SolderMaskExpansion_Via");
  P.edit(reopened,book=>{
    const width=book.list.find(r=>sourceName(r)==="Width_1A"),other=book.list.find(r=>sourceName(r)==="Width");
    [width.priority,other.priority]=[other.priority,width.priority];
    Object.assign(width,{name:"Fine power",min:.3048,scope: WaffleDesignQueryRecord.selector("net","GND"),enabled:false});
    book.list=book.list.filter(r=>sourceName(r)!=="SolderMaskExpansion_Via");
    book.list.push({id:"new-bus-width",type:"width",name:"New bus width",enabled:true,priority:3,scope: WaffleDesignQueryRecord.selector("net","BUS"),min:.2,preferred:.3,max:.4});
  });
  const edited=properties(recordsOf(X.exportBoard(reopened,saved)));
  const changed=edited.find(f=>f.UNIQUEID===rawWidth.UNIQUEID),fresh=edited.find(f=>f.NAME==="New bus width");
  assert.deepEqual({...changed},{...rawWidth,NAME:"Fine power",PRIORITY:"2",MINLIMIT:"12mil",SCOPE1EXPRESSION:"InNet('GND')",ENABLED:"FALSE"});
  assert.equal(edited.find(f=>f.NAME==="Width").PRIORITY,"1");
  assert.ok(fresh && fresh.UNIQUEID!==rawWidth.UNIQUEID && fresh.SCOPE1EXPRESSION==="InNet('BUS')");
  assert.ok(!edited.some(f=>f.UNIQUEID===rawMask.UNIQUEID));
  assert.equal(edited.length,41);
  P.edit(reopened,book=>{book.list=book.list.filter(r=>!r.origin?.record);});
  const final=A.validate(JSON.parse(JSON.stringify(reopened))),finalBoard=final.documents.find(d=>d.kind==="pcb");
  const remaining=properties(recordsOf(X.exportBoard(final,finalBoard)));
  const expected=original.filter((f,i)=>!saved.appliedSourceRuleRecords.includes(i+1));
  assert.deepEqual(remaining.filter(f=>f.NAME!=="New bus width"),expected,"deleting the last adopted rule keeps source-only rows and never resurrects deleted ones");
  console.log("PASS Altium ASCII round trip of the real PiDP-11 fixture: sheet " + s.parts + " parts, " + s.pins + " pins, " + s.nets + " nets; board " + b.parts + " parts, " + b.pads +
    " pads, " + b.segments + " segments, " + b.vias + " vias, " + b.pours + " pours, " + rules.length + " rules (" + out.files.map(f => f.name + " " + f.bytes.length + " B").join(", ") + ")");
}

// A disabled source rule of any kind arrives disabled from both file forms and stays so in an export. It is no rule of its
// kind for the checks: they stay off, and the user is told.
{
  const made=A.project("Kinds"),sheet=made.documents.find(d=>d.kind==="pcb");
  R.store(sheet,made,{...R.create(),list:Object.keys(R.types).map((type,i)=>({...R.make(type,"Source "+type),id:"k"+i}))});
  const kinds=new Set(),ascii=X.exportBoard(made,sheet).content.replace(/^\|RECORD=(DXPRule|Rule)\|.*$/gm,line=>line.replace(/ENABLED=TRUE/,"ENABLED=FALSE"));
  const lines=WafflePCB.asciiRuleRecords(ascii),frames=lines.map(line=>{const body=Buffer.from("|"+line+"\0","latin1"),head=Buffer.alloc(6);head.writeUInt32LE(body.length,2);return Buffer.concat([head,body]);});
  const forms={ascii:WaffleAltiumIO.read("Kinds.PcbDoc",new TextEncoder().encode(ascii)).documents[0].sourceRules,binary:WaffleAltiumRules.binary(new Uint8Array(Buffer.concat(frames)))};
  for(const [form,sourceRules] of Object.entries(forms)){
    const p=A.project("Off"),board=p.documents.find(d=>d.kind==="pcb");board.sourceRules=sourceRules;
    assert.ok(sourceRules.length>25&&sourceRules.every(l=>!WaffleAltiumRules.describe(l).enabled),form);
    const done=WaffleImportRules.apply(board,p),origin=new Set(p.rules.list.filter(r=>r.origin?.kind==="import").map(r=>r.id)),rules=R.stored(board,p).list.filter(r=>origin.has(r.id));
    assert.equal(rules.length,done.converted);for(const r of rules){kinds.add(r.type);assert.equal(r.enabled,false,form+" "+r.type);}
    const back=WafflePCB.asciiRuleRecords(X.exportBoard(p,board).content).map(WaffleAltiumRules.describe);
    assert.deepEqual(back.map(r=>[r.kind,r.name,r.enabled]),sourceRules.map(WaffleAltiumRules.describe).map(r=>[r.kind,r.name,false]),form);
    for(const type of ["width","viaStyle","diffPairsRouting","annularRing","holeSize","holeToHole","silkToMask","silkToSilk"]){
      assert.ok(["batch","online"].every(m=>board.ruleCheckSelection[m].includes(type+"Defaults")),form+" "+type);
      assert.ok(done.unchecked.includes(R.types[type].title+" (disabled in the source)"),form+" "+type);
    }
  }
  assert.ok(kinds.size>20,"kinds that convert: "+kinds.size);
  // Altium's own ASCII file repeats a rule with an expression scope as a disabled Protel rule. That record says nothing.
  const twice=enabled=>WafflePCB.asciiRuleRecords(["DXPRule|INDEXFORSAVE=1","Rule|INDEXFORSAVE=1"].map((r,i)=>"|RECORD="+r+"|RULEKIND=SilkToSolderMaskClearance|NAME=Silk|ENABLED="+[enabled,"FALSE"][i]+"|PRIORITY=1|SCOPE1EXPRESSION=IsPad|SCOPE2EXPRESSION=All|MINSILKSCREENTOMASKGAP=4mil").join("\r\n")).map(l=>WaffleAltiumRuleConversion.fromAltium(l).rule.enabled);
  assert.deepEqual([twice("TRUE"),twice("FALSE")],[[true],[false]]);
}

// Mixed source generations: keep sparse source priorities, then upgrade an
// adopted Protel rule to modern scope syntax only when its scope is edited.
{
  const p=A.project("Mixed rules"),board=p.documents.find(d=>d.kind==="pcb");
  const common="RULEKIND=Width|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|MINLIMIT=6mil|PREFEREDWIDTH=10mil|MAXLIMIT=20mil";
  board.sourceRules=[
    common+"|NAME=Old width|PRIORITY=2|SCOPE1COUNT=1|SCOPE1_0_KIND=Net|SCOPE1_0_VALUE=VCC|SCOPE2COUNT=1|SCOPE2_0_KIND=Board|CUSTOM=retained",
    common+"|NAME=General width|PRIORITY=7|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All",
    "RULEKIND=RoomDefinition|NAME=Legacy room|ENABLED=FALSE|PRIORITY=1|SCOPE1COUNT=2|SCOPE1_0_KIND=CustomV4Selector"
  ];
  const read=()=>WafflePCB.asciiRuleRecords(X.exportBoard(p,board).content).map(WaffleAltiumRules.describe);
  assert.equal(WaffleImportRules.apply(board,p).converted,2);
  assert.equal(read()[0].fields.SCOPE1COUNT,"1");
  WaffleProjectRules.edit(p,b=>{
    const [old,general]=[1,2].map(n=>b.list.find(r=>r.origin?.record===n));
    [old.priority,general.priority]=[general.priority,old.priority];old.scope=WaffleDesignQueryRecord.selector("net","AUX");
  });
  const after=read();
  assert.deepEqual(after.map(x=>x.priority),["7","2","1"]);
  assert.deepEqual([after[0].first,after[0].second,after[0].fields.CUSTOM,after[0].fields.SCOPE1COUNT],["InNet('AUX')","All","retained",undefined]);
  assert.match(X.exportBoard(p,board).content,/\|RECORD=Rule\|[^\n]*NAME=Legacy room/);
  assert.match(after[2].first,/Legacy scope/);
  // Older Waffle projects had board provenance but no per-rule source index.
  for(const r of p.rules.list)if(r.origin)delete r.origin.record;
  delete board.appliedSourceRuleRecords;
  WaffleProjectRules.edit(p,b=>{
    b.list=b.list.filter(r=>r.name!=="General width");
    b.list.find(r=>r.name==="Old width").name="Edited old width";
  });
  assert.deepEqual(read().map(x=>x.name),["Edited old width","Legacy room"]);
  assert.deepEqual(board.appliedSourceRuleRecords,[1,2]);
}

// A board keeps the priorities of the rules it took, also when an import today would take more of its records.
{
  const p=A.project("Earlier import"),board=p.documents.find(d=>d.kind==="pcb");
  const width=(name,priority,scope)=>"RULEKIND=Width|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|MINLIMIT=6mil|PREFEREDWIDTH=10mil|MAXLIMIT=20mil|NAME="+name+"|PRIORITY="+priority+"|SCOPE1EXPRESSION="+scope+"|SCOPE2EXPRESSION=All";
  board.sourceRules=[width("Pair of nets",1,"InNet('A','B')"),width("Supply",2,"InNet('VCC')"),width("General",3,"All")];
  const written=()=>WafflePCB.asciiRuleRecords(X.exportBoard(p,board).content).map(WaffleAltiumRules.describe).map(r=>[r.name,r.priority,r.first,r.fields.MINLIMIT]);
  assert.equal(WaffleImportRules.apply(board,p).converted,3);
  const original=written();
  // As an import that kept the first record as a source rule left it.
  board.appliedSourceRuleRecords=[2,3];
  p.rules.list=p.rules.list.filter(r=>r.origin?.record!==1);
  for(const r of p.rules.list)if(r.origin?.record)r.priority=r.origin.record-1;
  assert.deepEqual(written(),original);
}

// Lengths taken from a record in delay units by an earlier import: the rule stays the board's, and its record is written as it was.
{
  const p=A.project("Earlier delays"),board=p.documents.find(d=>d.kind==="pcb");
  const record=units=>"RULEKIND=Length|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|MINLIMIT=0mil|MAXLIMIT=100000mil|MAXDELAY=150.0|USEDELAYUNITS="+units+"|NAME=Delay|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All";
  board.sourceRules=[record("FALSE")];assert.equal(WaffleImportRules.apply(board,p).converted,1);
  board.sourceRules=[record("TRUE")];
  const file=X.exportBoard(p,board);
  assert.deepEqual(WafflePCB.asciiRuleRecords(file.content).map(line=>WaffleAltiumRules.describe(line).fields),board.sourceRules.map(line=>WaffleAltiumRules.describe(line).fields));
  assert.ok(!file.diagnostics.some(d=>/“Delay”/.test(JSON.stringify(d))));
}

// Rules scoped to a layer follow it when the stack-up gives it another name: they are written with the name the file gives
// the layer, and an edit of one is written too.
{
  const p=A.project("Renamed layer"),board=p.documents.find(d=>d.kind==="pcb"),copper=(key,name)=>({key,type:"Signal",name,material:"Copper",thickness:.035}),core=name=>({type:"Dielectric",name,dielectric:"Core",material:"FR-4",thickness:.5,dk:4.3});
  board.stackup={version:1,source:"Altium",layers:[copper("Top","L1"),core("Core 1"),copper("Inner 1","L2"),core("Core 2"),copper("Inner 2","L3's"),core("Core 3"),copper("Bottom","L4")],drillPairs:[]};
  const gap=(name,priority,scope)=>"RULEKIND=Clearance|NAME="+name+"|ENABLED=TRUE|PRIORITY="+priority+"|SCOPE1EXPRESSION="+scope+"|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|LAYERKIND=SameLayer|GAP=5mil|GENERICCLEARANCE=5mil";
  board.sourceRules=[gap("One",1,"InNet('GND') And OnLayer('L2')"),gap("Two",2,"OnLayer('L1', 'L3''s')"),gap("Net",3,"InNet('L2')"),gap("All",4,"All")];
  assert.equal(WaffleImportRules.apply(board,p).converted,4);
  const written=()=>{const file=X.exportBoard(p,board);assert.ok(!file.diagnostics.some(d=>/retained/.test(JSON.stringify(d))));return WafflePCB.asciiRuleRecords(file.content).map(WaffleAltiumRules.describe).map(r=>[r.name,r.priority,r.first,r.fields.GAP]);};
  const before=written();assert.deepEqual(before.map(r=>r[2]),["InNet('GND') And OnLayer('L2')","OnLayer('L1', 'L3''s')","InNet('L2')","All"]);
  board.stackup.layers.find(l=>l.key==="Inner 1").name="Ground";board.stackup.layers.find(l=>l.key==="Inner 2").name="Power";
  const after=before.map(r=>r.slice());after[0][2]="InNet('GND') And OnLayer('Ground')";after[1][2]="OnLayer('L1', 'Power')";
  assert.deepEqual(written(),after);
  WaffleProjectRules.edit(p,b=>{b.list.find(r=>r.name==="One").gap=.254;});after[0][3]="10mil";
  assert.deepEqual(written(),after);
  // A net the file gives another name, as it differs from one only in capitals, is followed in the same scope.
  board.items=["GND","gnd"].map((net,k)=>({id:"case"+k,kind:"track",layer:"Top",net,width:.2,points:[[1,1+k],[5,1+k]]}));
  after[0][2]="(InNet('GND') Or InNet('gnd_2')) And OnLayer('Ground')";
  assert.deepEqual(written(),after);
}

// The Clearance rule an import adds for what its converted rules leave open is Waffle's and not the file's: an export has the
// records as they were until the user changes it. A rule held to less than its record, for the same reason, keeps its record.
{
  const odd="TouchesRoom('R')",gap=(name,priority,scope,mil)=>"RULEKIND=Clearance|NAME="+name+"|ENABLED=TRUE|PRIORITY="+priority+"|SCOPE1EXPRESSION="+scope+"|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|LAYERKIND=SameLayer|GAP="+mil+"mil|GENERICCLEARANCE="+mil+"mil";
  const open=records=>{
    const p=A.project("Clearance left open"),board=p.documents.find(d=>d.kind==="pcb");board.sourceRules=records;WaffleImportRules.apply(board,p);
    return {p,board,rule:n=>R.stored(board,p).list.find(r=>r.type==="clearance"&&r.name===n),written:()=>WafflePCB.asciiRuleRecords(X.exportBoard(p,board).content).map(WaffleAltiumRules.describe).map(r=>[r.name,r.priority,r.fields.GAP,r.fields.GENERICCLEARANCE])};
  };
  const own=["Own","1","10mil","10mil"],narrow=["Odd","2","4mil","4mil"],records=[gap("Own",1,"InNet('A')",10),gap("Odd",2,odd,4)];
  const left=open(records);assert.equal(left.rule("Clearance").gap,.1016);assert.deepEqual(left.written(),[own,narrow]);
  WaffleProjectRules.edit(left.p,b=>{b.list.find(r=>r.id===left.rule("Clearance").id).gap=.127;});
  assert.deepEqual(left.written(),[own,narrow,["Clearance","3","5mil","5mil"]]);
  const less=open([...records,gap("General",3,"All",8)]);assert.equal(less.rule("General").gap,.1016);
  assert.deepEqual(less.written(),[own,narrow,["General","3","8mil","8mil"]]);
  WaffleProjectRules.edit(less.p,b=>{b.list.find(r=>r.id===less.rule("General").id).gap=.127;});
  assert.deepEqual(less.written(),[own,narrow,["General","3","5mil","5mil"]]);
  // A board imported before such a rule was added, and one on Waffle's default: neither gets a record from it.
  const before=open(records);WaffleProjectRules.edit(before.p,b=>{b.list=b.list.filter(r=>r.id!==before.rule("Clearance").id);});
  assert.deepEqual(before.written(),[own,narrow]);
  const stock=open(records),id=stock.rule("Clearance").id;WaffleProjectRules.edit(stock.p,b=>{const r=b.list.find(x=>x.id===id),{gap,comment}=R.make("clearance","Clearance");Object.assign(r,{gap,comment});});
  assert.deepEqual(stock.written(),[own,narrow]);
}

// An edited rule is written in the fields Altium keeps its values in, and an unedited one as it was. Raw fields are compared:
// a reader of both spellings hides a value written beside the one Altium uses.
{
  const head=(kind,name,scope="All",net="AnyNet")=>"RULEKIND="+kind+"|NAME="+name+"|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION="+scope+"|SCOPE2EXPRESSION=All|NETSCOPE="+net+"|LAYERKIND=SameLayer|";
  const widths=(min,layers=["TOPLAYER","MIDLAYER1","MIDLAYER7","BOTTOMLAYER"])=>layers.flatMap(l=>[l,l+"_{6F13}"].map(x=>x+"_MINWIDTH="+min+"mil|"+x+"_MAXWIDTH=9mil|"+x+"_PREFWIDTH=6mil")).join("|");
  const records=[head("DiffPairsRouting","Pairs")+"MINLIMIT=5mil|MOSTFREQGAP=6mil|MAXLIMIT=8mil|MAXUNCOUPLEDLENGTH=500mil|"+widths(4),
    head("Clearance","Gap","All","DifferentNets")+"GAP=5mil|GENERICCLEARANCE=5mil",head("BoardOutlineClearance","Edge","All","DifferentNets")+"GAP=10mil|GENERICCLEARANCE=10mil",
    head("AcuteAngle","Acid")+"MINIMUM= 6.00000000000000E+0001|CHECKTRACKSONLY=TRUE",head("RoutingCorners","Corners")+"CORNERSTYLE=45-Degree|MINSETBACK=10mil|MAXSETBACK=20mil",
    head("RoutingTopology","Topology")+"TOPOLOGY=Shortest"];
  const open=()=>{
    const p=A.project("Edited rules"),board=p.documents.find(d=>d.kind==="pcb");
    const copper=(key,name)=>({key,type:"Signal",name,material:"Copper",thickness:.035}),core=name=>({type:"Dielectric",name,dielectric:"Core",material:"FR-4",thickness:.5,dk:4.3});
    board.stackup={version:1,layers:[copper("Top","Top Layer"),core("Core 1"),copper("Inner 1","Power"),core("Core 2"),copper("Bottom","Bottom Layer")],drillPairs:[]};
    board.sourceRules=records.slice();
    assert.deepEqual(WaffleAltiumRuleConversion.sourceReport(records,board).map(r=>r.reason).filter(r=>r&&!/outline and cutouts/.test(r)),[]);
    assert.equal(WaffleImportRules.apply(board,p).converted,records.length);
    return {p,board,edit:fn=>WaffleProjectRules.edit(p,b=>fn(type=>b.list.find(r=>r.type===type&&r.origin?.record),b))};
  };
  const fields=line=>({...WaffleAltiumRules.describe(line).fields}),raw=({p,board})=>WafflePCB.asciiRuleRecords(X.exportBoard(p,board).content).map(fields);
  const before=records.map(fields),kept=open();
  assert.deepEqual(raw(kept),before,"unedited");
  const edited=open();
  edited.edit(rule=>{
    Object.assign(rule("diffPairsRouting"),{gapMin:.1016,widthMin:.127});rule("clearance").gap=.1524;rule("boardOutlineClearance").gap=.381;
    rule("acuteAngle").minAngle=75;rule("routingCorners").style="90";rule("routingTopology").topology="daisyChainMidDriven";
  });
  const each=(suffix,value)=>Object.fromEntries(["TOPLAYER","MIDLAYER1","BOTTOMLAYER"].flatMap(l=>[l,l+"_{6F13}"]).map(l=>[l+"_"+suffix,value]));
  const changes=[{MINLIMIT:"4mil",...each("MINWIDTH","5mil")},{GAP:"6mil",GENERICCLEARANCE:"6mil"},{GAP:"15mil",GENERICCLEARANCE:"15mil"},
    {MINIMUM:"7.50000000000000E+0001"},{CORNERSTYLE:"90-Degree"},{TOPOLOGY:"Daisy_MidDriven"}];
  assert.deepEqual(raw(edited),before.map((f,i)=>({...f,...changes[i]})));
  // A layer row of the rule goes to that layer. A new rule has all of Altium's fields, and names a layer as the board does.
  const added=open();
  added.edit((rule,b)=>{
    rule("diffPairsRouting").layers={"Inner 1":{widthMin:.0762}};
    b.list.push({...rule("diffPairsRouting"),id:"new-pairs",name:"New pairs",priority:2,origin:undefined,scope:WaffleDesignQueryRecord.create('object on layer "Inner 1"')});
  });
  const [row,fresh]=[raw(added)[0],raw(added).at(-1)];
  assert.deepEqual([row.TOPLAYER_MINWIDTH,row.MIDLAYER1_MINWIDTH,row["MIDLAYER1_{6F13}_MINWIDTH"],row.BOTTOMLAYER_MINWIDTH],["4mil","3mil","3mil","4mil"]);
  assert.equal(fresh.SCOPE1EXPRESSION,"OnLayer('Power')");
  assert.deepEqual([fresh.MINLIMIT,fresh.MOSTFREQGAP,fresh.MAXLIMIT,fresh.TOPLAYER_MINWIDTH,fresh.MIDLAYER1_MINWIDTH,fresh.BOTTOMLAYER_MAXWIDTH,fresh.MINGAP,fresh.MINWIDTH],
    ["5mil","6mil","8mil","4mil","3mil","9mil",undefined,undefined]);
  // A record with the names an earlier Waffle wrote is read as before, and an edit leaves none of them.
  const older=open();
  older.board.sourceRules[0]=head("DiffPairsRouting","Pairs")+"MINWIDTH=4mil|PREFEREDWIDTH=6mil|MAXWIDTH=9mil|MINGAP=5mil|PREFEREDGAP=6mil|MAXGAP=8mil|MAXUNCOUPLEDLENGTH=500mil";
  assert.deepEqual(raw(older)[0],fields(older.board.sourceRules[0]));
  older.edit(rule=>{rule("diffPairsRouting").gapMin=.1016;});
  const renewed=raw(older)[0];
  assert.deepEqual(Object.keys(renewed).filter(k=>/^(MIN|MAX|PREF\w*)(WIDTH|GAP)$/.test(k)),[]);
  assert.deepEqual([renewed.MINLIMIT,renewed.MAXLIMIT,renewed.TOPLAYER_MINWIDTH,renewed.BOTTOMLAYER_MAXWIDTH],["4mil","8mil","4mil","9mil"]);
}

// An editable layer width table writes Altium's corresponding dimensions in the ASCII file.
{
  const p=A.project("Layer widths"),board=p.documents.find(d=>d.kind==="pcb");
  board.stackup={version:1,layers:["Top","Inner 1","Bottom"].map(key=>({key,type:"Signal",name:key,material:"Copper",thickness:.035})),drillPairs:[]};
  board.items.push({kind:"track",id:A.id(),layer:"Inner 1",net:"DATA",width:.15,points:[[0,0],[4,0]]});
  const scope=WaffleDesignQueryRecord.selector("net","DATA"),set=WaffleRules.create();
  const rule=set.list.find(r=>r.type==="width");
  Object.assign(rule,{scope,min:.127,preferred:.1524,max:.254,layers:{Top:{widthMin:.1524},"Inner 1":{widthMax:.1778}}});
  WaffleRules.store(board,p,set);
  const file=X.exportBoard(p,board),decoded=WaffleAltiumIO.read(file.name,file.bytes).documents[0];
  const width=decoded.sourceRules.find(line=>WaffleAltiumRules.describe(line).kind==="Width");
  assert.match(width,/TOPLAYER_MINWIDTH=6mil/);
  assert.match(width,/MIDLAYER1_MAXWIDTH=7mil/);
  const imported=WaffleAltiumRuleConversion.fromAltium(width,decoded).rule;
  assert.deepEqual(imported.layers,rule.layers);
  assert.match(imported.scope.source,/DATA/);
}

// A retained source rule counts mid layers as its source board did. Here the source's MID1 is the board's second
// copper layer under a plane: the board is written in stack order, so the rule's per-layer fields follow their
// layers to the numbers they are written as, and a field for a layer the board does not have is not moved onto one.
{
  const p=A.project("Renumbered mids"),board=p.documents.find(d=>d.kind==="pcb");
  const dielectric={type:"Dielectric",name:"Core",material:"FR-4",thickness:.4,dielectric:"Core",dk:4.6};
  board.stackup={version:1,source:"Altium",drillPairs:[],layers:[["Top","Signal"],["Inner 1","Plane"],["Inner 2","Signal"],["Bottom","Signal"]]
    .flatMap(([key,type],k)=>[...k?[dielectric]:[],{key,type,name:key,material:"Copper",thickness:.035}])};
  board.sourceRuleLayers={"Inner 1":"Inner 2","Inner 2":null};
  board.sourceRules=["RULEKIND=Width|NAME=Layered|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=AnyNet|LAYERKIND=SameLayer|"+
    "MINLIMIT=5mil|PREFEREDWIDTH=6mil|MAXLIMIT=20mil|TOPLAYER_MINWIDTH=5mil|MIDLAYER1_MINWIDTH=4mil|MIDLAYER2_MINWIDTH=9mil|MIDLAYER3_MINWIDTH=15mil",
    "RULEKIND=RoutingLayers|NAME=Layers|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=AnyNet|LAYERKIND=SameLayer|"+
    "TOP LAYER_V5=TRUE|MID LAYER 1_V5=FALSE|MID LAYER 2_V5=TRUE|BOTTOM LAYER_V5=TRUE"];
  const before=board.sourceRules.map(line=>WaffleAltiumRuleConversion.fromAltium(line,board).rule);
  assert.deepEqual(before.map(r=>r.layers||r.excluded),[{Top:{widthMin:.127},"Inner 2":{widthMin:.1016}},["Inner 1","Inner 2"]]);
  const file=X.exportBoard(p,board),decoded=WaffleAltiumIO.read(file.name,file.bytes).documents[0];
  const [width,layers]=["Width","RoutingLayers"].map(kind=>decoded.sourceRules.find(line=>WaffleAltiumRules.describe(line).kind===kind));
  assert.match(width,/\|MIDLAYER2_MINWIDTH=4mil\|MIDLAYER3_MINWIDTH=15mil/,"MID1 moves to MID2, the dropped MID2 frees no number, MID3 stays");
  assert.doesNotMatch(width,/MIDLAYER1_|9mil/);
  assert.match(layers,/\|MID LAYER 2_V5=FALSE\|BOTTOM/);
  assert.deepEqual(decoded.sourceRules.map(line=>{const r=WaffleAltiumRuleConversion.fromAltium(line,decoded).rule;return r.layers||r.excluded;}),before.map(r=>r.layers||r.excluded));
}

// The board's layer fields hold one dielectric between two copper layers and one solder mask a side. Several
// dielectrics become one as Altium writes them, an adhesive counted, and the notes name them. A mask stays on its side.
{
  const p=A.project("Stack"),board=p.documents.find(d=>d.kind==="pcb"),copper=key=>({key,type:"Signal",name:key,material:"Copper",thickness:.035});
  const diel=(name,thickness,dk,dielectric,material="FR-4")=>({type:"Dielectric",name,material,thickness,dielectric,dk}),mask={type:"Solder Mask",name:"Mask",material:"Green",thickness:.03,dk:3.8};
  const write=layers=>{board.stackup={version:1,drillPairs:[],layers};const out=X.exportBoard(p,board);
    return {notes:out.diagnostics,layers:WaffleAltiumIO.read(out.name,out.bytes).documents[0].stackup.layers.filter(l=>l.type!=="Overlay").map(l=>[l.type,l.material,l.dielectric,+l.thickness.toFixed(4),l.dk&&+l.dk.toFixed(3)])};};
  const several=write([copper("Top"),diel("P1",.1,3,"Prepreg"),diel("C1",.4,4.6,"Core"),copper("Inner 1"),diel("P2",.1,4,"Prepreg"),{type:"Adhesive",name:"Bond",material:"Acrylic",thickness:.05,dk:3},copper("Bottom"),mask]);
  assert.deepEqual(several.layers,[["Solder Mask","Solder Resist",undefined,0,3.5],["Signal","Copper",undefined,.035,undefined],["Dielectric","FR-4","Core",.5,4.157],["Signal","Copper",undefined,.035,undefined],
    ["Dielectric","Composite dielectric","Core",.15,3.6],["Signal","Copper",undefined,.035,undefined],["Solder Mask","Green",undefined,.03,3.8]]);
  assert.ok(several.notes.includes("The 2 dielectrics between Top and Inner 1 are written as one of the same height and capacitance (P1 0.1 mm, Dk 3; C1 0.4 mm, Dk 4.6 as 0.5 mm, Dk 4.157)."),several.notes.join("\n"));
  const plain=write([mask,copper("Top"),diel("P",.2,4.2,"Prepreg"),copper("Bottom"),mask]);
  assert.deepEqual(plain.layers.map(l=>l.slice(3)),[[.03,3.8],[.035,undefined],[.2,4.2],[.035,undefined],[.03,3.8]]);
  assert.ok(!plain.notes.some(n=>/dielectric/i.test(n)));
}

// Retained polygon, pad and layer classes are written back, so a rule scoped to one still has its class.
{
  const p=A.project("Kept classes"),board=p.documents.find(d=>d.kind==="pcb");
  board.sourceClasses=["RECORD=Class|NAME=Outer GND|KIND=7|SUPERCLASS=FALSE|M0=GND_L01_P000|M1=GND_L04_P001|UNIQUEID=ABCDEFGH",
    "RECORD=Class|NAME=Test pads|KIND=3|SUPERCLASS=FALSE|M0=U1-1|UNIQUEID=BCDEFGHI","RECORD=Class|NAME=Signal Layers|KIND=4|SUPERCLASS=TRUE|UNIQUEID=CDEFGHIJ",
    "RECORD=Class|NAME=Power|KIND=0|SUPERCLASS=FALSE|M0=GND|UNIQUEID=DEFGHIJK"];
  board.sourceRules=["RULEKIND=PolygonConnect|NAME=Outer connect|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=InPolygonClass('Outer GND')|SCOPE2EXPRESSION=All|"+
    "NETSCOPE=AnyNet|LAYERKIND=SameLayer|CONNECTSTYLE=Direct|AIRGAPWIDTH=10mil|RELIEFCONDUCTORWIDTH=10mil|RELIEFENTRIES=4|POLYGONRELIEFANGLE=90 Degree"];
  const file=X.exportBoard(p,board),decoded=WaffleAltiumIO.read(file.name,file.bytes).documents[0];
  const kept=line=>(decoded.sourceClasses||[]).filter(l=>l.includes("|NAME="+line+"|"));
  assert.match(kept("Outer GND")[0]||"",/\|KIND=7\|SUPERCLASS=FALSE\|M0=GND_L01_P000\|M1=GND_L04_P001\|UNIQUEID=ABCDEFGH/);
  assert.match(kept("Test pads")[0]||"",/\|KIND=3\|.*\|M0=U1-1\|/);
  assert.equal(kept("Signal Layers").length,1);
  assert.ok(kept("Power").length<=1,"a net class is written once");
  const report=b=>WaffleAltiumRuleConversion.sourceReport(b.sourceRules,b).map(r=>[r.name,r.status,r.reason]);
  assert.deepEqual(report(decoded),report(board));
  // Component classes are written in name order with their members in designator order, wherever they came from.
  board.componentClasses={Zeta:["U10","U2"],Alpha:["R1"]};
  const kinds=[...X.exportBoard(p,board).content.matchAll(/\|RECORD=Class\|NAME=([^|]*)\|KIND=1\|[^\r\n]*/g)];
  assert.deepEqual(kinds.map(m=>[m[1],...[...m[0].matchAll(/\|M\d+=([^|]*)/g)].map(x=>x[1])]),[["Alpha","R1"],["Zeta","U2","U10"]]);
}

// Pin swap groups: SWAPIDPIN carries swapGroup / pinGroup, never pin designators, and is omitted on unswappable pins.
{
  const p = A.project("Pin swap groups"), sheet = p.documents.find(d => d.kind === "schematic");
  const def = {
    id: "swap-ic", name: "SwapIC",
    symbol: {
      shapes: [{kind: "path", style: "body", closed: true, points: [[0, -5], [10, -5], [10, 20], [0, 20]]}],
      pins: [
        {number: "1", name: "D0", x: 0, y: 0, electrical: 3, swapGroup: "DQ"},
        {number: "2", name: "D1", x: 0, y: 2.54, electrical: 3, swapGroup: "DQ"},
        {number: "3", name: "GPIOA", x: 0, y: 5.08, electrical: 1, pinGroup: "IO"},
        {number: "4", name: "GPIOB", x: 0, y: 7.62, electrical: 2, pinGroup: "IO"},
        {number: "5", name: "VCC", x: 10, y: 0, electrical: 7},
        {number: "6", name: "GND", x: 10, y: 2.54, electrical: 7, swapGroup: "   \t "},
        {number: "7", name: "NC0", x: 10, y: 5.08, electrical: 4, swapGroup: "0"},
        {number: "8", name: "CTL", x: 10, y: 7.62, electrical: 4, swapGroup: "\x01\x02"}
      ]
    }
  };
  p.library.push(def);
  sheet.items.push({id: "u1", kind: "part", def: def.id, ref: "U1", value: "SwapIC", x: 20, y: 20, angle: 0});
  const exported = X.exportProject(p), schOut = X.exportSchematic(p, sheet);
  const pinLines = schOut.content.split("\r\n").filter(l => /^\|RECORD=2\|/.test(l));
  assert.equal(pinLines.length, 8);
  for (const n of ["1", "2"]) {
    const line = pinLines.find(l => l.includes("|DESIGNATOR=" + n));
    assert.ok(line && /\|SWAPIDPIN=DQ(\||$)/.test(line), "pin " + n + " emits SWAPIDPIN=DQ");
    assert.doesNotMatch(line, new RegExp("\\|SWAPIDPIN=" + n + "(\\||$)"));
  }
  for (const n of ["3", "4"]) {
    const line = pinLines.find(l => l.includes("|DESIGNATOR=" + n));
    assert.ok(line && /\|SWAPIDPIN=IO(\||$)/.test(line), "pin " + n + " emits SWAPIDPIN=IO");
    assert.doesNotMatch(line, new RegExp("\\|SWAPIDPIN=" + n + "(\\||$)"));
  }
  for (const n of ["5", "6", "7", "8"]) {
    const line = pinLines.find(l => l.includes("|DESIGNATOR=" + n));
    assert.ok(line && !line.includes("SWAPIDPIN="), "unswappable pin " + n + " omits SWAPIDPIN");
  }
  const {project: back} = reimport(exported);
  compareSheet(sheet, defsOf(p), schOut, back.documents.find(d => d.kind === "schematic"), defsOf(back), "swapGroup round trip");
  const direct = WaffleSCH.read("Swap.SchDoc", null, schOut.content);
  for (const pins of [back.library[0].symbol.pins, direct.library[0].symbol.pins]) {
    const byNum = Object.fromEntries(pins.map(pin => [pin.number, pin]));
    assert.equal(byNum["1"].swapGroup, "DQ");
    assert.equal(byNum["2"].swapGroup, "DQ");
    assert.equal(byNum["3"].swapGroup, "IO");
    assert.equal(byNum["4"].swapGroup, "IO");
    assert.equal(byNum["5"].swapGroup, undefined);
    assert.equal(byNum["6"].swapGroup, undefined);
    assert.equal(byNum["7"].swapGroup, undefined);
    assert.equal(byNum["8"].swapGroup, undefined);
  }
  // Altium SWAPIDPIN=0 is a non-swappable sentinel: import drops it and export omits it.
  const zeroDoc = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial",
    "|RECORD=1|LIBREFERENCE=Buck|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=4|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=100|NAME=VIN|DESIGNATOR=1|SWAPIDPIN=0",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=80|NAME=GND|DESIGNATOR=2|SWAPIDPIN=0"
  ].join("\r\n");
  const zeroRead = WaffleSCH.read("ZeroSwap.SchDoc", null, zeroDoc);
  assert.ok(zeroRead.library[0].symbol.pins.every(pin => pin.swapGroup === undefined), "SWAPIDPIN=0 imports without swapGroup");
  const zeroProj = A.project("ZeroSwap"); zeroProj.documents = zeroRead.documents; zeroProj.library = zeroRead.library;
  const zeroOut = X.exportSchematic(zeroProj, zeroRead.documents[0]);
  assert.ok(zeroOut.content.split("\r\n").filter(l => /^\|RECORD=2\|/.test(l)).every(l => !l.includes("SWAPIDPIN=")), "re-export of SWAPIDPIN=0 omits SWAPIDPIN");
  console.log("PASS Altium SWAPIDPIN export and swapGroup import round trip");
}

// xSignal pinPairFields passes def and project.signals to WaffleSignals.series (SeriesPins / store.series).
{
  const ic = {id: "xs-ic", name: "IC", prefix: "U", symbol: {pins: [{number: "1", name: "P1", at: [0, 0]}]}, footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}]}};
  const choke = {id: "xs-choke", name: "Choke", prefix: "L", parameters: {SeriesPins: "1-2,3-4"},
    symbol: {pins: [1, 2, 3, 4].map(n => ({number: String(n), name: "P" + n, at: [0, n * 2.54]}))},
    footprint: {pads: [1, 2, 3, 4].map(n => ({number: String(n), x: n * 2, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}))}};
  const p = A.project("xSignalSeriesPins", [ic, choke]);
  const board = p.documents.find(d => d.kind === "pcb");
  board.items.push(
    {id: "u1", kind: "part", def: ic.id, ref: "U1", x: 5, y: 10, pinNets: {"1": "NET_A"}},
    {id: "l1", kind: "part", def: choke.id, ref: "L1", x: 15, y: 10, pinNets: {"1": "OTHER_1", "2": "OTHER_2", "3": "NET_A", "4": "NET_B"}},
    {id: "u2", kind: "part", def: ic.id, ref: "U2", x: 25, y: 10, pinNets: {"1": "NET_B"}}
  );
  WaffleSignals.applyClasses(p, board, {xSignals: [{name: "XS_CH34", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["L1"]}]});
  const out = X.exportBoard(p, board);
  assert.match(out.content, /PINPAIRNAME0=XS_CH34\|[^\r\n]*PINPAIRPINS0=U1-1,L1-3,L1-4,U2-1/, "exports paired SeriesPins 3-4 for NET_A -> NET_B");

  // Reversed through order [R5, R4] walks by net rather than dropping R5.
  const r2 = {id: "xs-r2", name: "R2", prefix: "R",
    symbol: {pins: [1, 2].map(n => ({number: String(n), name: String(n), at: [0, n * 2.54]}))},
    footprint: {pads: [1, 2].map(n => ({number: String(n), x: n * 2, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}))}};
  const p2 = A.project("xSignalReversedThrough", [ic, r2]);
  const b2 = p2.documents.find(d => d.kind === "pcb");
  b2.items.push(
    {id: "u1", kind: "part", def: ic.id, ref: "U1", x: 5, y: 10, pinNets: {"1": "N1"}},
    {id: "r4", kind: "part", def: r2.id, ref: "R4", x: 10, y: 10, pinNets: {"1": "N1", "2": "N2"}},
    {id: "r5", kind: "part", def: r2.id, ref: "R5", x: 15, y: 10, pinNets: {"1": "N2", "2": "N3"}},
    {id: "u2", kind: "part", def: ic.id, ref: "U2", x: 25, y: 10, pinNets: {"1": "N3"}}
  );
  WaffleSignals.applyClasses(p2, b2, {xSignals: [{name: "XS_REV", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["R5", "R4"]}]});
  const out2 = X.exportBoard(p2, b2);
  assert.match(out2.content, /PINPAIRNAME0=XS_REV\|[^\r\n]*PINPAIRPINS0=U1-1,R4-1,R4-2,R5-1,R5-2,U2-1/, "walks reversed through parts by net");

  // Missing pinNets on a SeriesPins through part does not crash; unconnected/dead-end pair is skipped in favor of connected pair;
  // two independent elements of the same RN package both appear in PINPAIRPINS.
  const rn8 = {id: "xs-rn8", name: "RN8", prefix: "RN",
    symbol: {pins: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({number: String(n), name: String(n), at: [0, n * 2.54]}))},
    footprint: {pads: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({number: String(n), x: n * 2, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}))}};
  const p3 = A.project("xSignalEdgeCases", [ic, choke, rn8]);
  const b3 = p3.documents.find(d => d.kind === "pcb");
  b3.items.push(
    {id: "u1", kind: "part", def: ic.id, ref: "U1", x: 5, y: 10, pinNets: {"1": "N1"}},
    {id: "l-nopn", kind: "part", def: choke.id, ref: "L0", x: 10, y: 10},
    {id: "l-half", kind: "part", def: choke.id, ref: "L1", x: 15, y: 10, pinNets: {"1": "N1", "3": "N1", "4": "N2"}},
    {id: "u2", kind: "part", def: ic.id, ref: "U2", x: 25, y: 10, pinNets: {"1": "N2"}},
    {id: "u3", kind: "part", def: ic.id, ref: "U3", x: 5, y: 20, pinNets: {"1": "M1"}},
    {id: "rn1", kind: "part", def: rn8.id, ref: "RN1", x: 15, y: 20, pinNets: {"1": "M1", "8": "MID", "2": "MID", "7": "M2", "3": "M1", "6": "DEAD"}},
    {id: "u4", kind: "part", def: ic.id, ref: "U4", x: 25, y: 20, pinNets: {"1": "M2"}}
  );
  WaffleSignals.applyClasses(p3, b3, {xSignals: [
    {name: "XS_NOPN", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["L0", "L1"]},
    {name: "XS_MULTI_RN", from: {ref: "U3", pin: "1"}, to: {ref: "U4", pin: "1"}, through: ["RN1"]}
  ]});
  const out3 = X.exportBoard(p3, b3);
  assert.match(out3.content, /PINPAIRNAME0=XS_MULTI_RN\|[^\r\n]*PINPAIRPINS0=U3-1,RN1-1,RN1-8,RN1-2,RN1-7,U4-1/, "walks branched and multi-crossing RN elements to destination net");
  assert.match(out3.content, /PINPAIRNAME1=XS_NOPN\|[^\r\n]*PINPAIRPINS1=U1-1,L1-3,L1-4,U2-1/, "skips missing pinNets and unconnected dead-end pair");
  console.log("PASS Altium xSignal export passes def and project.signals to WaffleSignals.series and walks through by net");
}

// ------------------------------------------------------------------ plane pours made in Waffle
// Each layer with plane pours exports as an internal plane. Two layers that carry one number (a copied
// pour, a layer change) are told apart in stack order, with a note; the board edge clearance the
// layer's plane pours set is the plane's pullback, left out when none sets one; notes name a plane
// layer that also holds signal copper and plane pours whose clearances differ.
{
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), PP = WafflePolygonPour;
  const plane = (id, layer, net, extra) => PP.make(board.outline.map(p => [...p]), {id, net, layer, powerPlane: {sourceLayer: "PLANE1"}, ...extra});
  board.items.push(plane("upper", "Inner 1", "GND", {boardClearance: .508}), plane("upper2", "Inner 1", "GND", {boardClearance: .3, pourIndex: 1}),
    plane("lower", "Inner 2", "VDD"), {id: "inner-track", kind: "track", layer: "Inner 2", net: "VDD", width: .2, points: [[5, 5], [8, 5]]});
  A.validate(project);
  const out = X.exportBoard(project, board), fields = out.content.split("\r\n").find(l => l.startsWith("|RECORD=Board|"));
  assert.match(fields, /\|LAYER39NAME=[^|]*\|LAYER39NEXT=40\|LAYER39PREV=1\|/, "Inner 1, first in the stack, keeps PLANE1");
  assert.match(fields, /\|LAYER40NAME=[^|]*\|LAYER40NEXT=32\|LAYER40PREV=39\|/, "Inner 2 takes the free PLANE2");
  assert.match(fields, /\|PLANE1PULLBACK=20mil\|/, "the largest edge clearance its pours set is the pullback");
  assert.doesNotMatch(fields, /PLANE2PULLBACK/, "no pullback where no pour sets an edge clearance");
  const polys = out.content.split("\r\n").filter(l => l.startsWith("|RECORD=Polygon|"));
  assert.equal(polys.filter(l => /\|LAYER=PLANE1\|POLYGONTYPE=Split Plane\|/.test(l)).length, 2);
  assert.equal(polys.filter(l => /\|LAYER=PLANE2\|POLYGONTYPE=Split Plane\|/.test(l)).length, 1);
  const notes = out.diagnostics.join("\n");
  assert.match(notes, /Internal plane PLANE1 is set on more than one layer: Inner 2 exports as PLANE2\./);
  assert.match(notes, /The plane pours on Inner 1 have different board edge clearances \(0\.3 mm, 0\.508 mm\)/);
  assert.match(notes, /Inner 2 is internal plane PLANE2 but also holds 1 track/);
  assert.doesNotMatch(notes, /Inner 1 is internal plane/);
  const {project: p2} = reimport(X.exportProject(project)), b2 = p2.documents.find(d => d.kind === "pcb");
  const planes = b2.items.filter(i => i.powerPlane).map(i => [i.layer, i.net, i.powerPlane.sourceLayer, i.boardClearance ?? null]).sort();
  assert.deepEqual(planes, [["Inner 1", "GND", "PLANE1", .508], ["Inner 1", "GND", "PLANE1", .508], ["Inner 2", "VDD", "PLANE2", null]], "numbers and pullback come back");
  assert.deepEqual(b2.stackup.layers.filter(l => /Signal|Plane/.test(l.type)).map(l => l.type), ["Signal", "Plane", "Plane", "Signal"]);
  // A board imported before pullbacks were read (no boardClearance on its planes) re-exports without one.
  const qfn = WafflePCB.read("PlanesQfn.PcbDoc", null, fs.readFileSync(path.join(__dirname, "../fixtures/altium/planes-qfn/PlanesQfn.PcbDoc"), "utf8"));
  const qp = A.project("Planes"); qp.documents = qfn.documents; qp.library = qfn.library || [];
  assert.ok(qfn.documents[0].items.some(i => i.powerPlane && i.boardClearance === undefined));
  assert.doesNotMatch(X.exportBoard(qp, qfn.documents[0]).content, /PULLBACK/, "no pullback field without an edge clearance");
  console.log("PASS Altium export of plane pours: plane numbers, pullback and notes");
}

// With stable ids (altium-ids.js), as the app imports: the PiDP-11 board file is a fixed point, exporting the
// re-import writes it again byte for byte. Its parts keep the source's SOURCEUNIQUEID, which names their symbols'
// UNIQUEID in the sheet; the 18 silkscreen regions of union 8 keep their union; a silkscreen fill's hole meets its
// contour where it did, so no vertex is added.
{
  require(require("../support/app-source-paths.cjs").appFile("altium-ids"));
  const DIR = path.join(__dirname, "../fixtures/altium/pidp11-io-expander"), field = (line, k) => new RegExp("\\|" + k + "=([^|]*)").exec(line)?.[1];
  const p = A.project("PiDP-11 I/O Expander"); p.documents = []; p.library = [];
  for (const name of ["PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]) {
    const r = WaffleAltiumIO.read(name, new Uint8Array(fs.readFileSync(path.join(DIR, name))));
    p.documents.push(...r.documents); p.library.push(...(r.library || []));
  }
  A.validate(p);
  const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
  const out = X.exportBoard(p, pcb), {project: p2} = reimport({files: [out, X.exportSchematic(p, sch)]}), back = p2.documents.find(d => d.kind === "pcb");
  assert.equal(X.exportBoard(p2, back).content, out.content, "a re-export of the re-import is the same board file");
  const sourceIds = out.content.split("\r\n").filter(l => l.startsWith("|RECORD=Component|")).map(l => field(l, "SOURCEUNIQUEID")).sort();
  assert.deepEqual(sourceIds, pcb.items.filter(i => i.kind === "part").map(i => i.altiumSourcePath).sort(), "the source's own SOURCEUNIQUEIDs");
  const symbols = X.exportSchematic(p, sch).content.split("\r\n").filter(l => /^\|RECORD=1\|/.test(l)).map(l => field(l, "UNIQUEID")).sort();
  assert.deepEqual(symbols, sourceIds.map(id => id.split("\\").pop()).sort(), "each symbol's UNIQUEID is its part's SOURCEUNIQUEID");
  const unions = d => d.items.filter(i => i.unionId).map(i => i.kind + " " + i.unionId).sort();
  assert.equal(unions(pcb).length, 18);
  assert.deepEqual(unions(back), unions(pcb), "union members and their union come back");
  const fills = d => d.items.filter(i => i.kind === "graphic" && i.fill && i.regionShape?.cutouts?.length).map(i => i.points.length).sort();
  assert.ok(fills(pcb).length > 0);
  assert.deepEqual(fills(back), fills(pcb), "filled shapes with holes keep their vertices");
  // A project saved before parts kept altiumSourcePath (0.8.5), or a part that has a source path but now has another link:
  // the board and sheet ids are made from the part's link again, so each board part still names its symbol.
  const old = JSON.parse(JSON.stringify(p)), oldParts = old.documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "part");
  oldParts.forEach((i, n) => { if (n) delete i.altiumSourcePath; else i.link = "relinked"; });
  const oldIds = X.exportBoard(old, old.documents.find(d => d.kind === "pcb")).content.split("\r\n").filter(l => l.startsWith("|RECORD=Component|")).map(l => field(l, "SOURCEUNIQUEID"));
  const oldSymbols = new Set(X.exportSchematic(old, old.documents.find(d => d.kind === "schematic")).content.split("\r\n").filter(l => /^\|RECORD=1\|/.test(l)).map(l => field(l, "UNIQUEID")));
  assert.equal(oldIds.length, oldParts.length);
  for (const id of oldIds) {
    assert.match(id, /^\\[A-Z]{8}$/, "a part without its source path gets an id made from its link");
    assert.ok(!sourceIds.includes(id), "no source path is written for it");
  }
  assert.equal(oldIds.filter(id => oldSymbols.has(id.slice(1))).length, oldParts.length - 1, "each such part names its symbol; the relinked part's symbol is gone");
  console.log("PASS Altium ASCII board fixed point of the PiDP-11 fixture with stable ids: source ids, unions, fill holes; older saves fall back");
}

// ------------------------------------------------------------------ schematic records read back
// What Waffle reads from an Altium sheet comes back when the sheet is exported and read again: a
// component's Comment, Value and empty parameter, its type, its simulation model with its pin map,
// the part a gate of a multi-part component shows, a shown pin whose end a hidden pin shares, the
// harness types of a port and a sheet entry, a No ERC marker's symbol and a note.
{
  const source = [
    "|RECORD=31|FontIdCount=1|Size1=10|FontName1=Times New Roman|SystemFont=1",
    "|RECORD=1|LibReference=MEZZ|Location.X=100|Location.Y=100|PartCount=3|CurrentPartId=2|ComponentKind=4",
    "|RECORD=2|OwnerIndex=1|OwnerPartId=2|PinConglomerate=28|PinLength=0|Location.X=320|Location.Y=300|Name=VCC|Designator=9",
    "|RECORD=2|OwnerIndex=1|OwnerPartId=2|PinConglomerate=24|PinLength=20|Location.X=300|Location.Y=300|Name=A|Designator=1",
    "|RECORD=34|OwnerIndex=1|Location.X=100|Location.Y=120|Text=HA|Name=Designator",
    "|RECORD=41|OwnerIndex=1|Location.X=100|Location.Y=90|Text=100P MEZZ|Name=Comment|IsHidden=T",
    "|RECORD=41|OwnerIndex=1|Location.X=100|Location.Y=80|Text=*|Name=Value",
    "|RECORD=41|OwnerIndex=1|Location.X=100|Location.Y=80|Name=Tolerance|IsHidden=T",
    "|RECORD=44|OwnerIndex=1",
    "|RECORD=45|OwnerIndex=8|ModelName=RES|ModelType=SIM|IsCurrent=T|DataFileCount=1|ModelDataFileEntity0=RES|ModelDataFileKind0=MDL",
    "|RECORD=46|OwnerIndex=9",
    "|RECORD=47|OwnerIndex=10|DesIntf=1|DesImpCount=1|DesImp0=2",
    "|RECORD=48|OwnerIndex=9",
    "|RECORD=41|OwnerIndex=12|Name=Value|Text=1k",
    "|RECORD=18|Name=USB|HarnessType=USB|Location.X=500|Location.Y=300|Width=40|Style=3",
    "|RECORD=15|Location.X=600|Location.Y=500|XSize=100|YSize=100",
    "|RECORD=16|OwnerIndex=15|Side=0|DistanceFromTop=2|Name=USB|HarnessType=USB",
    "|RECORD=32|OwnerIndex=15|Location.X=600|Location.Y=510|Text=Child",
    "|RECORD=33|OwnerIndex=15|Location.X=600|Location.Y=390|Text=Child.SchDoc",
    "|RECORD=22|Location.X=700|Location.Y=300|Color=255|Symbol=Thin Cross|IsActive=T|SuppressAll=F|ConnectionPairsToSuppress=PNI_UNC",
    "|RECORD=209|Location.X=100|Location.Y=600|Corner.X=300|Corner.Y=500|Text=Check the mezzanine height"].join("\n");
  const rows = [], add = (kind, status, src, reason) => rows.push({status, object: src.object, reason});
  const read = WaffleSCH.read("Records.SchDoc", null, source, {fidelity: {add, track: (kind, status, src, object, reason) => add(kind, status, src, reason), produced() {}, note() {}}});
  assert.deepEqual(rows.find(r => r.object === "ASCII record#19"), {status: "approximated", object: "ASCII record#19", reason: "No ERC limited to PNI_UNC suppresses every check."},
    "a No ERC limited to some connections is reported");
  const project = A.project("Records");
  project.documents = read.documents; project.library = read.library;
  const out = X.exportSchematic(project, read.documents[0]), back = WaffleAltiumIO.read("Records.SchDoc", out.bytes);
  assert.match(out.content, /\|RECORD=2\|[^\r\n]*\|PINLENGTH=20\|[^\r\n]*\|DESIGNATOR=1\r\n/, "the hidden pin leaves the shown pin its lead");
  for (const [label, d] of [["read", read], ["read again", back]]) {
    const part = d.documents[0].items.find(i => i.kind === "part"), def = d.library.find(x => x.id === part.def), items = d.documents[0].items;
    assert.equal(part.value, "*", label);
    assert.deepEqual({...def.parameters}, {Comment: "100P MEZZ", Value: "*", Tolerance: ""}, label + ": Comment, Value and the empty parameter");
    assert.equal(part.schPaint.designatorUnit, 2, label + ": the gate shows part B");
    assert.equal(def.componentKind, "netTieNoBom", label);
    assert.deepEqual(def.models, [{type: "SIM", name: "RES", current: true, dataFiles: [{entity: "RES", kind: "MDL"}], pinMap: {"1": ["2"]}, parameters: {Value: "1k"}}], label);
    assert.deepEqual(def.symbol.pins.map(p => [p.number, p.hidden]), [["9", true], ["1", false]], label);
    assert.equal(items.find(i => i.kind === "netlabel").harnessType, "USB", label + ": port");
    assert.equal(items.find(i => i.kind === "sheetsymbol").entries[0].harnessType, "USB", label + ": sheet entry");
    assert.equal(items.find(i => i.kind === "noerc").symbol, "thinCross", label);
    assert.equal(items.find(i => i.kind === "textframe").note, true, label);
  }
  // The type a part has of its own is written, and each type in the field Altium reads it from.
  const tie = project.library.find(d => d.id === project.documents[0].items.find(i => i.kind === "part").def);
  for (const [kind, fields] of [["standardNoBom", "|COMPONENTKIND=0|COMPONENTKINDVERSION2=5"], ["jumper", "|COMPONENTKIND=0|COMPONENTKINDVERSION3=6"], ["mechanical", "|COMPONENTKIND=1"]]) {
    const typed = Waffle.clone(project.documents[0]); typed.items.find(i => i.kind === "part").componentKind = kind;
    const sheet = X.exportSchematic({...project, documents: [typed], library: [{...tie, symbol: {...tie.symbol, netTie: false}}]}, typed);
    assert.ok(sheet.content.includes(fields + "\r\n"), kind); assert.equal(WaffleAltiumIO.read("Records.SchDoc", sheet.bytes).library[0].componentKind, kind);
  }
  console.log("PASS Altium schematic export writes back parameters, component type, models, gates, harness types, No ERC symbols and notes");

  // The board footprint names the current model, except the designator a board component without
  // a PATTERN is given on import: the schematic's footprint stays current then.
  const part = project.documents[0].items.find(i => i.kind === "part"), def = project.library.find(x => x.id === part.def);
  def.footprintName = "DF40";
  const board = {id: "board", kind: "pcb", name: "Records", items: [{id: "b1", kind: "part", def: "on-board", ref: part.ref, link: part.link, x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}}]};
  project.documents.push(board);
  const current = name => {
    project.library = [...project.library.filter(d => d.id !== "on-board"), {id: "on-board", name, footprint: {name, pads: [], shapes: []}}];
    return [...X.exportSchematic(project, project.documents[0]).content.matchAll(/\|RECORD=45\|[^\r\n]*MODELTYPE=PCBLIB[^\r\n]*/g)].map(m => [/MODELNAME=([^|]*)/.exec(m[0])[1], /ISCURRENT=T/.test(m[0])]);
  };
  assert.deepEqual(current(part.ref), [["DF40", true]], "a board footprint named after the designator is not a footprint");
  assert.deepEqual(current("DF40_L"), [["DF40_L", true], ["DF40", false]], "the board footprint is current");
  assert.deepEqual(current("df40"), [["DF40", true]], "a board footprint spelled in another case is the schematic's footprint");
}
// Styles, long wires, entry offsets, harnesses and changed text of a new sheet file.
{
  require("../../app/packages/schematic-authoring/sch-harness.js");
  const sheet = items => { const p = A.project("Styles"); p.documents[0].items = items; return p; };
  const write = p => X.exportSchematic(p, p.documents[0]);
  const read = out => WaffleSCH.read("Styles.SchDoc", null, out.content).documents[0].items;
  const lines = (out, type) => out.content.split("\r\n").filter(l => l.startsWith("|RECORD=" + type + "|"));
  const line = o => "|" + Object.entries(o).map(([k, v]) => k + "=" + v).join("|");
  const styled = WaffleSCH.read("Styles.SchDoc", null, [
    {RECORD:31, FONTIDCOUNT:2, SIZE1:10, FONTNAME1:"Arial", SIZE2:14, FONTNAME2:"Courier New", BOLD2:"T"},
    {RECORD:27, LOCATIONCOUNT:2, X1:100, Y1:500, X2:200, Y2:500, LINEWIDTH:2, COLOR:255},
    {RECORD:25, "LOCATION.X":150, "LOCATION.Y":500, TEXT:"N", COLOR:255, JUSTIFICATION:2, ORIENTATION:3, FONTID:2},
    {RECORD:4, "LOCATION.X":10, "LOCATION.Y":10, FONTID:2, TEXT:"T", COLOR:255, JUSTIFICATION:5, ORIENTATION:1},
    {RECORD:14, "LOCATION.X":10, "LOCATION.Y":10, "CORNER.X":50, "CORNER.Y":50, COLOR:255, AREACOLOR:65280, ISSOLID:"T", LINEWIDTH:2},
    {RECORD:18, STYLE:3, WIDTH:50, HEIGHT:10, "LOCATION.X":300, "LOCATION.Y":500, NAME:"P", IOTYPE:1, ALIGNMENT:2, COLOR:255, AREACOLOR:65280, TEXTCOLOR:16711680, FONTID:1},
    // What these leave out is 0: black.
    {RECORD:27, LOCATIONCOUNT:2, X1:100, Y1:600, X2:200, Y2:600, LINEWIDTH:1}, {RECORD:25, "LOCATION.X":150, "LOCATION.Y":600, TEXT:"B", FONTID:1}, {RECORD:29, "LOCATION.X":150, "LOCATION.Y":600},
    {RECORD:4, "LOCATION.X":10, "LOCATION.Y":90, FONTID:1, TEXT:"B"}, {RECORD:14, "LOCATION.X":60, "LOCATION.Y":10, "CORNER.X":90, "CORNER.Y":50, ISSOLID:"T", LINEWIDTH:1},
    {RECORD:22, "LOCATION.X":700, "LOCATION.Y":500, SYMBOL:"Thin Cross"}, {RECORD:209, "LOCATION.X":700, "LOCATION.Y":600, "CORNER.X":750, "CORNER.Y":650, TEXT:"R", FONTID:2, ISSOLID:"T", AREACOLOR:65280, COLOR:255, TEXTCOLOR:16777215, ALIGNMENT:1}
  ].map(line).join("\r\n"));
  const look = i => [i.kind, i.angle, i.fill, i.size, i.color, i.schPaint], items = styled.documents[0].items;
  assert.deepEqual([...items.slice(4, 9).map(i => i.schPaint.ink), items[8].schPaint.fill, items[9].color, items[10].fill], [...Array(7).fill("#000000"), "#00ff00"], "a colour that a record leaves out is black");
  assert.deepEqual(read(write(sheet(items))).map(look), items.map(look), "colours, line widths, fonts, turns and alignment are written back");
  const words = write(sheet([{id:"t", kind:"textframe", x:0, y:0, w:20, h:5, text:"Words", border:false}, {id:"b", kind:"textframe", x:0, y:9, w:20, h:5, text:"Words", size:3.048}]));
  assert.equal(write(sheet(read(words))).content, words.content, "a text frame has one font, with or without a size of its own");

  const points = Array.from({length:60}, (_, k) => [2.54 * k, (k & 1) * 2.54]), long = write(sheet([{id:"w", kind:"wire", points}]));
  assert.match(lines(long, 27)[0], /\|LOCATIONCOUNT=50\|.*\|EXTRALOCATIONCOUNT=10\|EX51=\d+\|/);
  assert.match(lines(long, 27)[1], /\|IGNOREONLOAD=T\|LOCATIONCOUNT=11\|/);
  assert.deepEqual(read(long).map(i => i.points.length), [60]);

  // 250 mil is 2 and 500000. An import from before sourceSheetVersion read it ten times too long, and keeps what its file said.
  const block = {id:"s", kind:"sheetsymbol", name:"S", file:"C.SchDoc", x:0, y:0, w:20, h:30, entries:[{id:"e", name:"E", side:"left", offset:6.35}]};
  const fraction = o => { const q = sheet([block]); Object.assign(q.documents[0], o); return /\|DISTANCEFROMTOP=2\|DISTANCEFROMTOP_FRAC1=(\d+)/.exec(lines(write(q), 16)[0])[1]; };
  assert.deepEqual([{}, {sourceName:"S.SchDoc", sourceSheetVersion:1}, {sourceName:"S.SchDoc"}].map(fraction), ["500000", "500000", "50000"]);
  // Written as Altium writes an entry; in the older way it has the mark by which the reader knows it. Each item tells
  // which it is, as a merge can bring items of two imports to one sheet.
  for (const [schSource, frac, mark] of [[undefined, "500000", false], [{record:1, role:"sheetsymbol", entries:1}, "500000", false], [{record:1, role:"sheetsymbol"}, "50000", true]]) {
    const q = sheet([{...block, ...(schSource ? {schSource} : {})}]); Object.assign(q.documents[0], {sourceName:"S.SchDoc", sourceSheetVersion:1});
    const out = write(q), [entry] = lines(out, 16);
    assert.deepEqual([/FRAC1=(\d+)/.exec(entry)[1], /\|ISNOTACCESIBLE=T/.test(entry), /\|TEXTFONTID=1(\||$)/.test(entry), /\|TEXTSTYLE=Full/.test(entry)], [frac, mark, true, !mark]);
    assert.ok(Math.abs(read(out)[0].entries[0].offset - 6.35) < 1e-6, "either way the entry stays in its place");
  }

  const harness = write(sheet([{id:"h", kind:"harnessconnector", x:25.4, y:-50.8, w:15.24, h:15.24, side:"left", offset:7.62, harnessType:"I2C", entries:[{id:"a", name:"SDA", side:"right", offset:2.54}]},
    {id:"l", kind:"signalharness", points:[[0, -43.18], [25.4, -43.18]]}]));
  const [box, end] = read(harness);
  assert.deepEqual([box.kind, box.side, box.offset, box.harnessType, box.entries.map(e => [e.name, e.side, e.offset]), end.kind],
    ["harnessconnector", "left", 7.62, "I2C", [["SDA", "right", 2.54]], "signalharness"]);
  assert.ok(nearP(end.points[1], [box.x, box.y + 7.62]), "the harness line still meets the connector");
  assert.match(harness.diagnostics.join(" "), /Signal harnesses are written/);
  // A connector without an offset of its own connects where Waffle draws its point.
  const plain = {id:"h", kind:"harnessconnector", x:25.4, y:-50.8, w:15.24, h:12.7, side:"left", harnessType:"I2C", entries:[]}, [back] = read(write(sheet([plain])));
  assert.equal(back.offset, WaffleSchHarness.pinOffset(plain));

  const note = /line break, a tab or a \| was changed/;
  assert.match(write(sheet([{id:"t", kind:"label", text:"A|B", x:0, y:0}])).diagnostics.join(" "), note);
  assert.doesNotMatch(write(sheet([{id:"t", kind:"label", text:"A=B", x:0, y:0}])).diagnostics.join(" "), note);
  console.log("PASS Altium schematic export writes back styles, long wires, entry offsets and harnesses, and says when it changed text");
}

// A text board's component parameters (ParamItem records) are read as a binary board's are.
{
  const rows = ["RECORD=Board|KIND=Protel_Advanced_PCB|VERSION=5.00", "RECORD=Component|ID=3|LAYER=TOP|X=100mil|Y=100mil|PATTERN=R|SOURCEDESIGNATOR=R1",
    "RECORD=ParamItem|PRIMITIVEINDEX=Component#3|NAME=Tolerance|VALUE=1%|ISIMPORTED=TRUE", "RECORD=ParamItem|PRIMITIVEINDEX=Component#9|NAME=Lost|VALUE=1|ISIMPORTED=TRUE"];
  const read = WafflePCB.read("Parameters.PcbDoc", null, rows.map(r => "|" + r).join("\r\n"));
  assert.deepEqual({...read.library[0].parameters}, {Tolerance: "1%"});
  assert.ok(read.notes.some(n => /Omitted paramitem/.test(n)), "a parameter without its component is noted");
}
// The writer keeps a part's parameters, kind and layer, and two nets that differ only in what the format cannot hold stay two.
{
  const project = A.project("Names"), board = project.documents.find(d => d.kind === "pcb");
  project.library.push({id: "r", name: "R", prefix: "R", value: "", parameters: {Tolerance: "1%", Empty: ""}, footprint: {name: "R", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}});
  board.items.push({id: "r1", kind: "part", def: "r", ref: "R1", value: "1k", x: 10, y: 10, angle: 0, layer: "Mechanical 5", pinNets: {"1": "A|B"}, componentKind: "standardNoBom"},
    ...["A|B", "A\u00a6B", " A\u00a6B"].map((net, k) => ({id: "t" + k, kind: "track", layer: "Top", net, width: .2, points: [[1, 1 + k], [5, 1 + k]]})));
  R.store(board, project, {...R.create(), netClasses: {Pair: ["A|B", "A\u00a6B"]}});
  const file = X.exportBoard(project, board), back = WaffleAltiumIO.read(file.name, file.bytes), doc = back.documents[0], part = doc.items.find(i => i.kind === "part");
  assert.deepEqual({...back.library[0].parameters}, {Tolerance: "1%", Empty: ""});
  assert.equal(part.layer, "Mechanical 5"); assert.equal(part.componentKind, "standardNoBom");
  const nets = doc.items.filter(i => i.kind === "track").map(i => i.net);
  assert.deepEqual(nets, ["A\u00a6B_3", "A\u00a6B", "A\u00a6B_2"]);
  assert.equal(part.pinNets["1"], nets[0]);
  const pair = file.content.split(/\r?\n/).find(l => /RECORD=Class\|NAME=Pair\|/.test(l));
  assert.ok(pair.includes("|M0=" + nets[0] + "|M1=" + nets[1] + "|"), pair);
  assert.ok(file.diagnostics.some(n => n.includes('"A|B" as "' + nets[0] + '"')));
}

// Altium does not tell capital from small letters in net names. Two nets that differ only there stay two in a new file:
// one gets another name, the same on the sheets and the board. Names that must stay as they are are named in the notes.
{
  const p = A.project("Case"), [top, board] = p.documents, child = {...structuredClone(top), id: "child", name: "Child", items: []};
  const pin = (id, x, y, ref) => ({id, kind: "part", def: "tp", ref, x, y, angle: 0});
  p.library = [{id: "tp", name: "TP", prefix: "TP", symbol: {shapes: [], pins: [{x: 0, y: 0, name: "1", number: "1"}]}}];
  const wire = (id, y, text, extra = {}) => [{id: id + "w", kind: "wire", points: [[0, y], [20, y]]}, {id: id + "n", kind: "netlabel", x: 5, y, text, ...extra}, pin(id + "p", 0, y, id)];
  top.items = [...wire("TP1", 0, "RST"), ...wire("TP2", 10, "rst"), ...wire("TP3", 20, "Clk"), ...wire("TP4", 30, "Clk"),
    {id: "s", kind: "sheetsymbol", name: "S", file: "Child.SchDoc", x: 20, y: 0, w: 20, h: 30, entries: [{id: "e", name: "rst", side: "left", offset: 10}]}];
  child.items = [...wire("TP5", 0, "rst", {kind: "port", io: "input"}), ...wire("TP6", 10, "Local")];
  board.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  board.items = ["RST", "rst", "Clk"].map((net, k) => ({id: "t" + k, kind: "track", layer: "Top", net, width: .2, points: [[1, 1 + k], [5, 1 + k]]}));
  p.documents = [top, child, board];
  const rules = R.create(), rule = (name, scope) => ({...rules.list.find(r => r.type === "width"), id: name, name, priority: 1, scope});
  rules.netClasses = {Reset: ["RST", "rst"]};
  rules.list.push(rule("One", WaffleDesignQueryRecord.selector("net", "rst")));
  R.store(board, p, rules);
  p.rules.list.push({id: "scope", type: "ercNetScope", scope: {languageVersion: 1, source: "object"}, netScope: "hierarchical"});
  board.sourceRules = ["RECORD=Rule|RULEKIND=PlaneClearance|NAME=Kept|SCOPE1EXPRESSION=InNet('rst')|SCOPE2EXPRESSION=All|PRIORITY=1"];
  const before = JSON.stringify(p), lines = (f, type) => f.content.split("\r\n").filter(l => l.startsWith("|RECORD=" + type + "|")), value = (l, key) => new RegExp("\\|" + key + "=([^|]*)").exec(l)?.[1];
  const files = X.exportProject(p), [, sheet, sub, pcb] = files.files, names = (f, type, key = "TEXT") => lines(f, type).map(l => value(l, key));
  assert.equal(JSON.stringify(p), before, "the project keeps its names");
  assert.deepEqual([names(sheet, 25), names(sheet, 16, "NAME"), names(sub, 18, "NAME"), names(sub, 25)], [["RST", "rst_2", "Clk", "Clk"], ["rst_2"], ["rst_2"], ["Local"]]);
  assert.deepEqual(names(pcb, "Net", "NAME"), ["Clk", "RST", "rst_2"]);
  assert.match(pcb.content, /RECORD=Class\|NAME=Reset\|[^\r]*\|M0=RST\|M1=rst_2\|/);
  // A rule keeps the nets it named. Altium's own rule named both.
  const scope = name => value(lines(pcb, "DXPRule").find(l => value(l, "NAME") === name), "SCOPE1EXPRESSION");
  assert.deepEqual(["One", "Kept"].map(scope), ["InNet('rst_2')", "(InNet('RST') Or InNet('rst_2'))"]);
  for (const d of p.documents) assert.ok(files.diagnostics.some(n => n.startsWith(d.name + ": ") && n.includes('"rst" as "rst_2"')), files.diagnostics.join("\n"));
  // A sheet or a board alone gets the names it has in the whole project.
  assert.deepEqual([X.exportSchematic(p, child).content, X.exportBoard(p, board).content], [sub.content, pcb.content]);

  // The members of a bus keep their names, so the other net gets one; two buses cannot be told apart.
  top.items = [...wire("TP1", 0, "D0"), ...wire("TP2", 10, "d0"), {id: "b", kind: "bus", points: [[0, 40], [20, 40]]}, {id: "bn", kind: "netlabel", x: 5, y: 40, text: "d[0..1]"}];
  p.documents = [top];
  let out = X.exportSchematic(p, top);
  assert.deepEqual(names(out, 25), ["D0_2", "d0", "d[0..1]"]);
  top.items.push({id: "c", kind: "bus", points: [[0, 50], [20, 50]]}, {id: "cn", kind: "netlabel", x: 5, y: 50, text: "D[0..1]"});
  out = X.exportSchematic(p, top);
  assert.deepEqual(names(out, 25), ["D0", "d0", "d[0..1]", "D[0..1]"]);
  assert.ok(out.diagnostics.some(n => /joins/.test(n) && n.includes("D0 and d0")), out.diagnostics.join("\n"));
  top.items.push(...wire("TP3", 60, "RST"), ...wire("TP4", 70, "rst"));
  out = X.exportSchematic(p, top);
  assert.ok(names(out, 25).includes("rst_2") && out.diagnostics.some(n => /joins/.test(n) && n.includes("D0 and d0")), "a pair that stays is named beside one that does not");

  // The nets of a differential pair keep their ends and get one number, also where only one of them needs it.
  top.items = ["USB_P", "USB_N", "usb_P", "usb_N", "usb_2_N", "CK+", "ck+", "ck-"].flatMap((net, k) => wire("TP" + (k + 1), 10 * k, net));
  assert.deepEqual(names(X.exportSchematic(p, top), 25), ["USB_P", "USB_N", "usb_3_P", "usb_3_N", "usb_2_N", "CK+", "ck_2+", "ck_2-"]);
  // A bus holds one net of the pair, so the other pair gets the number.
  top.items = ["USB_P", "USB_N", "usb_P", "usb_N"].flatMap((net, k) => wire("TP" + (k + 1), 10 * k, net))
    .concat({id: "hc", kind: "harnessconnector", x: 90, y: 0, w: 10, h: 10, side: "left", harnessType: "H", entries: [{id: "he", name: "usb_N", side: "left", offset: 5}]});
  assert.deepEqual(names(X.exportSchematic(p, top), 25), ["USB_2_P", "USB_2_N", "usb_P", "usb_N"]);

  // Altium's own rules name nets in several forms. One that cannot be written for certain is named in the notes.
  const source = (name, scope) => "RECORD=Rule|RULEKIND=PlaneClearance|NAME=" + name + "|PRIORITY=1|" + scope, both = "(InNet('RST') Or InNet('rst_2'))";
  const legacy = (kind, value) => "SCOPE1COUNT=1|SCOPE1_0_KIND=" + kind + "|SCOPE1_0_VALUE=" + value + "|SCOPE2COUNT=1|SCOPE2_0_KIND=Board|SCOPE2_0_VALUE=Board";
  board.sourceRules = [source("Forms", "SCOPE1EXPRESSION=InNet( rst ) And Net = 'RST' Or Net=rst Or Net <> 'rst' And InComponent('InNet(x)')|SCOPE2EXPRESSION=InNet(Clk)"),
    source("Like", "SCOPE1EXPRESSION=Net Like 'r?t'|SCOPE2EXPRESSION=All"), source("Wild", "SCOPE1EXPRESSION=InNet('rst*')|SCOPE2EXPRESSION=All"),
    source("Version 4", legacy("Net", "rst")), source("Other", legacy("NetClass", "Reset")), source("Unknown", legacy("Custom", "rst"))];
  p.documents = [board];
  board.items = ["RST", "rst", "Clk"].map((net, k) => ({id: "t" + k, kind: "track", layer: "Top", net, width: .2, points: [[1, 1 + k], [5, 1 + k]]}));
  out = X.exportBoard(p, board);
  const kept = name => out.content.split("\r\n").find(l => l.includes("|NAME=" + name + "|")), scopes = name => [value(kept(name), "SCOPE1EXPRESSION"), value(kept(name), "SCOPE2EXPRESSION")];
  assert.deepEqual(scopes("Forms"), [both + " And " + both + " Or " + both + " Or Not (" + both + ") And InComponent('InNet(x)')", "InNet(Clk)"]);
  assert.deepEqual([scopes("Like")[0], scopes("Wild")[0], scopes("Version 4")], ["Net Like 'r?t'", "InNet('rst*')", [both, "All"]]);
  assert.doesNotMatch(kept("Version 4"), /SCOPE1COUNT|SCOPE1_0/);
  assert.ok(kept("Other").includes(legacy("NetClass", "Reset")) && kept("Unknown").includes(legacy("Custom", "rst")));
  assert.match(out.diagnostics.join("\n"), /former name[^\n]*: “Like”, “Unknown”\. Check/);
  board.items = board.items.slice(1);
  assert.doesNotMatch(X.exportBoard(p, board).diagnostics.join("\n"), /former name/);
  // Names of one net, and of nets that Altium keeps apart too, stay as they are.
  top.items = [...wire("TP1", 0, "RST"), {id: "x", kind: "netlabel", x: 10, y: 0, text: "rst"}]; child.items = wire("TP2", 0, "Rst");
  p.documents = [top, child];
  assert.deepEqual([X.exportSchematic(p, top), X.exportSchematic(p, child)].map(f => [names(f, 25), f.diagnostics.filter(n => /capital/.test(n))]), [[["RST", "rst"], []], [["Rst"], []]]);
}

// Altium ASCII export emits .step sidecars for footprintModel: true bodies (without letting colliding doc.bodyModels shadow them).
{
  const p = A.project("FpModelSidecar"), board = p.documents.find(d => d.kind === "pcb");
  board.name = "Board1";
  board.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const boardStep = "ISO-10303-21;\nHEADER;\n/* board */\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const fpStep = "ISO-10303-21;\nHEADER;\n/* fp-native */\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const fpRef = {mediaType: "model/step", sha256: "a".repeat(64), byteLength: fpStep.length};
  board.bodyModels = [{id: "m1", file: "unrelated-board-model.step", stepText: boardStep}];
  const fpDef = {
    id: "def-fp-native", name: "FP_NATIVE", prefix: "U", value: "IC",
    footprint: {
      name: "FP_NATIVE",
      pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}],
      shapes: [],
      bodies3d: [{
        type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
        identifier: "FP_BODY", modelId: "m1", at: [0, 0], angle: 0,
        rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 2,
        rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
      }],
      bodyModels: [{id: "m1", file: "fp-native.step", model: fpRef, stepText: fpStep}]
    }
  };
  p.library = [fpDef];
  board.items = [{
    id: "u1", kind: "part", def: fpDef.id, ref: "U1", value: "IC", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {},
    bodies3d: [{
      type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
      identifier: "FP_BODY", modelId: "m1", footprintModel: true, at: [0, 0], angle: 0,
      rotation: [0, 0, 0], dz: 0.75, minZ: 0.75, maxZ: 2.75,
      rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
    }]
  }];
  const out = X.exportProject(p);
  const fileNames = out.files.map(f => f.name);
  assert.ok(fileNames.includes("fp-native.step"), "footprintModel sidecar emitted: " + fileNames.join(", "));
  const fpSidecar = out.files.find(f => f.name === "fp-native.step");
  assert.equal(fpSidecar.content, fpStep, "fp-native.step sidecar carries footprint STEP content");
  const pcbFile = out.files.find(f => f.name.endsWith(".PcbDoc"));
  const bodyLine = pcbFile.content.split(/\r?\n/).find(l => l.includes("RECORD=ComponentBody"));
  assert.ok(bodyLine && bodyLine.includes("|MODEL.NAME=fp-native.step|"), "ComponentBody references fp-native.step: " + bodyLine);
  assert.ok(!out.diagnostics.some(d => /no STEP companion/i.test(d)), "no missing STEP companion diagnostic: " + out.diagnostics.join("; "));
}
