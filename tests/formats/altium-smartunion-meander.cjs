"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

globalThis.CFB = require("../../app/vendor/cfb.min.js");
for (const m of [
  "model", "parts", "altium-ids", "altium-rules", "source-file", "pcb-pours", "pcb-import",
  "pcb-patch", "source-copy", "io", "pcb-edit", "net-intent", "signals", "length-tuning"
]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}

const A = globalThis.Atrium;
const L = globalThis.AtriumLength;
const UNIT = 0.00000254; // mm per Altium tick
const ticks = mm => Math.round(mm / UNIT);
const close = (a, b, eps = 1e-4, msg = "") => assert.ok(Math.abs(a - b) <= eps, (msg ? msg + ": " : "") + a + " vs " + b);

function propBlock(text) {
  const p = Buffer.from("|" + text + "\0", "latin1");
  const b = Buffer.alloc(4);
  b.writeUInt32LE(p.length, 0);
  return Buffer.concat([b, p]);
}
function frame(type, payload) {
  const b = Buffer.alloc(5);
  b[0] = type;
  b.writeUInt32LE(payload.length, 1);
  return Buffer.concat([b, payload]);
}
function makeTrack(x1, y1, x2, y2, widthMm, netIdx, unionIdx = 0, layer = 1) {
  const b = Buffer.alloc(49, 0);
  b[0] = layer; b[1] = 12; b[2] = 0;
  b.writeUInt16LE(netIdx, 3);
  b.writeUInt16LE(0xffff, 5);
  b.writeUInt16LE(0xffff, 7);
  b.writeInt32LE(ticks(x1), 13);
  b.writeInt32LE(ticks(-y1), 17);
  b.writeInt32LE(ticks(x2), 21);
  b.writeInt32LE(ticks(-y2), 25);
  b.writeInt32LE(ticks(widthMm), 29);
  b.writeUInt32LE(unionIdx, 36);
  b.writeUInt32LE(layer === 1 ? 0x01000001 : 0x0100ffff, 41);
  return frame(4, b);
}
function makePad(x, y, netIdx, compIdx, num) {
  const nBuf = Buffer.from(String(num), "latin1");
  const nameBlock = Buffer.concat([Buffer.from([nBuf.length]), nBuf]);
  const zeroBlock = Buffer.alloc(0);
  const geom = Buffer.alloc(63, 0);
  geom[0] = 1; geom[1] = 12;
  geom.writeUInt16LE(netIdx, 3);
  geom.writeUInt16LE(0xffff, 5);
  geom.writeUInt16LE(compIdx, 7);
  geom.writeInt32LE(ticks(x), 13);
  geom.writeInt32LE(ticks(-y), 17);
  geom.writeInt32LE(ticks(0.6), 21);
  geom.writeInt32LE(ticks(0.6), 25);
  geom[49] = 2; // rect
  const ext = Buffer.alloc(0);
  const parts = [nameBlock, zeroBlock, zeroBlock, zeroBlock, geom, ext];
  const out = [Buffer.from([2])];
  for (const p of parts) {
    const h = Buffer.alloc(4);
    h.writeUInt32LE(p.length, 0);
    out.push(h, p);
  }
  return Buffer.concat(out);
}
function makeUnionNames(entries) {
  const chunks = [Buffer.alloc(4)];
  chunks[0].writeUInt32LE(entries.length, 0);
  for (const [idx, name] of entries) {
    const str = Buffer.from(name + "\0", "utf16le");
    const h = Buffer.alloc(8);
    h.writeUInt32LE(idx, 0);
    h.writeUInt32LE(str.length, 4);
    chunks.push(h, str);
  }
  return Buffer.concat(chunks);
}
function buildCfb(streams) {
  const cfb = CFB.utils.cfb_new();
  for (const [key, data] of streams.entries()) {
    const segs = key.split("/");
    const name = segs.map(s => {
      const m = {
        board6: "Board6", nets6: "Nets6", components6: "Components6", pads6: "Pads6",
        tracks6: "Tracks6", vias6: "Vias6", unionnames: "UnionNames", smartunions: "SmartUnions",
        data: "Data", header: "Header"
      };
      return m[s] || s;
    }).join("/");
    CFB.utils.cfb_add(cfb, "/" + name, data);
  }
  return Buffer.from(CFB.write(cfb, {type: "buffer"}));
}
function countHeader(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function buildFixture() {
  // Net 0: SIG (union 5 single-ended accordion, baseline [0,0]..[20,0] with a 2-sided rectangular meander)
  // Net 1: DP_P, Net 2: DP_N (union 6 diff-pair accordion)
  // Net 3: FREE (free un-unioned track for pcb-patch edit-in-place test)
  const sigSegs = [
    [[0, 0], [4, 0]], [[4, 0], [4, -1.2]], [[4, -1.2], [5, -1.2]], [[5, -1.2], [5, 1.2]],
    [[5, 1.2], [6, 1.2]], [[6, 1.2], [6, 0]], [[6, 0], [20, 0]]
  ];
  const dpPSegs = [
    [[0, 10], [4, 10]], [[4, 10], [4, 8.5]], [[4, 8.5], [5.5, 8.5]], [[5.5, 8.5], [5.5, 10]], [[5.5, 10], [20, 10]]
  ];
  const dpNSegs = [
    [[0, 10.4], [4.35, 10.4]], [[4.35, 10.4], [4.35, 8.9]], [[4.35, 8.9], [5.15, 8.9]], [[5.15, 8.9], [5.15, 10.4]], [[5.15, 10.4], [20, 10.4]]
  ];
  const tracks = [
    ...sigSegs.map(([a, b]) => makeTrack(a[0], a[1], b[0], b[1], 0.15, 0, 5)),
    ...dpPSegs.map(([a, b]) => makeTrack(a[0], a[1], b[0], b[1], 0.15, 1, 6)),
    ...dpNSegs.map(([a, b]) => makeTrack(a[0], a[1], b[0], b[1], 0.15, 2, 6)),
    makeTrack(0, 20, 15, 20, 0.2, 3, 0),
  ];
  const pads = [
    makePad(0, 0, 0, 0, "1"), makePad(20, 0, 0, 1, "1"),
    makePad(0, 10, 1, 0, "2"), makePad(20, 10, 1, 1, "2"),
    makePad(0, 10.4, 2, 0, "3"), makePad(20, 10.4, 2, 1, "3"),
    makePad(0, 20, 3, 0, "4"), makePad(15, 20, 3, 1, "4"),
  ];
  const smartUnions = Buffer.concat([
    // Single-ended Accordion SmartUnion (UNIONTYPE=1)
    propBlock([
      "SELECTION=FALSE", "LAYER=TOP", "LOCKED=FALSE", "UNIONINDEX=5", "UNIONTYPE=1", "FUNIONINDEX=5",
      "X1=0mil", "Y1=0mil", "X2=787.4016mil", "Y2=0mil",
      "STYLE=Accordion", "CORNERSTYLE=1", "MITER=50",
      "AMPLITUDE=" + ticks(1.2), "MAXAMPLITUDE=" + ticks(1.2), "GAP=" + ticks(0.35),
      "TARGETLENGTH=" + ticks(24.8)
    ].join("|")),
    // Diff-pair Accordion SmartUnion (UNIONTYPE=2)
    propBlock([
      "SELECTION=FALSE", "LAYER=TOP", "LOCKED=FALSE", "UNIONINDEX=6", "UNIONTYPE=2", "FUNIONINDEX=6",
      "STYLE=Accordion", "CORNERSTYLE=1", "MITER=50",
      "DIFFPAIRMAXAMPLITUDE=" + ticks(1.5), "DIFFPAIRMINSPACE=" + ticks(0.35),
      "TARGETLENGTH=" + ticks(23.0)
    ].join("|")),
    // Non-accordion SmartUnion (UNIONTYPE=9 Chamfered Rectangle, as in real Altium boards)
    propBlock([
      "SELECTION=FALSE", "LAYER=MECHANICAL1", "LOCKED=FALSE", "UNIONINDEX=9", "UNIONTYPE=9", "FUNIONINDEX=9",
      "LINEWIDTH=100000", "CHAMFERFILLETSIZE=100000", "HOLDASPECTRATIO=FALSE"
    ].join("|")),
  ]);
  const unionNames = makeUnionNames([[5, "DDR_CK_TUNE"], [6, "PCIE_PAIR_TUNE"]]);
  const streams = new Map([
    ["board6/data", propBlock("VX0=-100mil|VY0=-1000mil|VX1=1000mil|VY1=-1000mil|VX2=1000mil|VY2=1000mil|VX3=-100mil|VY3=1000mil|KIND0=0|KIND1=0|KIND2=0|KIND3=0")],
    ["nets6/data", Buffer.concat([propBlock("NAME=SIG"), propBlock("NAME=DP_P"), propBlock("NAME=DP_N"), propBlock("NAME=FREE")])],
    ["nets6/header", countHeader(4)],
    ["components6/data", Buffer.concat([propBlock("SOURCEDESIGNATOR=U1|PATTERN=HDR|X=0mil|Y=0mil"), propBlock("SOURCEDESIGNATOR=U2|PATTERN=HDR|X=787.4016mil|Y=0mil")])],
    ["components6/header", countHeader(2)],
    ["pads6/data", Buffer.concat(pads)],
    ["pads6/header", countHeader(pads.length)],
    ["tracks6/data", Buffer.concat(tracks)],
    ["tracks6/header", countHeader(tracks.length)],
    ["unionnames/data", unionNames],
    ["unionnames/header", countHeader(1)],
    ["smartunions/data", smartUnions],
    ["smartunions/header", countHeader(3)],
  ]);
  return {streams, bytes: buildCfb(streams)};
}

const {streams, bytes} = buildFixture();

// 1. Import maps SmartUnion accordions into doc.lengthTuning.meanders
const imported = AtriumIO.read("AccordionFixture.PcbDoc", bytes);
assert.equal(imported.documents.length, 1);
const doc = imported.documents[0];
const defs = new Map(imported.library.map(d => [d.id, d]));
assert.equal(doc.sourceUnionVersion, 1);
assert.equal(doc.sourceMeanderVersion, 1);
assert.equal(L.meanders(doc).length, 2);

const mSingle = L.meanders(doc).find(m => m.kind === "single");
const mPair = L.meanders(doc).find(m => m.kind === "pair");
assert.ok(mSingle && mPair);
assert.equal(mSingle.name, "DDR_CK_TUNE");
assert.equal(mSingle.net, "SIG");
assert.equal(mSingle.source.origin, "altium");
assert.equal(mSingle.source.unionIndex, 5);
assert.equal(mSingle.source.itemIds.length, 7);
assert.deepEqual(mSingle.source.a, [0, 0]);
close(mSingle.source.b[0], 20, 2e-6);
close(mSingle.source.b[1], 0, 2e-6);
assert.equal(mSingle.params.style, "accordion");
assert.equal(mSingle.params.sides, 2);
close(mSingle.params.amplitude, 1.2, 1e-4);
close(mSingle.params.gap, 0.35, 1e-4);
close(mSingle.params.miter, 0.5, 1e-6);
close(mSingle.params.target, 24.8, 1e-4);
close(mSingle.added, 4.8, 1e-4);

assert.equal(mPair.name, "PCIE_PAIR_TUNE");
assert.equal(mPair.net, "DP_P");
assert.equal(mPair.partner, "DP_N");
assert.equal(mPair.source.origin, "altium");
assert.equal(mPair.source.unionIndex, 6);
assert.equal(mPair.source.itemIds.length, 10);
close(mPair.params.amplitude, 1.5, 1e-4);
close(mPair.params.gap, 0.35, 1e-4);
close(mPair.params.target, 23.0, 1e-4);

// Non-accordion SmartUnion is reported cleanly without crashing
assert.ok(doc.notes.some(n => /2 parametric meanders imported from Altium SmartUnions/.test(n)));
assert.ok(doc.notes.some(n => /Omitted 1 unsupported SmartUnion record/.test(n)));

// Selection and status helpers
assert.equal(L.meanderOfSelection(doc, mSingle.source.itemIds), mSingle.id);
assert.equal(AtriumPCBEdit.mates(doc, doc.items.find(i => i.id === mSingle.source.itemIds[0])).length, 7);
assert.deepEqual(L.meanderStatus(doc, defs).map(s => s.stale), [false, false]);

// Validate in Waffle model
const proj = A.project("Accordion", imported.library);
proj.documents = [doc];
assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));

// 2. unions:false / smartUnions:false keeps legacy import clean
const legacyDoc = AtriumPCB.read("AccordionFixture.PcbDoc", streams, null, {unions: false}).documents[0];
assert.equal(legacyDoc.sourceMeanderVersion, undefined);
assert.equal(L.meanders(legacyDoc).length, 0);

// 3. Edit-in-place / pcb-patch.js & source-copy.js interaction
// 3a. Editing an unrelated free track works and preserves imported SmartUnions
const freeBefore = doc.items.find(i => i.net === "FREE" && i.kind === "track");
const freeAfter = {...JSON.parse(JSON.stringify(freeBefore)), width: 0.35};
const freePatch = AtriumPCBPatch.plan(streams, [{before: freeBefore, after: freeAfter}], {beforeDoc: doc, afterDoc: doc});
assert.deepEqual(freePatch.records, [freeBefore.sourceRecord]);
const patchedStreams = new Map([...streams, ...freePatch.replacements]);
const reopened = AtriumPCB.read("AccordionFixture.PcbDoc", patchedStreams, null).documents[0];
close(reopened.items.find(i => i.net === "FREE" && i.kind === "track").width, 0.35, 1e-4);
assert.equal(L.meanders(reopened).length, 2);

// 3b. Source copy round-trip passes for unedited & unrelated-free-track edit, and refuses union/meander mutations
const srcCopyUnedited = AtriumSourceCopy.prepare(doc, imported.library, bytes);
assert.deepEqual(srcCopyUnedited.records, []);
const docWithFreeEdit = JSON.parse(JSON.stringify(doc));
docWithFreeEdit.items.find(i => i.net === "FREE" && i.kind === "track").width = 0.35;
const srcCopyFree = AtriumSourceCopy.prepare(docWithFreeEdit, imported.library, bytes);
assert.deepEqual(srcCopyFree.records, [freeBefore.sourceRecord]);

// 3c. Mutating a SmartUnion member track, removing it, or breaking unionId is cleanly refused by pcb-patch.js
const unionTrack = doc.items.find(i => i.id === mSingle.source.itemIds[0]);
assert.throws(
  () => AtriumPCBPatch.plan(streams, [{before: unionTrack, after: {...JSON.parse(JSON.stringify(unionTrack)), width: 0.25}}], {beforeDoc: doc, afterDoc: doc}),
  /Polygon, keepout and union tracks require editing in Altium/
);
assert.throws(
  () => AtriumPCBPatch.plan(streams, [], {beforeDoc: doc, afterDoc: doc, removals: [unionTrack]}),
  /smartunions\/data.*cannot be renumbered|Removing a member of an Altium union requires editing in Altium/
);
assert.throws(
  () => AtriumPCBPatch.plan(streams, [{before: unionTrack, after: {...JSON.parse(JSON.stringify(unionTrack)), unionId: undefined}}], {beforeDoc: doc, afterDoc: doc}),
  /Removing a source object from its union requires editing in Altium/
);

// 4. Retune imported SmartUnion accordions cleanly in Waffle's length engine
const workDoc = JSON.parse(JSON.stringify(doc));
// Manual edit on one segment makes it stale
workDoc.items.find(i => i.id === mSingle.source.itemIds[1]).points[1][1] -= 0.2;
assert.equal(L.meanderStatus(workDoc, defs).find(s => s.id === mSingle.id).stale, true);

const retuned = L.retune(workDoc, defs, [mSingle.id], {target: 27, amplitude: 1.5, style: "accordion", sides: 2});
assert.equal(retuned.failed.length, 0, JSON.stringify(retuned.failed));
assert.equal(retuned.remove.length, 7);
assert.equal(retuned.add.length, 1);
L.applyPlan(workDoc, retuned);
close(L.netLength(workDoc, defs, "SIG").length, 27, 0.05);
assert.equal(L.meanderStatus(workDoc, defs).find(s => s.id === mSingle.id).stale, false);
assert.equal(L.meanderById(workDoc, mSingle.id).source.origin, "waffle");

// Source-copy refuses saving retuned meander (removed Altium union + changed lengthTuning) back to Altium binary
assert.throws(() => AtriumSourceCopy.prepare(workDoc, imported.library, bytes), /smartunions\/data.*cannot be renumbered|lengthTuning field changed|Removing a member of an Altium union/);

// Retune diff-pair SmartUnion accordion
const pairRetune = L.retune(workDoc, defs, [mPair.id], {target: 25, amplitude: 1.5});
assert.equal(pairRetune.failed.length, 0, JSON.stringify(pairRetune.failed));
L.applyPlan(workDoc, pairRetune);
close(L.netLength(workDoc, defs, "DP_P").length, 25, 0.05);
close(L.netLength(workDoc, defs, "DP_N").length, 25, 0.05);

// Remove retuned meander collapses to straight baseline
L.applyPlan(workDoc, L.removeMeanderPlan(workDoc, [mSingle.id]));
assert.equal(L.meanderById(workDoc, mSingle.id), null);
close(L.netLength(workDoc, defs, "SIG").length, 20, 1e-4);

console.log("PASS Altium SmartUnion accordion import, parametric storage, retune, and pcb-patch/source-copy checks");
