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

console.log("PASS editable length-tuning objects: window preservation, canvas resize handles, editable inspector, removal & cleanup.");
