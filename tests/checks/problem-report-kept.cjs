"use strict";
// The Problems report (WaffleChecks.problemReport) keeps each document's count and whether any finding is
// an error from one publication to the next, at the cost of the layers that published (checks.js
// regroup). Seeded random publications, clears and republications of engines' findings on two documents
// and the project, with findings that merge across engines (the same object under a merged check),
// findings one engine reports twice, waived board findings and findings that merge with nothing; after
// each, the kept count and error flag must equal those of the merged list made afresh from every finding
// (report.active, which merges the documents' findings when read), on small lists and on lists of
// thousands.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "diagnostics", "checks"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const K = WaffleChecks;
const project = {name: "Report", documents: [{id: "b1", kind: "pcb", items: []}, {id: "b2", kind: "pcb", items: []}]};
// Checks that merge (MERGES in checks.js) and ones that do not.
const merged = ["layout.holeToHole", "layout.fab.holeToHole", "layout.silkToMask", "layout.fab.silkPad", "layout.hint.silk", "layout.fab.acid", "layout.hint.acuteAngle"];
const plain = ["layout.clearance", "layout.width", "layout.unrouted"];
const severities = ["fatal", "error", "warning", "hint"];
const adapt = x => ({...x, objects: x.objects.map(id => ({id, doc: x.doc}))});
let checked = 0;
for (const [size, steps, seed0] of [[12, 400, 3], [2500, 60, 9]]) {
  let seed = seed0;
  const rnd = k => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  const pick = list => list[rnd(list.length)];
  for (const doc of ["b1", "b2", "project"]) for (const source of ["drc", "dfm", "insights", "drc-waived", "erc"]) K.clear(doc, source);
  let serial = 0;
  const finding = (doc, source) => {
    // (On the small lists only a merged finding is ever an error.)
    const check = rnd(3) ? pick(merged) : pick(plain), objects = [String(rnd(Math.max(4, size / 4)))];
    const severity = size < 100 && plain.includes(check) ? pick(["warning", "hint"]) : pick(severities);
    return {key: source + ":" + serial++, check, doc: doc === "project" ? pick(["b1", "b2"]) : doc, source, severity, domain: "layout", text: "x", at: [], objects};
  };
  const lists = new Map();
  for (let k = 0; k < steps; k++) {
    const doc = pick(["b1", "b2", "project"]), source = pick(["drc", "dfm", "insights", "drc-waived", "erc"]), op = rnd(6), key = doc + "|" + source;
    if (op === 0) { K.clear(doc, source); lists.delete(key); }
    else if (op === 1 && lists.has(key)) {
      // The same findings again in a new list, and a list with one finding more.
      const list = rnd(2) ? lists.get(key).slice() : [...lists.get(key), finding(doc, source)];
      lists.set(key, list); K.publish(doc, source, list, adapt);
    } else {
      const list = Array.from({length: rnd(size) + 1}, () => finding(doc, source));
      // One engine's finding twice over (two acid traps on one track): it counts twice.
      if (rnd(3) === 0 && list.length) list.push({...list[0], key: source + ":" + serial++});
      lists.set(key, list); K.publish(doc, source, list, adapt);
    }
    if (rnd(4)) continue;
    const report = K.problemReport(project), active = report.active;
    assert.equal(report.total, active.length, "step " + k + ": the count kept equals the merged list's");
    assert.equal(report.bad, active.some(v => v.severity === "fatal" || v.severity === "error"), "step " + k + ": whether any is an error");
    checked++;
  }
}
console.log("problem-report-kept: ok (" + checked + " reports)");
