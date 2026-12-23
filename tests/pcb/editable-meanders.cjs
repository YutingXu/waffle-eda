"use strict";
// Post-placement editable length-tuning objects: preserved drag window,
// canvas grip handles (resize start/end/amplitude), editable inspector fields,
// multi-meander hit resolution, orphan cleanup, and model validation.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "geometry", "resolved-geometry-curves", "model", "pcb-appearance", "spatial",
  "signals", "design-query-record", "design-query-parser", "design-query-context",
  "design-query-geometry", "design-query", "impedance", "stackup-materials", "stackup",
  "viastack", "land-contours", "rules", "timing-vision", "xsignals", "length-tuning", "length-tuning-ui"
]) {
  require(appFile(m + ".js"));
}

const A = Waffle, L = WaffleLength;

function makeBoard() {
  const doc = A.sheet("pcb", "MeanderEdit");
  doc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
  doc.items.push(
    {id:"p1", kind:"pad", x:5, y:20, w:1, h:1, layer:"Top", number:"1", net:"SIG1"},
    {id:"t1", kind:"track", points:[[5, 20], [55, 20]], width:0.2, layer:"Top", net:"SIG1"},
    {id:"p2", kind:"pad", x:55, y:20, w:1, h:1, layer:"Top", number:"2", net:"SIG1"}
  );
  return doc;
}

// 1. Interactive begin() -> commit() preserves dragged window [w0, w1] & alignment.
{
  const doc = makeBoard(), defs = new Map();
  const sess = L.begin(doc, defs, {trackId:"t1", at:[15, 20], target:58, amplitude:1.5, gap:0.4, style:"accordion"});
  sess.move([35, 22]);
  const plan = sess.commit();
  assert.equal(plan.meanders.set.length, 1);
  const def = plan.meanders.set[0];
  assert.ok(Array.isArray(def.source.window) && def.source.window.length === 2);
  // Dragged from x=15 (t=10) to x=35 (t=30) along the 50 mm segment!
  assert.ok(Math.abs(def.source.window[0] - 10) < 0.01, "window start preserved: " + def.source.window[0]);
  assert.ok(Math.abs(def.source.window[1] - 30) < 0.01, "window end preserved: " + def.source.window[1]);
  L.applyPlan(doc, plan);

  // 2. Post-placement grips & direct handle resize (end handle + amplitude handle).
  const grips = L.meanderGrips(doc, def.id);
  assert.ok(grips && grips.handles.length === 3);
  const endH = grips.handles.find(h => h.name === "end");
  const ampH = grips.handles.find(h => h.name === "amplitude");
  assert.ok(Math.abs(endH.at[0] - 35) < 0.01);

  const hitEnd = L.resizeAt(doc, [doc.items.find(i => i.id === "t1").id], endH.at, 0.5);
  assert.equal(hitEnd?.handle, "end");
  const rSess = L.beginResize(doc, defs, def.id, "end");
  const step1 = rSess.move([45, 20]);
  assert.ok(Math.abs(step1.window[1] - 40) < 0.01);
  const rPlan = rSess.commit();
  L.applyPlan(doc, rPlan);
  const afterEnd = L.meanderById(doc, def.id);
  assert.ok(Math.abs(afterEnd.source.window[1] - 40) < 0.01, "resized window end persisted");

  const grips2 = L.meanderGrips(doc, def.id);
  const ampH2 = grips2.handles.find(h => h.name === "amplitude");
  const hitAmp = L.resizeAt(doc, ["t1"], ampH2.at, 0.5);
  assert.equal(hitAmp?.handle, "amplitude");
  const aSess = L.beginResize(doc, defs, def.id, "amplitude");
  aSess.move([30, 17]); // drag to -Y side, amplitude 3 mm
  const aPlan = aSess.commit();
  L.applyPlan(doc, aPlan);
  const afterAmp = L.meanderById(doc, def.id);
  assert.equal(afterAmp.params.side, -1, "pulling amplitude handle across baseline flips side");
  assert.ok(Math.abs(afterAmp.params.amplitude - 3) < 0.01, "amplitude resized to 3 mm");

  // 3. Editable inspector fields retune meander in place (pattern style, gap, target).
  globalThis.WaffleNavCommon = {el: () => ({append: () => {}})};
  const edited = {};
  const mockUi = {
    section: () => ({append: () => {}}),
    row: () => {},
    field: (_s, label, val, onChange) => { edited[label] = {val, onChange}; },
    button: (label, fn) => { edited["btn:" + label] = fn; return {}; }
  };
  let editRuns = 0;
  WaffleLengthUI.inspector({}, {doc, defs, project:null, ui:mockUi, edit:fn => { editRuns++; fn(); }, info:() => {}, select:() => {}, meanderId:def.id});
  assert.ok(edited["Pattern"] && edited["Amplitude"] && edited["Gap"] && edited["Target"]);
  edited["Pattern"].onChange("sawtooth");
  assert.equal(editRuns, 1);
  assert.equal(L.meanderById(doc, def.id).params.style, "sawtooth");

  // 4. Remove meander collapses track cleanly back to baseline and deletes record.
  edited["btn:Remove meander"]();
  assert.equal(L.meanders(doc).length, 0);
  assert.deepEqual(doc.items.find(i => i.id === "t1").points, [[5, 20], [55, 20]]);

  // 5. cleanupMeanders drops orphan records when track is deleted.
  const sess2 = L.begin(doc, defs, {trackId:"t1", at:[10, 20], target:56, amplitude:1.2, gap:0.4});
  sess2.move([40, 22]);
  L.applyPlan(doc, sess2.commit());
  assert.equal(L.meanders(doc).length, 1);
  assert.equal(L.cleanupMeanders(doc, ["t1"]), 1);
  assert.equal(L.meanders(doc).length, 0);

  // 6. Model validation rejects malformed lengthTuning.meanders.
  const pBad = {version:2, units:"mm", documents:[doc], definitions:[]};
  doc.lengthTuning = {version:1, meanders:[{id:"", source:null}]};
  assert.throws(() => A.validate(pBad));
}

// 7. Multi-meander hit resolution on a shared track, partnerTrackId hit testing, and bogus groupId guard.
{
  const doc = A.sheet("pcb", "MultiMeander");
  doc.outline = [[0, 0], [110, 0], [110, 50], [0, 50]];
  doc.items.push(
    {id:"p1", kind:"pad", x:5, y:20, w:1, h:1, layer:"Top", number:"1", net:"SIGM"},
    {id:"t1", kind:"track", points:[[5, 20], [95, 20]], width:0.2, layer:"Top", net:"SIGM", groupId:"meander:nonexistent_copy"},
    {id:"p2", kind:"pad", x:95, y:20, w:1, h:1, layer:"Top", number:"2", net:"SIGM"}
  );
  const defs = new Map();
  // First meander: x = 15..35 (window [10, 30])
  const s1 = L.begin(doc, defs, {trackId:"t1", at:[15, 20], target:96, amplitude:1.5, gap:0.4, style:"accordion"});
  s1.move([35, 22]);
  const p1 = s1.commit();
  const m1 = p1.meanders.set[0];
  L.applyPlan(doc, p1);

  // Second meander on the SAME track: x = 60..80 (window [45, 65] on current baseline segment? Locate on remaining long straight sub-segment)
  const trBefore2 = doc.items.find(i => i.id === "t1");
  const curLen = L.netLength(doc, defs, "SIGM").length;
  const s2 = L.begin(doc, defs, {trackId:"t1", at:[60, 20], target:curLen + 5, amplitude:1.5, gap:0.4, style:"accordion"});
  s2.move([80, 22]);
  const p2 = s2.commit();
  const m2 = p2.meanders.set[0];
  L.applyPlan(doc, p2);

  assert.equal(L.meanders(doc).length, 2);
  const selList = L.meandersOfSelection(doc, ["t1"]);
  assert.equal(selList.length, 2, "meandersOfSelection returns both meanders sharing a track");
  assert.equal(selList[0], m1.id);
  assert.equal(selList[1], m2.id);

  // Bogus copied groupId ("meander:nonexistent_copy") does not override real meanders or leak bogus id.
  const g1 = L.meanderGrips(doc, m1.id), g2 = L.meanderGrips(doc, m2.id);
  assert.equal(L.meanderOfItem(doc, trBefore2, g1.handles[0].at), m1.id);
  const trAfter2 = doc.items.find(i => i.id === "t1");
  assert.equal(L.meanderOfItem(doc, trAfter2, g1.handles[1].at), m1.id);
  assert.equal(L.meanderOfItem(doc, trAfter2, g2.handles[0].at), m2.id);
  assert.equal(L.meanderOfItem(doc, trAfter2, g2.handles[1].at), m2.id);
  assert.equal(L.meanderOfSelection(doc, ["t1"], g2.handles[1].at), m2.id);

  // resizeAt hits handles on the 2nd meander too.
  const endH2 = g2.handles.find(h => h.name === "end");
  const hit2 = L.resizeAt(doc, ["t1"], endH2.at, 0.5);
  assert.equal(hit2?.meanderId, m2.id);
  assert.equal(hit2?.handle, "end");

  // drawSelected draws sleeves/handles for both meanders on the track.
  let rects = 0;
  const mockCtx = {
    save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, fill() {}, stroke() {}, setLineDash() {},
    rect() { rects++; }
  };
  L.drawSelected(mockCtx, doc, new Set(["t1"]), {scale: 10});
  assert.equal(rects, 4, "drawSelected renders start+end handles for both meanders (2*2=4 rects)");
}

// 8. 'start' grip resizing, minSpan clamping, amplitude expanding maxAmplitude, best-effort resize & dedupe.
{
  const doc = makeBoard(), defs = new Map();
  const s = L.begin(doc, defs, {trackId:"t1", at:[15, 20], target:56, amplitude:1.5, maxAmplitude:1.8, gap:0.4, style:"accordion"});
  s.move([40, 22]);
  const p = s.commit();
  const mId = p.meanders.set[0].id;
  L.applyPlan(doc, p);

  const rsStart = L.beginResize(doc, defs, mId, "start");
  const m1 = rsStart.move([20, 20]); // along=15, end stays at 35
  assert.ok(Math.abs(m1.window[0] - 15) < 0.01);
  // Deduplication: perpendicular move keeping exact same window/amplitude returns same result reference.
  const mDup = rsStart.move([20, 23]);
  assert.strictEqual(mDup, m1);
  // minSpan clamping when dragging start past end
  const mClamp = rsStart.move([48, 20]);
  assert.ok(mClamp.window[0] <= mClamp.window[1] - 0.59, "start clamped by minSpan");
  L.applyPlan(doc, rsStart.commit());

  // Amplitude resize expands stale maxAmplitude so copper reaches 4.2 mm!
  const rsAmp = L.beginResize(doc, defs, mId, "amplitude");
  rsAmp.move([30, 24.2]);
  const aPlan = rsAmp.commit();
  assert.ok(L.hasPlanChanges(aPlan));
  L.applyPlan(doc, aPlan);
  const grown = L.meanderById(doc, mId);
  assert.ok(grown.params.maxAmplitude >= 4.19, "maxAmplitude expanded to " + grown.params.maxAmplitude);
  const maxY = Math.max(...doc.items.find(i => i.id === "t1").points.map(pt => pt[1]));
  assert.ok(maxY > 22.5, "copper Y exceeded old maxAmplitude=1.8 cap (reached " + maxY + ")");

  // Best-effort preview + commit when dragging window too short to reach target:
  const shortDoc = makeBoard();
  const sB = L.begin(shortDoc, defs, {trackId:"t1", at:[15, 20], target:60, amplitude:1.5, gap:0.4, style:"accordion"});
  sB.move([40, 22]);
  const pB = sB.commit();
  const mBId = pB.meanders.set[0].id;
  L.applyPlan(shortDoc, pB);
  const rsShort = L.beginResize(shortDoc, defs, mBId, "end");
  const shortStep = rsShort.move([17.5, 20]); // along=12.5 -> span=2.5 mm -> cannot fit +10 mm at amp=1.5
  assert.ok(shortStep.overlay.preview.length > 0, "shortfall resize keeps best-effort live preview");
  assert.ok(shortStep.overlay.gauge.text.includes("short"), "gauge indicates shortfall: " + shortStep.overlay.gauge.text);
  const shortCommit = rsShort.commit();
  assert.ok(L.hasPlanChanges(shortCommit), "shortfall resize commits best-effort plan instead of discarding");
}

// 9. reverse:true retune preserves fixed right anchor, and beginResize clears reverse for align:"start".
{
  const doc = makeBoard(), defs = new Map();
  const s = L.begin(doc, defs, {trackId:"t1", at:[40, 20], target:56, amplitude:1.5, gap:0.4, style:"accordion"});
  const mv = s.move([20, 22]); // t=15 < anchor=35 -> reverse:true, window:[15, 35]
  assert.equal(mv.reverse, true);
  const p = s.commit();
  const def = p.meanders.set[0];
  assert.equal(def.params.reverse, true);
  L.applyPlan(doc, p);

  // Retuning via begin({meanderId}) preserves anchor=35 and reverse:true!
  const rt = L.begin(doc, defs, {meanderId:def.id});
  const rtInit = rt.overlay();
  assert.ok(Math.abs(rtInit.window[0][0] - 20) < 0.01 && Math.abs(rtInit.window[1][0] - 40) < 0.01);
  const rtMv = rt.move([15, 22]);
  assert.equal(rtMv.reverse, true, "reverse retune keeps right anchor fixed");
  assert.ok(Math.abs(rtMv.window[1][0] - 40) < 0.01);
  rt.cancel();

  // Resizing 'end' handle resets reverse:false so copper fills from window[0].
  const rs = L.beginResize(doc, defs, def.id, "end");
  rs.move([45, 20]);
  L.applyPlan(doc, rs.commit());
  assert.equal(L.meanderById(doc, def.id).params.reverse, false);
}

// 10. Pair & skew meanders: side preservation, partnerTrackId hit test, and winOpt in skew retune.
{
  const doc = A.sheet("pcb", "PairSkewMeander");
  doc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
  doc.diffPairs = [{name:"DP", positive:"DP_P", negative:"DP_N"}];
  doc.items.push(
    {id:"pp1", kind:"pad", x:5, y:20, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_P"},
    {id:"tp", kind:"track", points:[[5, 20], [55, 20]], width:0.15, layer:"Top", net:"DP_P"},
    {id:"pp2", kind:"pad", x:55, y:20, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_P"},
    {id:"pn1", kind:"pad", x:5, y:20.4, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_N"},
    {id:"tn", kind:"track", points:[[5, 20.4], [55, 20.4]], width:0.15, layer:"Top", net:"DP_N"},
    {id:"pn2", kind:"pad", x:55, y:20.4, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_N"}
  );
  const defs = new Map();
  const s = L.begin(doc, defs, {trackId:"tp", pair:true, at:[15, 18], target:56, amplitude:1.8, gap:0.4, style:"mitered"});
  s.move([45, 17]); // -Y side -> side = -1
  const plan = s.commit();
  const pairDef = plan.meanders.set[0];
  assert.equal(pairDef.kind, "pair");
  assert.equal(pairDef.params.side, -1, "tunePair preserves side: -1 in committed meander def");
  L.applyPlan(doc, plan);

  // Partner track lookup finds pair meander via source.pa/pb.
  const partnerTr = doc.items.find(i => i.id === pairDef.source.partnerTrackId);
  assert.equal(L.meanderOfItem(doc, partnerTr, [25, 20.4]), pairDef.id);

  // Skew meander honors winOpt during retune() without mutating options.
  const sDoc = A.sheet("pcb", "SkewWin");
  sDoc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
  sDoc.items.push(
    {id:"sp1", kind:"pad", x:5, y:20, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_P"},
    {id:"stp", kind:"track", points:[[5, 20], [55, 20]], width:0.15, layer:"Top", net:"DP_P"},
    {id:"sp2", kind:"pad", x:55, y:20, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_P"},
    {id:"sn1", kind:"pad", x:5, y:20.4, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_N"},
    {id:"stn", kind:"track", points:[[5, 20.4], [55, 20.4]], width:0.15, layer:"Top", net:"DP_N"},
    {id:"sn2", kind:"pad", x:55, y:20.4, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_N"}
  );
  const skSess = L.begin(sDoc, defs, {trackId:"stp", pair:true, skew:true, at:[15, 20], target:52});
  skSess.move([35, 18]);
  const skPlan = skSess.commit();
  const skDef = skPlan.meanders.set[0];
  L.applyPlan(sDoc, skPlan);
  const winArg = [5, 20];
  const skRetune = L.retune(sDoc, defs, [skDef.id], {window: winArg, extra: 1.5});
  assert.equal(skRetune.failed.length, 0, JSON.stringify(skRetune.failed));
  assert.deepEqual(winArg, [5, 20], "tuneSkew does not mutate caller window array");
  L.applyPlan(sDoc, skRetune);
  const skPts = sDoc.items.find(i => i.id === "stp").points.slice(1, -1);
  assert.ok(skPts.every(pt => pt[0] >= 10 - 1e-4 && pt[0] <= 25 + 1e-4), "skew bumps confined within [5, 20] window (world x in [10, 25])");
}

// 11. Inspector capability fields, Miter (%) numeric validation, NaN guard, and Waffle.pruneOrphanMeanders.
{
  const doc = makeBoard(), defs = new Map();
  const s = L.begin(doc, defs, {trackId:"t1", at:[15, 20], target:56, amplitude:1.5, gap:0.4, style:"trombone"});
  s.move([40, 22]);
  const plan = s.commit();
  const def = plan.meanders.set[0];
  L.applyPlan(doc, plan);

  const fields = {}, btns = {};
  let edits = 0, infoMsg = "";
  const panel = {ownerDocument: null, append() {}};
  const ui = {
    section: () => ({append() {}}),
    row: () => {},
    field: (_s, label, val, onChange, opt) => { fields[label] = {val, onChange, opt}; },
    button: (label, fn) => { btns[label] = fn; return {}; },
    actions: (...xs) => ({children: xs})
  };
  WaffleLengthUI.inspector(panel, {doc, defs, project:null, ui, edit:fn => { edits++; fn(); }, info:m => { infoMsg = m; }, select:() => {}, meanderId:def.id});
  assert.equal(fields["Sides"], undefined, "trombone hides incompatible Sides field");
  assert.ok(fields["Miter (%)"], "trombone uses standardized Miter (%) label");
  assert.equal(fields["Miter (%)"].opt.number, true);
  assert.equal(fields["Miter (%)"].opt.numericUnit, "%");
  assert.equal(fields["Miter (%)"].opt.max, 100);
  // NaN input rejected safely before retune/copper edit
  const rejected = fields["Miter (%)"].onChange(NaN);
  assert.equal(rejected, false);
  assert.equal(edits, 0);
  assert.ok(Number.isFinite(L.meanderById(doc, def.id).params.miter));
  assert.ok(doc.items.find(i => i.id === "t1").points.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  assert.ok(infoMsg.length > 0);

  // Waffle.pruneOrphanMeanders and WaffleLength.cleanupMeanders both work without removedIds (full-board scan).
  const copyDoc = JSON.parse(JSON.stringify(doc));
  copyDoc.items = copyDoc.items.filter(i => i.id !== "t1");
  assert.equal(L.cleanupMeanders(copyDoc), 1);
  assert.equal(L.meanders(copyDoc).length, 0);

  doc.items = doc.items.filter(i => i.id !== "t1");
  assert.equal(A.pruneOrphanMeanders(doc), 1);
  assert.equal(L.meanders(doc).length, 0);
}

// 12. R2 regressions: sibling meanders on same track, phantom (0,0) routingIndex, skew net switch,
//     sub-tolerance resize jitter, hitOnly miss, and inspector ctx.edit()===false guard.
{
  const defs = new Map();

  // 12a. Sibling meanders on same straight baseline track (m1 then m2, plus reverse order)
  const makeTwoMeanderDoc = (reverseOrder = false) => {
    const d = A.sheet("pcb", "TwoMeanders");
    d.outline = [[0, 0], [110, 0], [110, 50], [0, 50]];
    d.items.push(
      {id:"p1", kind:"pad", x:5, y:20, w:1, h:1, layer:"Top", number:"1", net:"SIGM"},
      {id:"t1", kind:"track", points:[[5, 20], [95, 20]], width:0.2, layer:"Top", net:"SIGM"},
      {id:"p2", kind:"pad", x:95, y:20, w:1, h:1, layer:"Top", number:"2", net:"SIGM"}
    );
    const place = (at0, at1, add) => {
      const baseLen = L.netLength(d, defs, "SIGM").length;
      const s = L.begin(d, defs, {trackId:"t1", at:at0, target:baseLen + add, amplitude:1.5, gap:0.4, style:"accordion"});
      s.move(at1);
      const p = s.commit();
      L.applyPlan(d, p);
      return p.meanders.set[0].id;
    };
    const m1Id = reverseOrder ? place([60, 20], [80, 22], 6) : place([15, 20], [35, 22], 6);
    const m2Id = reverseOrder ? place([15, 20], [35, 22], 4) : place([60, 20], [80, 22], 4);
    return {d, m1Id, m2Id};
  };

  {
    const {d, m1Id, m2Id} = makeTwoMeanderDoc(false);
    assert.equal(L.meanderOfSelection(d, ["t1"], [90, 90], true), null, "hitOnly returns null when pointer misses all meanders");
    assert.equal(L.meanderOfSelection(d, ["t1"], [90, 90]), m1Id, "default meanderOfSelection still falls back to common[0]");

    const ptsBefore = d.items.find(i => i.id === "t1").points;
    const m2PtsBefore = ptsBefore.filter(pt => pt[0] > 55 && pt[0] < 85);
    assert.ok(m2PtsBefore.length >= 8, "m2 has copper excursions around x=60..80");

    // Resize m1 end handle -> m2 copper and record stay intact and non-stale
    const dResize = JSON.parse(JSON.stringify(d));
    const rs = L.beginResize(dResize, defs, m1Id, "end");
    rs.move([45, 20]);
    const rPlan = rs.commit();
    L.applyPlan(dResize, rPlan);
    assert.equal(L.meanders(dResize).length, 2);
    assert.deepEqual(dResize.items.find(i => i.id === "t1").points.filter(pt => pt[0] > 55 && pt[0] < 85), m2PtsBefore, "resize on m1 preserves m2 copper verbatim");
    assert.deepEqual(L.meanderStatus(dResize, defs).map(s => s.stale), [false, false]);

    // retune single m1 preserves m2; retune all succeeds for both
    const dRetuneOne = JSON.parse(JSON.stringify(d));
    const rOne = L.retune(dRetuneOne, defs, [m1Id]);
    assert.equal(rOne.failed.length, 0, JSON.stringify(rOne.failed));
    L.applyPlan(dRetuneOne, rOne);
    assert.deepEqual(dRetuneOne.items.find(i => i.id === "t1").points.filter(pt => pt[0] > 55 && pt[0] < 85), m2PtsBefore, "single retune preserves sibling copper");
    assert.deepEqual(L.meanderStatus(dRetuneOne, defs).map(s => s.stale), [false, false]);

    const dRetuneAll = JSON.parse(JSON.stringify(d));
    const rAll = L.retune(dRetuneAll, defs);
    assert.equal(rAll.failed.length, 0, JSON.stringify(rAll.failed));
    assert.equal(rAll.fixed.length, 2);
    L.applyPlan(dRetuneAll, rAll);
    assert.deepEqual(L.meanderStatus(dRetuneAll, defs).map(s => s.stale), [false, false]);

    // removeMeanderPlan on m1 leaves m2 intact, non-stale, and retunable
    const dRemOne = JSON.parse(JSON.stringify(d));
    const remOne = L.removeMeanderPlan(dRemOne, [m1Id]);
    L.applyPlan(dRemOne, remOne);
    assert.equal(L.meanders(dRemOne).length, 1);
    assert.equal(L.meanders(dRemOne)[0].id, m2Id);
    assert.deepEqual(dRemOne.items.find(i => i.id === "t1").points.filter(pt => pt[0] > 55 && pt[0] < 85), m2PtsBefore, "removing m1 preserves m2 copper");
    assert.equal(L.meanderStatus(dRemOne, defs)[0].stale, false);
    const postRemRetune = L.retune(dRemOne, defs, [m2Id]);
    assert.equal(postRemRetune.failed.length, 0, JSON.stringify(postRemRetune.failed));

    // removeMeanderPlan on both [m1, m2] restores straight baseline
    const dRemBoth = JSON.parse(JSON.stringify(d));
    L.applyPlan(dRemBoth, L.removeMeanderPlan(dRemBoth, [m1Id, m2Id]));
    assert.equal(L.meanders(dRemBoth).length, 0);
    assert.deepEqual(dRemBoth.items.find(i => i.id === "t1").points, [[5, 20], [95, 20]]);
  }
  {
    // Reverse order: m1 placed first at x=60..80 (spanning whole track), m2 placed second at x=15..35
    const {d, m1Id, m2Id} = makeTwoMeanderDoc(true);
    const rAllRev = L.retune(d, defs);
    assert.equal(rAllRev.failed.length, 0, JSON.stringify(rAllRev.failed));
    assert.equal(rAllRev.fixed.length, 2);
    L.applyPlan(d, rAllRev);
    assert.deepEqual(L.meanderStatus(d, defs).map(s => s.stale), [false, false]);
    const nestedPts = d.items.find(i => i.id === "t1").points.filter(pt => pt[0] > 10 && pt[0] < 40);
    assert.ok(nestedPts.length >= 8);
    const remOuter = L.removeMeanderPlan(d, [m1Id]);
    L.applyPlan(d, remOuter);
    assert.equal(L.meanders(d).length, 1);
    assert.equal(L.meanders(d)[0].id, m2Id);
    assert.deepEqual(d.items.find(i => i.id === "t1").points.filter(pt => pt[0] > 10 && pt[0] < 40), nestedPts, "removing outer m1 preserves nested m2 copper verbatim");
    assert.equal(L.meanderStatus(d, defs)[0].stale, false);
  }

  // 12b. Multi-item Altium meander crossing (0,0) retunes without phantom (0,0) obstacle capsule; beginResize replaces tracks cleanly
  {
    const aDoc = A.sheet("pcb", "AltiumOrigin");
    aDoc.outline = [[-20, -20], [20, -20], [20, 20], [-20, 20]];
    aDoc.items.push(
      {id:"ap1", kind:"pad", x:-4, y:0, w:0.6, h:0.6, layer:"Top", number:"1", net:"ASIG"},
      {id:"at1", kind:"track", points:[[-4, 0], [-1, 0], [-1, 1], [1, 1]], width:0.15, layer:"Top", net:"ASIG", unionId:"u5"},
      {id:"at2", kind:"track", points:[[1, 1], [1, 0], [4, 0]], width:0.15, layer:"Top", net:"ASIG", unionId:"u5"},
      {id:"ap2", kind:"pad", x:4, y:0, w:0.6, h:0.6, layer:"Top", number:"2", net:"ASIG"}
    );
    aDoc.lengthTuning = {version:1, meanders:[{
      id:"am1", kind:"single", name:"AltiumOriginM", net:"ASIG", layer:"Top", width:0.15,
      source:{origin:"altium", itemIds:["at1", "at2"], a:[-4, 0], b:[4, 0], window:[1, 7]},
      params:{style:"accordion", sides:2, amplitude:1.5, gap:0.35, miter:0.5, target:15.5}, added:7.5
    }]};
    const rOrigin = L.retune(JSON.parse(JSON.stringify(aDoc)), defs, ["am1"]);
    assert.equal(rOrigin.failed.length, 0, "multi-item Altium meander crossing (0,0) retunes cleanly: " + JSON.stringify(rOrigin.failed));
    assert.equal(rOrigin.fixed.length, 1);

    // beginResize on multi-item Altium meander produces clean remove+add plan and updated meanderItems
    const rsAlt = L.beginResize(aDoc, defs, "am1", "end");
    rsAlt.move([3.5, 0]);
    const pAlt = rsAlt.commit();
    assert.deepEqual(pAlt.remove.sort(), ["at1", "at2"]);
    assert.equal(pAlt.add.length, 1);
    L.applyPlan(aDoc, pAlt);
    const updatedAlt = L.meanderById(aDoc, "am1");
    assert.equal(updatedAlt.source.origin, "waffle");
    assert.deepEqual(L.meanderItems(aDoc, updatedAlt).map(i => i.id), [pAlt.add[0].id]);
  }

  // 12c. Skew retune switching shorter net preserves straightened old track in plan.modify
  {
    const skDoc = A.sheet("pcb", "SkewSwitch");
    skDoc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
    skDoc.diffPairs = [{name:"DP", positive:"DP_P", negative:"DP_N"}];
    skDoc.items.push(
      {id:"pp1", kind:"pad", x:5, y:20, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_P"},
      {id:"tp", kind:"track", points:[[5, 20], [35, 20]], width:0.15, layer:"Top", net:"DP_P"},
      {id:"pp2", kind:"pad", x:35, y:20, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_P"},
      {id:"pn1", kind:"pad", x:5, y:20.4, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_N"},
      {id:"tn", kind:"track", points:[[5, 20.4], [30, 20.4]], width:0.15, layer:"Top", net:"DP_N"},
      {id:"pn2", kind:"pad", x:30, y:20.4, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_N"}
    );
    const sInit = L.begin(skDoc, defs, {trackId:"tn", at:[10, 20.4], pair:true, skew:true});
    sInit.move([28, 22]);
    const pInit = sInit.commit();
    const skId = pInit.meanders.set[0].id;
    L.applyPlan(skDoc, pInit);
    assert.ok(skDoc.items.find(i => i.id === "tn").points.length > 4);

    // Lengthen DP_N past DP_P so DP_P becomes the shorter net
    skDoc.items.push(
      {id:"tn_ext", kind:"track", points:[[30, 20.4], [42, 20.4]], width:0.15, layer:"Top", net:"DP_N"}
    );
    skDoc.items.find(i => i.id === "pn2").x = 42;
    L.invalidate(skDoc);
    const sSwitch = L.begin(skDoc, defs, {meanderId:skId, pair:true, skew:true});
    sSwitch.move([28, 18]);
    const pSwitch = sSwitch.commit();
    const tnMod = pSwitch.modify.find(m => m.id === "tn");
    const tpMod = pSwitch.modify.find(m => m.id === "tp");
    assert.ok(tnMod, "switched skew retune keeps stripped old track tn in plan.modify");
    assert.deepEqual(tnMod.set.points, [[5, 20.4], [30, 20.4]], "old skew track tn is straightened back to baseline");
    assert.ok(tpMod && tpMod.set.points.length > 2, "new shorter track tp receives skew bumps");
    assert.equal(pSwitch.meanders.set[0].net, "DP_P");
  }

  // 12d. Sub-tolerance rounding jitter during beginResize reports status "within" with zero false shortfall
  {
    const jitterDoc = A.sheet("pcb", "JitterResize");
    jitterDoc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
    jitterDoc.diffPairs = [{name:"JDP", positive:"J_P", negative:"J_N"}];
    jitterDoc.items.push(
      {id:"jp1", kind:"pad", x:5, y:20, w:0.8, h:0.8, layer:"Top", number:"1", net:"J_P"},
      {id:"jtp", kind:"track", points:[[5, 20], [55, 20]], width:0.15, layer:"Top", net:"J_P"},
      {id:"jp2", kind:"pad", x:55, y:20, w:0.8, h:0.8, layer:"Top", number:"2", net:"J_P"},
      {id:"jn1", kind:"pad", x:5, y:20.4, w:0.8, h:0.8, layer:"Top", number:"1", net:"J_N"},
      {id:"jtn", kind:"track", points:[[5, 20.4], [53, 20.4]], width:0.15, layer:"Top", net:"J_N"},
      {id:"jn2", kind:"pad", x:53, y:20.4, w:0.8, h:0.8, layer:"Top", number:"2", net:"J_N"}
    );
    const jInit = L.begin(jitterDoc, defs, {trackId:"jtn", at:[15, 20.4], pair:true, skew:true, target:50});
    jInit.move([40, 22]);
    const jPlan = jInit.commit();
    const jId = jPlan.meanders.set[0].id;
    L.applyPlan(jitterDoc, jPlan);
    const jResize = L.beginResize(jitterDoc, defs, jId, "end");
    for (const x of [35, 38, 42, 46]) {
      const step = jResize.move([x, 20.4]);
      if (step.plan.failed.length) {
        assert.ok(step.plan.failed[0].shortfall > 1e-4, "only real shortfalls above tolerance flag failed: " + JSON.stringify(step.plan.failed));
      } else {
        assert.equal(step.overlay.sleeve.status, "within");
        assert.ok(!step.overlay.gauge.text.includes("short"));
      }
    }
    // Explicit sub-tolerance needOverride (~5e-6 mm shortfall while reached:true)
    const jJitter = L.beginResize(jitterDoc, defs, jId, "end", {needOverride: 2.000005, tolerance: 0.01});
    const jStep = jJitter.move([45, 20.4]);
    assert.equal(jStep.plan.failed.length, 0, "sub-tolerance rounding jitter does not populate plan.failed");
    assert.equal(jStep.overlay.sleeve.status, "within");
    assert.ok(!jStep.overlay.gauge.text.includes("short"), "no false short note: " + jStep.overlay.gauge.text);
  }

  // 12e. inspector() guards ctx.edit() === false on both field edits and removal
  {
    const roDoc = makeBoard();
    const roS = L.begin(roDoc, defs, {trackId:"t1", at:[15, 20], target:56, amplitude:2.0, gap:0.4, style:"accordion"});
    roS.move([35, 22]);
    const roPlan = roS.commit();
    const roId = roPlan.meanders.set[0].id;
    L.applyPlan(roDoc, roPlan);

    const fields = {}, btns = {};
    let infoCalls = [], selectCalls = 0;
    const roUi = {
      section: () => ({append: () => {}}),
      row: () => {},
      field: (_s, label, val, onChange, opt) => { fields[label] = {val, onChange, opt}; },
      button: (label, fn) => { btns[label] = fn; return {}; },
      actions: (...xs) => ({children: xs})
    };
    WaffleLengthUI.inspector({}, {doc:roDoc, defs, project:null, ui:roUi, edit:() => false, info:m => infoCalls.push(m), select:() => { selectCalls++; }, meanderId:roId});
    const ampRes = fields["Amplitude"].onChange(3);
    assert.equal(ampRes, false, "inspector field onChange returns false when ctx.edit returns false");
    assert.equal(L.meanderById(roDoc, roId).params.amplitude, 2.0, "read-only board leaves amplitude untouched");
    assert.equal(selectCalls, 0);
    assert.equal(infoCalls.length, 0);

    btns["Remove meander"]();
    assert.equal(L.meanders(roDoc).length, 1, "read-only board does not remove meander when ctx.edit returns false");
    assert.equal(selectCalls, 0);
    assert.equal(infoCalls.length, 0);
  }
}

// 13. R3 regressions: multi-meander autoTune({retune:true}) preserves sub-segment windows for single & pair meanders.
{
  const defs = new Map();

  // 13a. Single-track multi-meander autoTune keeps m2 in [55, 75] (even when m1 starts near track start [5.2, 20])
  for (const startX of [15, 5.2]) {
    const doc = A.sheet("pcb", "AutoMulti_" + startX);
    doc.outline = [[0, 0], [130, 0], [130, 60], [0, 60]];
    doc.items.push(
      {id:"p1", kind:"pad", x:5, y:20, w:1, h:1, layer:"Top", number:"1", net:"SIGM"},
      {id:"t1", kind:"track", points:[[5, 20], [95, 20]], width:0.2, layer:"Top", net:"SIGM"},
      {id:"p2", kind:"pad", x:95, y:20, w:1, h:1, layer:"Top", number:"2", net:"SIGM"},
      {id:"r1", kind:"pad", x:5, y:40, w:1, h:1, layer:"Top", number:"1", net:"REF"},
      {id:"tr", kind:"track", points:[[5, 40], [118, 40]], width:0.2, layer:"Top", net:"REF"},
      {id:"r2", kind:"pad", x:118, y:40, w:1, h:1, layer:"Top", number:"2", net:"REF"}
    );
    doc.lengthTuning = {version: 1, groups: [{name:"G", members:["SIGM", "REF"], tolerance:0.1}], targets:{}};

    const s1 = L.begin(doc, defs, {trackId:"t1", at:[startX, 20], target:96, amplitude:1.0, maxAmplitude:1.0, gap:0.4, style:"accordion"});
    s1.move([startX + 12, 22]);
    const p1 = s1.commit();
    const m1Id = p1.meanders.set[0].id;
    L.applyPlan(doc, p1);

    const cur = L.netLength(doc, defs, "SIGM").length;
    const s2 = L.begin(doc, defs, {trackId:"t1", at:[60, 20], target:cur + 6, amplitude:1.0, maxAmplitude:1.0, gap:0.4, style:"accordion"});
    s2.move([80, 22]);
    const p2 = s2.commit();
    const m2Id = p2.meanders.set[0].id;
    L.applyPlan(doc, p2);

    const res = L.autoTune(doc, defs, {retune: true});
    assert.equal(res.failed.length, 0, JSON.stringify(res.failed));
    assert.equal(res.plan.meanders.remove.length, 0, "multi-meander autoTune preserves both meanders");
    L.applyPlan(doc, res.plan);

    const ms = L.meanders(doc);
    assert.equal(ms.length, 2);
    const m2 = ms.find(m => m.id === m2Id);
    assert.ok(m2 && m2.source.window[0] >= 54 && m2.source.window[1] <= 76, "m2 keeps window ~[55, 75]: " + JSON.stringify(m2?.source.window));
    const pts = doc.items.find(i => i.id === "t1").points;
    assert.ok(pts.some(p => Math.abs(p[1] - 20) > 0.1 && p[0] >= 60 && p[0] <= 80), "m2 copper stays at x=60..80");
    assert.equal(pts.filter(p => Math.abs(p[1] - 20) > 0.1 && p[0] < startX - 0.5).length, 0, "no teleported excursions before m1");
    assert.ok(Math.abs(L.netLength(doc, defs, "SIGM").length - 113) < 0.1);
    assert.deepEqual(L.meanderStatus(doc, defs).map(s => s.stale), [false, false]);
  }

  // 13b. Multi-meander diff-pair autoTune({retune:true}) relocates both track k and partnerTrack pk (even when partner track points are reversed)
  {
    const pDoc = A.sheet("pcb", "AutoPairMulti");
    pDoc.outline = [[0, 0], [130, 0], [130, 60], [0, 60]];
    pDoc.diffPairs = [{name:"DP", positive:"DP_P", negative:"DP_N"}];
    pDoc.items.push(
      {id:"pp1", kind:"pad", x:5, y:20, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_P"},
      {id:"tp", kind:"track", points:[[5, 20], [95, 20]], width:0.15, layer:"Top", net:"DP_P"},
      {id:"pp2", kind:"pad", x:95, y:20, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_P"},
      {id:"pn1", kind:"pad", x:95, y:20.4, w:0.8, h:0.8, layer:"Top", number:"1", net:"DP_N"},
      {id:"tn", kind:"track", points:[[95, 20.4], [5, 20.4]], width:0.15, layer:"Top", net:"DP_N"},
      {id:"pn2", kind:"pad", x:5, y:20.4, w:0.8, h:0.8, layer:"Top", number:"2", net:"DP_N"}
    );
    pDoc.lengthTuning = {version: 1, groups: [{name:"DP", members:["DP_P", "DP_N"], tolerance:0.1, pairTolerance:0.05}], targets:{"group:DP":110}};

    const s1 = L.begin(pDoc, defs, {trackId:"tp", pair:true, at:[15, 20], target:95, amplitude:1.5, maxAmplitude:1.5, gap:0.4, style:"mitered"});
    s1.move([25, 22]);
    const p1 = s1.commit();
    L.applyPlan(pDoc, p1);

    const cur = L.netLength(pDoc, defs, "DP_P").length;
    const s2 = L.begin(pDoc, defs, {trackId:"tp", pair:true, at:[60, 20], target:cur + 4, amplitude:1.5, maxAmplitude:1.5, gap:0.4, style:"mitered"});
    s2.move([80, 22]);
    const p2 = s2.commit();
    const pm2Id = p2.meanders.set[0].id;
    L.applyPlan(pDoc, p2);

    const res = L.autoTune(pDoc, defs, {retune: true});
    assert.equal(res.failed.length, 0, JSON.stringify(res.failed));
    assert.equal(res.plan.meanders.remove.length, 0);
    L.applyPlan(pDoc, res.plan);

    const ms = L.meanders(pDoc);
    assert.equal(ms.length, 2);
    const pm2 = ms.find(m => m.id === pm2Id);
    assert.ok(pm2 && pm2.source.window[0] >= 54 && pm2.source.window[1] <= 76, "pm2 keeps window ~[55, 75]");
    for (const [tid, baseY] of [["tp", 20], ["tn", 20.4]]) {
      const pts = pDoc.items.find(i => i.id === tid).points;
      assert.ok(pts.some(p => Math.abs(p[1] - baseY) > 0.1 && p[0] < 35), tid + " keeps pm1 excursions");
      assert.ok(pts.some(p => Math.abs(p[1] - baseY) > 0.1 && p[0] >= 60 && p[0] <= 80), tid + " keeps pm2 excursions");
      assert.equal(pts.filter(p => Math.abs(p[1] - baseY) > 0.1 && p[0] < 14).length, 0, tid + " has no excursions before pm1");
    }
    assert.ok(Math.abs(L.netLength(pDoc, defs, "DP_P").length - 110) < 0.1);
    assert.ok(Math.abs(L.netLength(pDoc, defs, "DP_N").length - 110) < 0.1);
    assert.deepEqual(L.meanderStatus(pDoc, defs).map(s => s.stale), [false, false]);
  }
}

// 12. Without removedIds, pruneOrphanMeanders drops what a set of every item's id would: random records naming
// tracks, partners and item lists that are on the board, gone, or missing, items without ids among them.
{
  let seed = 0x3e1;
  const r = () => { seed = (Math.imul(1664525, seed) + 1013904223) >>> 0; return seed / 4294967296; };
  const id = () => r() < .05 ? undefined : "t" + Math.floor(r() * 40);
  let dropped = 0;
  for (let trial = 0; trial < 400; trial++) {
    const items = Array.from({length: Math.floor(r() * 30)}, () => ({id: id(), kind: "track"}));
    const meanders = Array.from({length: 1 + Math.floor(r() * 6)}, (_, k) => ({id: "m" + k, source: {
      ...(r() < .7 && {trackId: id()}), ...(r() < .3 && {partnerTrackId: id()}), ...(r() < .4 && {itemIds: Array.from({length: Math.floor(r() * 4)}, id)})}}));
    const present = new Set(items.map(i => i.id)), gone = x => !present.has(x);
    const want = meanders.filter(d => { const s = d.source; return !(s.trackId && gone(s.trackId) || s.partnerTrackId && gone(s.partnerTrackId) || Array.isArray(s.itemIds) && s.itemIds.length && s.itemIds.every(gone)); }).map(d => d.id);
    const board = {items, lengthTuning: {meanders}};
    const n = A.pruneOrphanMeanders(board);
    assert.equal(n, meanders.length - want.length, "trial " + trial);
    assert.deepEqual((board.lengthTuning.meanders || []).map(d => d.id), want, "trial " + trial);
    dropped += n;
  }
  assert.ok(dropped > 100);
}

// 13. One end of a tuned track is moved or routed again: the record takes the line its pattern still stands on, so that
// the meander can be removed (the track straight again between its present ends) and tuned again. Without its pattern
// it is dropped, which the edit says.
{
  require(appFile("pcb-edit.js"));
  const defs = new Map(), copy = x => JSON.parse(JSON.stringify(x));
  const tuned = (target = 58, o = {}) => {
    const doc = makeBoard();
    L.applyPlan(doc, L.tuneNet(doc, defs, "SIG1", {target, style: "accordion", amplitude: 1.5, gap: .4, ...o}).plan);
    return doc;
  };
  const track = doc => doc.items.find(i => i.id === "t1"), settle = doc => WaffleBoardEdit.settle(doc, {library: [], documents: [doc]}, defs).meanders;
  const removed = doc => { const c = copy(doc), p = L.removeMeanderPlan(c, null, {defs}); assert.deepEqual(p.failed, []); L.applyPlan(c, p); return track(c).points; };
  const ends = {
    "stretched": [p => { p[0] = [3, 17]; }, 3],
    "routed again": [p => { p.splice(0, 1, [3, 17], [5, 19], [6, 20]); }, 4],
    "longer": [p => { p[0] = [2, 20]; }, 2],
    "the other end": [p => { p[p.length - 1] = [58, 24]; }, 3],
    "both ends": [p => { p[0] = [3, 17]; p[p.length - 1] = [58, 24]; }, 4],
  };
  for (const [name, [move, corners]] of Object.entries(ends)) for (const reversed of [false, true]) {
    const doc = tuned(), t = track(doc), what = name + (reversed ? ", reversed" : "");
    if (reversed) t.points.reverse();
    const from = copy(doc);
    if (reversed) { t.points.reverse(); move(t.points); t.points.reverse(); } else move(t.points);
    const first = t.points[0], last = t.points.at(-1), kept = doc.lengthTuning;
    assert.deepEqual(settle(doc), {gone: 0, dropped: 0}, what);
    assert.deepEqual(copy(kept), from.lengthTuning, what + ": the record is replaced, not written to");
    const points = removed(doc);
    assert.deepEqual([points[0], points.at(-1)], [first, last], what);
    assert.ok(points.length <= corners, what + ": straight again, " + JSON.stringify(points));
    const again = L.retune(doc, defs, null, {extra: 4});
    assert.equal(again.fixed.length, 1, what + ": " + again.failed[0]?.reason);
    assert.equal(settle(doc), null, what + ": settled once");
  }
  // The dragged stretch of the track stays where it was on the board.
  {
    const doc = makeBoard(), sess = L.begin(doc, defs, {trackId: "t1", at: [15, 20], target: 58, amplitude: 1.5, gap: .4, style: "accordion"});
    sess.move([35, 22]); L.applyPlan(doc, sess.commit());
    const at = () => L.meanderGrips(doc, L.meanders(doc)[0].id).handles.map(h => h.at.map(n => +n.toFixed(4))), was = at();
    track(doc).points.splice(0, 1, [3, 17], [6, 20]);
    settle(doc); assert.deepEqual(at(), was);
  }
  // Of two meanders on one straight track, the one that was routed away is dropped alone.
  {
    const doc = makeBoard();
    for (const [from, to, target] of [[10, 22, 54], [35, 48, 58]]) {
      const sess = L.begin(doc, defs, {trackId: "t1", at: [from, 20], target, amplitude: 1.5, gap: .4, style: "accordion"});
      sess.move([to, 22]); L.applyPlan(doc, sess.commit());
    }
    const [first, second] = L.meanders(doc).map(m => m.id), t = track(doc);
    assert.ok(second);
    t.points = [[5, 25], [27, 25], ...t.points.filter(p => p[0] > 32)];
    assert.deepEqual(settle(doc), {gone: 0, dropped: 1});
    assert.deepEqual(L.meanders(doc).map(m => m.id), [second]);
    assert.ok(first && removed(doc).length <= 4);
  }
  // The pattern is gone: the record goes, and the edit says so.
  {
    const doc = tuned();
    track(doc).points = [[3, 17], [55, 17], [55, 20]];
    assert.deepEqual(settle(doc), {gone: 0, dropped: 1});
    assert.equal(L.meanders(doc).length, 0);
    assert.equal(A.lostMeanders(1, true), "1 meander can no longer be retuned: its track was changed.");
  }
  // A record from an earlier version that no longer fits: Remove says that the copper stays.
  {
    const doc = tuned(); track(doc).points = [[3, 17], [55, 17], [55, 20]];
    const plan = L.removeMeanderPlan(doc, null, {defs});
    assert.match(plan.failed[0].reason, /keeps its copper/); assert.equal(plan.meanders.remove.length, 1); assert.equal(plan.modify.length, 0);
  }
  // A pair: both tracks, or the record is dropped.
  {
    const pair = () => {
      const doc = A.sheet("pcb", "Pair"); doc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
      for (const [k, net] of ["DP_P", "DP_N"].entries()) doc.items.push({id: net, kind: "track", points: [[5, 20 + k * .4], [55, 20 + k * .4]], width: .2, layer: "Top", net});
      const sess = L.begin(doc, defs, {trackId: "DP_P", at: [30, 20], pair: true, target: 56, amplitude: 1.5, gap: .6});
      sess.move([45, 22]); L.applyPlan(doc, sess.commit());
      assert.equal(L.meanders(doc)[0]?.kind, "pair"); return doc;
    };
    const doc = pair(), on = id => doc.items.find(i => i.id === id).points;
    on("DP_P")[0] = [3, 17]; on("DP_N")[0] = [3, 17.4];
    assert.deepEqual(settle(doc), {gone: 0, dropped: 0});
    const plan = L.removeMeanderPlan(doc, null, {defs}); assert.deepEqual(plan.failed, []);
    assert.deepEqual(plan.modify.map(m => [m.set.points[0], m.set.points.length <= 3]).sort(), [[[3, 17], true], [[3, 17.4], true]].sort());
    const one = pair(); one.items[1].points = [[5, 20.4], [5, 30], [55, 30]];
    assert.deepEqual(settle(one), {gone: 0, dropped: 1});
  }
  // Altium's accordion is a chain of tracks: its line follows the chain's free ends.
  {
    const path = [[5, 20], [16, 20], [16, 22], [18, 22], [18, 20], [55, 20]];
    const altium = () => {
      const doc = A.sheet("pcb", "Altium"); doc.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];
      doc.items = path.slice(1).map((q, i) => ({id: "s" + i, kind: "track", points: [[...path[i]], [...q]], width: .2, layer: "Top", net: "SIG1"}));
      doc.lengthTuning = {version: 1, groups: [], targets: {}, meanders: [{id: "m", kind: "single", name: "Accordion", net: "SIG1", layer: "Top", width: .2,
        source: {origin: "altium", itemIds: doc.items.map(i => i.id), a: [5, 20], b: [55, 20]}, params: {style: "accordion"}, added: 4}]};
      return doc;
    };
    const doc = altium(); assert.equal(settle(doc), null);
    doc.items[0].points[0] = [3, 17]; assert.deepEqual(settle(doc), {gone: 0, dropped: 0});
    L.applyPlan(doc, L.removeMeanderPlan(doc, null, {defs}));
    assert.deepEqual(doc.items.map(i => i.points), [[[3, 17], [16, 20]], [[16, 20], [55, 20]]], "the lead stays as it was routed");
    // Routed again past its first bump: what is left is no chain, so the record goes. Without its first track it is one.
    const cut = altium(); cut.items.splice(1, 3); cut.items[0].points = [[14, 14], [18, 18]]; assert.deepEqual(settle(cut), {gone: 0, dropped: 1});
    // A track of no length on an end (Altium leaves them) does not stand for that end.
    for (const at of [[5, 20], [55, 20]]) {
      const nil = altium(); nil.items.push({...copy(nil.items[0]), id: "nil", points: [at, at]}); nil.lengthTuning.meanders[0].source.itemIds.push("nil");
      nil.items[0].points[0] = [3, 17]; assert.deepEqual(settle(nil), {gone: 0, dropped: 0});
      L.applyPlan(nil, L.removeMeanderPlan(nil, null, {defs}));
      assert.deepEqual(nil.items.filter(i => i.id !== "nil").map(i => i.points), [[[3, 17], [16, 20]], [[16, 20], [55, 20]]]);
    }
    // A pattern whose lead turns a corner lies on no line between its ends: while whole, it goes on joining them.
    const bent = altium(); bent.items[0].points = [[5, 10], [16, 20]]; bent.lengthTuning.meanders[0].source.a = [5, 10]; assert.equal(settle(bent), null);
    bent.items[0].points[0] = [3, 8]; assert.deepEqual(settle(bent), {gone: 0, dropped: 0});
    L.applyPlan(bent, L.removeMeanderPlan(bent, null, {defs})); assert.deepEqual(bent.items.map(i => i.points), [[[3, 8], [55, 20]]]);
    const led = altium(); led.items.shift(); assert.deepEqual(settle(led), {gone: 0, dropped: 0}); assert.deepEqual(led.lengthTuning.meanders[0].source.a, [16, 20]);
    const straight = altium(); straight.items.splice(0, 4); assert.deepEqual(settle(straight), {gone: 0, dropped: 1});
    // Broken in the middle with both ends in place, Remove joins the ends again.
    const inside = altium(); inside.items.splice(2, 1); assert.equal(settle(inside), null);
    L.applyPlan(inside, L.removeMeanderPlan(inside, null, {defs})); assert.deepEqual(inside.items.map(i => i.points), [[[5, 20], [55, 20]]]);
    const none = altium(); none.items = []; assert.deepEqual(settle(none), {gone: 1, dropped: 0});
  }
}

console.log("PASS editable length-tuning objects: window preservation, canvas resize handles, editable inspector, removal & cleanup.");
