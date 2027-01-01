"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of [
  "model", "parts", "altium-ids", "altium-rules", "source-file", "pcb-pours", "pcb-import",
  "pcb-patch", "source-copy", "io", "pcb-edit", "net-intent", "signals", "length-tuning", "length-tuning-ui"
]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}

const A = globalThis.Waffle;
const L = globalThis.WaffleLength;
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

function buildFixture(extra = []) {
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
    makeTrack(0, 20, 15, 20, 0.2, 3, 0), ...extra,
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
const imported = WaffleAltiumIO.read("AccordionFixture.PcbDoc", bytes);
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
assert.equal(WaffleBoardEdit.mates(doc, doc.items.find(i => i.id === mSingle.source.itemIds[0])).length, 7);
assert.deepEqual(L.meanderStatus(doc, defs).map(s => s.stale), [false, false]);

// Validate in Waffle model
// A track of no length on the pattern's end (Altium leaves them) does not hide that end.
{
  const nil = WaffleAltiumIO.read("Nil.PcbDoc", buildFixture([makeTrack(20, 10.4, 20, 10.4, 0.15, 2, 6)]).bytes).documents[0], m = L.meanders(nil).find(x => x.kind === "pair");
  assert.equal(m.source.itemIds.length, mPair.source.itemIds.length + 1);
  assert.deepEqual([m.source.pa, m.source.pb], [mPair.source.pa, mPair.source.pb]);
}

const proj = A.project("Accordion", imported.library);
proj.documents = [doc];
assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));

// 2. unions:false / smartUnions:false keeps legacy import clean
const legacyDoc = WafflePCB.read("AccordionFixture.PcbDoc", streams, null, {unions: false}).documents[0];
assert.equal(legacyDoc.sourceMeanderVersion, undefined);
assert.equal(L.meanders(legacyDoc).length, 0);

// 3. Edit-in-place / pcb-patch.js & source-copy.js interaction
// 3a. Editing an unrelated free track works and preserves imported SmartUnions
const freeBefore = doc.items.find(i => i.net === "FREE" && i.kind === "track");
const freeAfter = {...JSON.parse(JSON.stringify(freeBefore)), width: 0.35};
const freePatch = WafflePCBPatch.plan(streams, [{before: freeBefore, after: freeAfter}], {beforeDoc: doc, afterDoc: doc});
assert.deepEqual(freePatch.records, [freeBefore.sourceRecord]);
const patchedStreams = new Map([...streams, ...freePatch.replacements]);
const reopened = WafflePCB.read("AccordionFixture.PcbDoc", patchedStreams, null).documents[0];
close(reopened.items.find(i => i.net === "FREE" && i.kind === "track").width, 0.35, 1e-4);
assert.equal(L.meanders(reopened).length, 2);

// 3b. Source copy round-trip passes for unedited & unrelated-free-track edit, and refuses union/meander mutations
const srcCopyUnedited = WaffleSourceCopy.prepare(doc, imported.library, bytes);
assert.deepEqual(srcCopyUnedited.records, []);
const docWithFreeEdit = JSON.parse(JSON.stringify(doc));
docWithFreeEdit.items.find(i => i.net === "FREE" && i.kind === "track").width = 0.35;
const srcCopyFree = WaffleSourceCopy.prepare(docWithFreeEdit, imported.library, bytes);
assert.deepEqual(srcCopyFree.records, [freeBefore.sourceRecord]);

// 3c. Mutating a SmartUnion member track, removing it, or breaking unionId is cleanly refused by pcb-patch.js
const unionTrack = doc.items.find(i => i.id === mSingle.source.itemIds[0]);
assert.throws(
  () => WafflePCBPatch.plan(streams, [{before: unionTrack, after: {...JSON.parse(JSON.stringify(unionTrack)), width: 0.25}}], {beforeDoc: doc, afterDoc: doc}),
  /Polygon, keepout and union tracks require editing in Altium/
);
assert.throws(
  () => WafflePCBPatch.plan(streams, [], {beforeDoc: doc, afterDoc: doc, removals: [unionTrack]}),
  /smartunions\/data.*cannot be renumbered|Removing a member of an Altium union requires editing in Altium/
);
assert.throws(
  () => WafflePCBPatch.plan(streams, [{before: unionTrack, after: {...JSON.parse(JSON.stringify(unionTrack)), unionId: undefined}}], {beforeDoc: doc, afterDoc: doc}),
  /Members of a SmartUnion require editing in Altium|Removing a source object from its union requires editing in Altium/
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
assert.throws(() => WaffleSourceCopy.prepare(workDoc, imported.library, bytes), /smartunions\/data.*cannot be renumbered|lengthTuning field changed|Removing a member of an Altium union/);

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

// 5. Regression (Major 1): autoTune() on Altium SmartUnion meanders (single + pair, grow + shrink-to-baseline)
const autoDoc = JSON.parse(JSON.stringify(doc));
autoDoc.lengthTuning.groups = [
  {id: "SU_GRP", name: "SU_GRP", members: ["SIG"], tolerance: 0.1},
  {id: "SU_PAIR", name: "SU_PAIR", members: ["DP_P", "DP_N"], tolerance: 0.1}
];
autoDoc.lengthTuning.targets["group:SU_GRP"] = 27;
autoDoc.lengthTuning.targets["group:SU_PAIR"] = 25;

const autoGrow = L.autoTune(autoDoc, defs, {style: "accordion", amplitude: 1.5, maxAmplitude: 2.5, gap: 0.3});
assert.equal(autoGrow.failed.length, 0, JSON.stringify(autoGrow.failed));
L.applyPlan(autoDoc, autoGrow.plan);
const sigMeandersGrow = L.meanders(autoDoc).filter(m => m.net === "SIG");
assert.equal(sigMeandersGrow.length, 1, "no orphan SIG meander after autoTune grow");
assert.equal(sigMeandersGrow[0].id, mSingle.id);
assert.equal(sigMeandersGrow[0].source.origin, "waffle");
close(L.netLength(autoDoc, defs, "SIG").length, 27, 0.1);

const pairMeandersGrow = L.meanders(autoDoc).filter(m => m.net === "DP_P");
assert.equal(pairMeandersGrow.length, 1, "no orphan pair meander after autoTune grow");
assert.equal(pairMeandersGrow[0].id, mPair.id);
close(L.netLength(autoDoc, defs, "DP_P").length, 25, 0.1);
close(L.netLength(autoDoc, defs, "DP_N").length, 25, 0.1);

// Subsequent retune() after autoTune() succeeds cleanly
const postAutoRetune = L.retune(autoDoc, defs, [mSingle.id, mPair.id], {target: 28, amplitude: 1.5});
assert.equal(postAutoRetune.failed.length, 0, JSON.stringify(postAutoRetune.failed));
L.applyPlan(autoDoc, postAutoRetune);
close(L.netLength(autoDoc, defs, "SIG").length, 28, 0.1);
close(L.netLength(autoDoc, defs, "DP_P").length, 28, 0.1);

// Shrink to baseline via autoTune() removes meanders cleanly with no orphans and preserves 20mm baseline copper
const autoShrinkDoc = JSON.parse(JSON.stringify(doc));
autoShrinkDoc.lengthTuning.groups = [
  {id: "SU_GRP", name: "SU_GRP", members: ["SIG"], tolerance: 0.1},
  {id: "SU_PAIR", name: "SU_PAIR", members: ["DP_P", "DP_N"], tolerance: 0.1}
];
autoShrinkDoc.lengthTuning.targets["group:SU_GRP"] = 20;
autoShrinkDoc.lengthTuning.targets["group:SU_PAIR"] = 20;
const autoShrink = L.autoTune(autoShrinkDoc, defs, {style: "accordion", amplitude: 1.5, maxAmplitude: 2.5, gap: 0.3});
assert.equal(autoShrink.failed.length, 0, JSON.stringify(autoShrink.failed));
L.applyPlan(autoShrinkDoc, autoShrink.plan);
assert.equal(L.meanders(autoShrinkDoc).length, 0, "shrink to baseline removes both SmartUnion meanders with no orphans");
close(L.netLength(autoShrinkDoc, defs, "SIG").length, 20, 1e-4);
close(L.netLength(autoShrinkDoc, defs, "DP_P").length, 20, 1e-4);
close(L.netLength(autoShrinkDoc, defs, "DP_N").length, 20, 1e-4);

// 6. Regression (Major 2): failed retune() preserves copper and meander definition; inspector() skips ctx.edit on failed regenerate and passes touched + select on success
const obsDoc = JSON.parse(JSON.stringify(doc));
obsDoc.items.push(
  {id: "obs1", kind: "track", layer: "Top", width: 0.5, net: "OBS", points: [[1, 0.45], [19, 0.45]]},
  {id: "obs2", kind: "track", layer: "Top", width: 0.5, net: "OBS", points: [[1, -0.45], [19, -0.45]]}
);
const sigItemsBefore = obsDoc.items.filter(i => mSingle.source.itemIds.includes(i.id)).map(i => ({id: i.id, points: i.points}));
const failRetune = L.retune(obsDoc, defs, [mSingle.id], {target: 28, amplitude: 1.5});
assert.equal(failRetune.failed.length, 1);
assert.equal(failRetune.add.length, 0);
assert.equal(failRetune.remove.length, 0);
assert.equal(failRetune.modify.length, 0);
assert.equal(failRetune.meanders.set.length, 0);
assert.equal(failRetune.meanders.remove.length, 0);
L.applyPlan(obsDoc, failRetune);
const sigItemsAfter = obsDoc.items.filter(i => mSingle.source.itemIds.includes(i.id)).map(i => ({id: i.id, points: i.points}));
assert.deepEqual(sigItemsAfter, sigItemsBefore);
assert.equal(L.meanderById(obsDoc, mSingle.id).source.origin, "altium");

// Mock inspector() test for Regenerate failure guard vs success touched/select callbacks
function makeMockUi(buttonHandlers, recordedTexts = []) {
  const mkEl = () => ({style: {}, className: "", textContent: "", children: [], append(...kids) { this.children.push(...kids); return this; }});
  return {
    section: (_title, _opts) => { const s = mkEl(); return {body: s, root: s, append(...k) { s.append(...k); }}; },
    note: () => mkEl(),
    status: () => mkEl(),
    row: (_s, k, v) => { recordedTexts.push(`${k}: ${v}`); return mkEl(); },
    text: v => { recordedTexts.push(v); return mkEl(); },
    badge: () => mkEl(),
    chip: () => mkEl(),
    button: (text, onClick) => {
      const k = typeof text === "string" ? text : String(text);
      buttonHandlers[k] = onClick;
      return mkEl();
    },
    num: () => mkEl(),
    select: () => mkEl(),
    segmented: () => mkEl(),
    switch: () => mkEl(),
    actions: (...btns) => { const d = mkEl(); d.append(...btns); return d; }
  };
}
const prevNavCommon = globalThis.WaffleNavCommon;
globalThis.WaffleNavCommon = {el: (_t, text, cls) => ({style: {}, className: cls || "", textContent: text || "", append() {}})};
try {
  {
    const handlers = {};
    const texts = [];
    let editCalls = 0;
    let infoMsg = "";
    const panel = {append() {}};
    WaffleLengthUI.inspector(panel, {
      doc: obsDoc, defs, project: {},
      meanderId: mSingle.id,
      units: "mil",
      len: v => (v / 0.0254).toFixed(1) + " mil",
      ui: makeMockUi(handlers, texts),
      edit: () => { editCalls++; },
      info: m => { infoMsg = m; }
    });
    assert.ok(texts.some(t => String(t).includes("mil")), "inspector formats lengths with ctx.len / board units");
    assert.equal(typeof handlers.Regenerate, "function");
    handlers.Regenerate();
    assert.equal(editCalls, 0, "inspector Regenerate must not call ctx.edit when retune fails with empty plan");
    assert.ok(infoMsg.length > 0);
  }
  {
    const handlers = {};
    let editCalls = 0;
    let touchedArg = null;
    let selectedArg = null;
    const inspDoc = JSON.parse(JSON.stringify(doc));
    const panel = {append() {}};
    WaffleLengthUI.inspector(panel, {
      doc: inspDoc, defs, project: {},
      meanderId: mSingle.id,
      units: "mm",
      len: v => v.toFixed(2) + " mm",
      ui: makeMockUi(handlers),
      edit: (fn, _label, touched) => { editCalls++; touchedArg = touched; fn(); },
      select: ids => { selectedArg = ids; },
      info: () => {}
    });
    handlers.Regenerate();
    assert.equal(editCalls, 1);
    assert.ok(Array.isArray(touchedArg) && touchedArg.length > 0, "touched items passed to ctx.edit");
    assert.ok(Array.isArray(selectedArg) && selectedArg.length === 1, "ctx.select updated to new meander item id");
    assert.ok(inspDoc.items.some(i => i.id === selectedArg[0]));
    handlers["Remove meander"]();
    assert.equal(editCalls, 2);
    assert.equal(L.meanderById(inspDoc, mSingle.id), null);
    assert.ok(Array.isArray(selectedArg) && inspDoc.items.some(i => i.id === selectedArg[0]));
  }
} finally {
  if (prevNavCommon === undefined) delete globalThis.WaffleNavCommon;
  else globalThis.WaffleNavCommon = prevNavCommon;
}

// 7. Regression: Real Altium UNIONTYPE=4 (MITTERRADIUSRATIO, PINPAIR TARGETLENGTH != copper length, TOLERANCE=500mil) & UNIONTYPE=2 GND Via Stitching rejection
{
  const sigSegs = [
    [[0, 0], [4, 0]], [[4, 0], [4, -1.2]], [[4, -1.2], [5, -1.2]], [[5, -1.2], [5, 1.2]],
    [[5, 1.2], [6, 1.2]], [[6, 1.2], [6, 0]], [[6, 0], [20, 0]]
  ];
  const tracks = sigSegs.map(([a, b]) => makeTrack(a[0], a[1], b[0], b[1], 0.15, 0, 181));
  const pads = [makePad(0, 0, 0, 0, "1"), makePad(20, 0, 0, 1, "1")];
  const realSmartUnions = Buffer.concat([
    // Real Altium UNIONTYPE=4 Interactive Length Tuning (MITTERRADIUSRATIO, TOLERANCE=500mil, TARGETLENGTH=35mm vs 24.8mm copper)
    propBlock([
      "SELECTION=FALSE", "LAYER=TOP", "LOCKED=TRUE", "UNIONINDEX=181", "UNIONTYPE=4", "FUNIONINDEX=181",
      "X1=0mil", "Y1=0mil", "X2=0.0001mil", "Y2=0.0001mil",
      "SX=0mil", "SY=0mil", "EX=787.4016mil", "EY=0mil",
      "TRACETUNINGVALID=TRUE", "GAP=13.7795mil", "STYLE=1", "AMPLITUDE=47.2441mil", "MINAMPLITUDE=0mil",
      "TOLERANCE=500mil", "MITTERRADIUSRATIO=0.250000", "TUNEDOBJECT=SIG",
      "TARGETLENGTH=" + ticks(35.0), "MODE=0", "SINGLESIDE=FALSE",
      "PINPAIR0=SIG_PP1", "PINPAIR1=SIG_PP2", "ACCORDIONLENGTH=380mil", "NETNAME=SIG"
    ].join("|")),
    // Real Altium UNIONTYPE=2 GND Via Stitching (must NOT become an accordion)
    propBlock([
      "SELECTION=FALSE", "LAYER=MULTILAYER", "LOCKED=FALSE", "UNIONINDEX=1048578", "UNIONTYPE=2", "FUNIONINDEX=1048578",
      "STEP=39.3701mil", "STAGGER=TRUE", "NETNAME=GND", "VIAPADCLEARANCE=5mil", "PULLBACK=0mil",
      "DIAMETER=18mil", "HOLESIZE=8mil", "STARTLAYER=TOP", "ENDLAYER=BOTTOM", "ISCONSTRAINAREA=TRUE"
    ].join("|")),
  ]);
  const realStreams = new Map([
    ["board6/data", propBlock("VX0=-100mil|VY0=-1000mil|VX1=1000mil|VY1=-1000mil|VX2=1000mil|VY2=1000mil|VX3=-100mil|VY3=1000mil|KIND0=0|KIND1=0|KIND2=0|KIND3=0")],
    ["nets6/data", Buffer.concat([propBlock("NAME=SIG"), propBlock("NAME=GND")])],
    ["nets6/header", countHeader(2)],
    ["components6/data", Buffer.concat([propBlock("SOURCEDESIGNATOR=U1|PATTERN=HDR|X=0mil|Y=0mil"), propBlock("SOURCEDESIGNATOR=U2|PATTERN=HDR|X=787.4016mil|Y=0mil")])],
    ["components6/header", countHeader(2)],
    ["pads6/data", Buffer.concat(pads)],
    ["pads6/header", countHeader(pads.length)],
    ["tracks6/data", Buffer.concat(tracks)],
    ["tracks6/header", countHeader(tracks.length)],
    ["unionnames/data", makeUnionNames([[181, "Interactive Length Tunings 50"]])],
    ["unionnames/header", countHeader(1)],
    ["smartunions/data", realSmartUnions],
    ["smartunions/header", countHeader(2)],
  ]);
  const realBytes = buildCfb(realStreams);
  const realImp = WaffleAltiumIO.read("SensorHubLike.PcbDoc", realBytes);
  const realDoc = realImp.documents[0];
  const realDefs = new Map(realImp.library.map(d => [d.id, d]));

  assert.equal(L.meanders(realDoc).length, 1, "rejects UNIONTYPE=2 via stitching and imports only UNIONTYPE=4");
  const m4 = L.meanders(realDoc)[0];
  assert.equal(m4.source.unionType, 4);
  assert.equal(m4.name, "Interactive Length Tunings 50");
  close(m4.params.miter, 0.25, 1e-6);
  assert.equal(m4.params.sides, 2);
  assert.ok(realDoc.notes.some(n => /Omitted 1 unsupported SmartUnion record/.test(n)), "via stitching reported as unsupported SmartUnion");

  // Untouched Altium accordion remains stale: false despite TARGETLENGTH=35mm != copper-only netLength=24.8mm
  assert.equal(L.meanderStatus(realDoc, realDefs)[0].stale, false);

  // Default retune() preserves copper added length (24.8mm), does NOT jump to pinpair 35mm
  const dDefault = JSON.parse(JSON.stringify(realDoc));
  const rDef = L.retune(dDefault, realDefs, [m4.id]);
  assert.equal(rDef.failed.length, 0, JSON.stringify(rDef.failed));
  L.applyPlan(dDefault, rDef);
  close(L.netLength(dDefault, realDefs, "SIG").length, 24.8, 0.05);

  // Explicit retune() target=26mm succeeds instead of collapsing under TOLERANCE=500mil (12.7mm)
  const dExplicit = JSON.parse(JSON.stringify(realDoc));
  const rExp = L.retune(dExplicit, realDefs, [m4.id], {target: 26.0});
  assert.equal(rExp.failed.length, 0, JSON.stringify(rExp.failed));
  L.applyPlan(dExplicit, rExp);
  close(L.netLength(dExplicit, realDefs, "SIG").length, 26.0, 0.05);

  // Format-2 boundary (translator-provenance + baseCache): imported SmartUnion itemIds/trackIds rebind to UUIDv7,
  // repeated altium-source-copy exports stay byte-identical across separate imports hitting baseCache, and retune works.
  require("../e2e/modules.cjs").load(require("node:path").resolve(__dirname, "../.."));
  const T = globalThis.WaffleTranslators, P = globalThis.WaffleTranslatorProvenance;
  const f2One = T.import([{name: "SensorHubLike.PcbDoc", bytes: realBytes}], {translator: "altium"});
  const f2Doc = f2One.model.documents.find(d => d.kind === "pcb");
  const f2Defs = new Map(f2One.model.library.map(d => [d.id, d]));
  const f2ItemIds = new Set(f2Doc.items.map(i => i.id));
  const f2Meander = L.meanders(f2Doc)[0];
  assert.ok(f2Meander?.source?.itemIds?.length > 0);
  assert.ok(f2Meander.source.itemIds.every(id => f2ItemIds.has(id) && WaffleUUID.isV7(id)),
    "Format-2 provenance must rebind meander.source.itemIds to UUIDv7 doc items");
  assert.equal(L.meanderStatus(f2Doc, f2Defs)[0].stale, false, "Format-2 imported meander stays non-stale");
  const f2Copy1 = T.export("altium-source-copy", f2One.model, {
    scope: "document", documentId: f2Doc.id, original: {name: "SensorHubLike.PcbDoc", bytes: realBytes}, provenance: [f2One.provenance]
  });
  assert.equal(Buffer.compare(Buffer.from(f2Copy1.files[0].bytes), Buffer.from(realBytes)), 0);

  // Second independent Format-2 import (new UUIDv7s, same original bytes -> hits baseCache).
  const f2Two = T.import([{name: "SensorHubLike.PcbDoc", bytes: realBytes}], {translator: "altium"});
  const f2Doc2 = f2Two.model.documents.find(d => d.kind === "pcb");
  assert.notEqual(f2Doc2.items[0].id, f2Doc.items[0].id);
  const f2Copy2 = T.export("altium-source-copy", f2Two.model, {
    scope: "document", documentId: f2Doc2.id, original: {name: "SensorHubLike.PcbDoc", bytes: realBytes}, provenance: [f2Two.provenance]
  });
  assert.equal(Buffer.compare(Buffer.from(f2Copy2.files[0].bytes), Buffer.from(realBytes)), 0);

  // Format-2 meander retune succeeds, stays non-stale, is safely refused by altium-source-copy, and exports/reopens via KiCad.
  const f2Retuned = JSON.parse(JSON.stringify(f2One.model));
  const f2RDoc = f2Retuned.documents.find(d => d.kind === "pcb");
  const f2RDefs = new Map(f2Retuned.library.map(d => [d.id, d]));
  const f2RPlan = L.retune(f2RDoc, f2RDefs, [f2Meander.id], {target: 26.0});
  assert.equal(f2RPlan.failed.length, 0, JSON.stringify(f2RPlan.failed));
  L.applyPlan(f2RDoc, f2RPlan);
  assert.equal(L.meanderStatus(f2RDoc, f2RDefs)[0].stale, false);
  assert.throws(() => T.export("altium-source-copy", f2Retuned, {
    scope: "document", documentId: f2RDoc.id, original: {name: "SensorHubLike.PcbDoc", bytes: realBytes}, provenance: [f2One.provenance]
  }), /Removing a member of an Altium union|lengthTuning field changed|No free source track matches/);
  const f2Kicad = T.export("kicad", f2Retuned, {scope: "document", documentId: f2RDoc.id});
  const f2Reopened = T.import(f2Kicad.files.map(f => ({name: f.name, bytes: f.bytes || Buffer.from(f.text)})), {translator: "kicad"});
  const f2ReDoc = f2Reopened.model.documents.find(d => d.kind === "pcb");
  const f2ReDefs = new Map(f2Reopened.model.library.map(d => [d.id, d]));
  close(L.netLength(f2ReDoc, f2ReDefs, "SIG").length, 26.0, 0.05);

  // Waffle-created meander source.trackId / partnerTrackId also rebind under Format-2 adoptIdentities.
  const wDoc = JSON.parse(JSON.stringify(realDoc));
  const trA = wDoc.items.find(i => i.kind === "track" && !i.sourcePour);
  const trB = wDoc.items.find(i => i.kind === "track" && !i.sourcePour && i.id !== trA.id) || trA;
  (wDoc.lengthTuning ||= {version: 1, groups: [], targets: {}}).meanders = [{
    id: "m-waffle", kind: "pair", name: "Pair", net: trA.net || "SIG", layer: trA.layer,
    source: {origin: "waffle", trackId: trA.id, a: [0, 0], b: [5, 0], partnerTrackId: trB.id, pa: [0, 1], pb: [5, 1]},
    params: {style: "trombone", amplitude: 1, spacing: 0.5, miter: 0.25}, added: 1
  }];
  const wProj = A.project("WaffleMeander", realImp.library); wProj.documents = [wDoc];
  const wProv = {version: 1, files: [{path: "b.PcbDoc", sha256: "a".repeat(64), documents: [wDoc.id], library: wProj.library.map(d => d.id)}]};
  const wSep = P.separate(JSON.parse(JSON.stringify(wProj)), wProv);
  P.adoptIdentities(wSep, wProv);
  const adoptedDoc = wSep.documents[0];
  const adoptedM = adoptedDoc.lengthTuning.meanders.find(m => m.id === "m-waffle");
  assert.ok(adoptedM);
  assert.ok(WaffleUUID.isV7(adoptedM.source.trackId) && adoptedDoc.items.some(i => i.id === adoptedM.source.trackId));
  assert.ok(WaffleUUID.isV7(adoptedM.source.partnerTrackId) && adoptedDoc.items.some(i => i.id === adoptedM.source.partnerTrackId));

  // Deleting an unrelated free track BEFORE a SmartUnion shifts tracks6/data indices (plan.renamed);
  // both Format-1 WaffleSourceCopy and Format-2 altium-source-copy preserve SmartUnion alignment cleanly.
  {
    const sTracks = [
      makeTrack(0, 20, 15, 20, 0.2, 1, 0),
      [[0, 0], [4, 0]], [[4, 0], [4, -1.2]], [[4, -1.2], [5, -1.2]], [[5, -1.2], [5, 0]], [[5, 0], [20, 0]]
    ];
    const flatTracks = [sTracks[0], ...sTracks.slice(1).map(([a, b]) => makeTrack(a[0], a[1], b[0], b[1], 0.15, 0, 5))];
    const sPads = [makePad(0, 0, 0, 0, "1"), makePad(20, 0, 0, 1, "1"), makePad(0, 20, 1, 0, "4"), makePad(15, 20, 1, 1, "4")];
    const shiftedBytes = buildCfb(new Map([
      ["board6/data", propBlock("VX0=-100mil|VY0=-1000mil|VX1=1000mil|VY1=-1000mil|VX2=1000mil|VY2=1000mil|VX3=-100mil|VY3=1000mil|KIND0=0|KIND1=0|KIND2=0|KIND3=0")],
      ["nets6/data", Buffer.concat([propBlock("NAME=SIG"), propBlock("NAME=FREE")])],
      ["nets6/header", countHeader(2)],
      ["components6/data", Buffer.concat([propBlock("SOURCEDESIGNATOR=U1|PATTERN=HDR|X=0mil|Y=0mil"), propBlock("SOURCEDESIGNATOR=U2|PATTERN=HDR|X=787.4016mil|Y=0mil")])],
      ["components6/header", countHeader(2)],
      ["pads6/data", Buffer.concat(sPads)],
      ["pads6/header", countHeader(sPads.length)],
      ["tracks6/data", Buffer.concat(flatTracks)],
      ["tracks6/header", countHeader(flatTracks.length)],
      ["smartunions/data", propBlock([
        "SELECTION=FALSE", "LAYER=TOP", "LOCKED=FALSE", "UNIONINDEX=5", "UNIONTYPE=1", "FUNIONINDEX=5",
        "STYLE=Accordion", "AMPLITUDE=" + ticks(1.2), "GAP=" + ticks(0.35)
      ].join("|"))],
      ["smartunions/header", countHeader(1)]
    ]));
    const f1Imp = WaffleAltiumIO.read("Shifted.PcbDoc", shiftedBytes);
    const f1Doc = JSON.parse(JSON.stringify(f1Imp.documents[0]));
    f1Doc.items = f1Doc.items.filter(i => i.net !== "FREE");
    const f1Copy = WaffleSourceCopy.prepare(f1Doc, f1Imp.library, shiftedBytes);
    const f1Re = WaffleAltiumIO.read("Shifted-edited.PcbDoc", f1Copy.bytes);
    assert.ok(!f1Re.documents[0].items.some(i => i.net === "FREE"));
    assert.equal(L.meanderStatus(f1Re.documents[0], new Map(f1Re.library.map(d => [d.id, d])))[0].stale, false);

    const f2Shifted = T.import([{name: "Shifted.PcbDoc", bytes: shiftedBytes}], {translator: "altium"});
    const f2Model = JSON.parse(JSON.stringify(f2Shifted.model)), f2SDoc = f2Model.documents.find(d => d.kind === "pcb");
    f2SDoc.items = f2SDoc.items.filter(i => i.net !== "FREE");
    const f2CopyShifted = T.export("altium-source-copy", f2Model, {
      scope: "document", documentId: f2SDoc.id, original: {name: "Shifted.PcbDoc", bytes: shiftedBytes}, provenance: [f2Shifted.provenance]
    });
    const f2ReShifted = T.import([{name: f2CopyShifted.files[0].name, bytes: f2CopyShifted.files[0].bytes}], {translator: "altium"});
    const f2ReSDoc = f2ReShifted.model.documents.find(d => d.kind === "pcb");
    assert.ok(!f2ReSDoc.items.some(i => i.net === "FREE"));
    assert.equal(L.meanderStatus(f2ReSDoc, new Map(f2ReShifted.model.library.map(d => [d.id, d])))[0].stale, false);
  }
}

console.log("PASS Altium SmartUnion accordion import, parametric storage, retune, and pcb-patch/source-copy checks");
