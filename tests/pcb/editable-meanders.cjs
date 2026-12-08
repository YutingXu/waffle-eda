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
  "viastack", "land-contours", "rules", "timing-vision", "xsignals", "length-tuning"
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
  L.inspector({}, {doc, defs, project:null, ui:mockUi, edit:fn => { editRuns++; fn(); }, info:() => {}, select:() => {}, meanderId:def.id});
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
  L.inspector(panel, {doc, defs, project:null, ui, edit:fn => { edits++; fn(); }, info:m => { infoMsg = m; }, select:() => {}, meanderId:def.id});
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

  // Waffle.pruneOrphanMeanders works even when tracks are removed directly without removedIds.
  doc.items = doc.items.filter(i => i.id !== "t1");
  assert.equal(A.pruneOrphanMeanders(doc), 1);
  assert.equal(L.meanders(doc).length, 0);
}

console.log("PASS editable length-tuning objects: window preservation, canvas resize handles, editable inspector, removal & cleanup.");
