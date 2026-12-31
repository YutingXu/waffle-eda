"use strict";
// Incremental Online DRC delta publication (drc-view.js -> checks.js -> drc-markers.js):
// proves that publishing exact deltas, skipping solo mergeable adaptation, filtering waiver
// candidates, caching footprint boxes, and updating marker tables/cell indices in place
// produce the exact same Problem counts, grouped rows, waiver/dismissal results, marker
// tables, hit-test cells, and painted commands as a fresh uncached publication across edits,
// Undo/Redo, rule changes, waivers, dismissals, DFM merges, multi-pane views, and batch DRC.
// Run: node tests/checks/drc-delta-publish.cjs  |  ./scripts/test-jsc.sh drc-delta-publish
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "nav-common", "spatial", "connectivity", "connectivity-live", "rules", "drc",
  "drc-findings", "dfm-findings", "insights-findings", "diagnostics", "checks", "drc-pours",
  "drc-online", "drc-fixes", "finding-table", "drc-view", "shell/problems-diagnostics/problem-marks",
  "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance",
  "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font",
  "vectorize", "note-fields", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts",
  "drc-worker", "path-record", "pdf", "print"
]) require(appFile(m + ".js"));

const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules;
const V = WaffleDRCView, K = WaffleChecks, M = WaffleDRCMarkers, W = WaffleWaivers;
const F = WaffleFindings;

const r2 = {
  id: "r2", name: "R2",
  footprint: {
    shapes: [
      {kind: "line", points: [[-1.1, -.6], [1.1, -.6], [1.1, .6], [-1.1, .6]], width: .1, layer: "Silk"},
      {kind: "circle", x: -.8, y: -.4, r: .15, layer: "Silk"}
    ],
    pads: [
      {number: "1", x: -.6, y: 0, w: .5, h: .6, shape: "rect", angle: 0},
      {number: "2", x: .6, y: 0, w: .5, h: .6, shape: "rect", angle: 15}
    ]
  }
};
const defs = new Map([[r2.id, r2]]);
const track = (id, net, points, width = .2, layer = "Top") => ({kind: "track", id, net, points, width, layer});
const via = (id, net, x, y) => ({kind: "via", id, net, x, y, diameter: .6, drill: .3, layer: "Multi"});
const part = (id, ref, x, y, nets, angle = 0, mirror = false) =>
  ({kind: "part", id, def: "r2", ref, value: "10k", x, y, angle, mirror, layer: "Top", pinNets: nets});

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };

require("../support/async-suite.cjs")(async () => {
  await test("1. partBox / footprintPoints matches WaffleNavCommon.itemBox across angles and mirroring", async () => {
    const items = [];
    let k = 0;
    for (const angle of [0, 30, 45, 90, 135, 180, 270, -45]) {
      for (const mirror of [false, true]) {
        items.push(part("p" + k, "R" + k, 10 + k * 4, 5 - k, {"1": "A", "2": "B"}, angle, mirror));
        k++;
      }
    }
    const doc = {kind: "pcb", id: "b-box", name: "Box", items, notes: []};
    const project = {format: "atrium", name: "Box", library: [r2], documents: [doc]};
    U.reset(); J.record(project);
    const list = items.map(p => ({type: "silkToMask", id: p.id, at: [p.x + 8, p.y + 8]}));
    const origItemBox = WaffleNavCommon.itemBox;
    const expected = list.map(v => M.box(doc, defs, v));
    let itemBoxCalls = 0;
    WaffleNavCommon.itemBox = (...args) => { itemBoxCalls++; return origItemBox(...args); };
    try {
      const rows = M.visibleList(doc, defs, list, {rev: 1, publication: () => true});
      assert.equal(itemBoxCalls, 0, "standard PCB parts use cached footprintPoints instead of itemBox");
      assert.equal(rows.length, expected.length);
      for (let i = 0; i < expected.length; i++) {
        for (let m = 0; m < 4; m++) {
          assert.ok(Math.abs(rows[i].row.box[m] - expected[i][m]) < 1e-12,
            "part " + i + " coord " + m + ": " + rows[i].row.box[m] + " vs " + expected[i][m]);
        }
      }
      // Finding 6 regression: non-rotated part with non-finite coordinates returns null box (not [NaN,...]), matching itemBox().
      const nanPart = part("p-nan", "RNAN", NaN, 0, {"1": "N1"}, 0, false);
      doc.items.push(nanPart);
      J.record(project, {doc, items: [nanPart]});
      WaffleNavCommon.itemBox = origItemBox;
      const nanRef = WaffleNavCommon.itemBox(doc, defs, nanPart);
      WaffleNavCommon.itemBox = (...args) => { itemBoxCalls++; return origItemBox(...args); };
      const nanRows = M.visibleList(doc, defs, [{type: "silkToMask", id: "p-nan"}], {rev: 2, publication: () => true});
      assert.equal(nanRows[0].row.box, nanRef, "non-finite part placement returns null box matching itemBox");
    } finally {
      WaffleNavCommon.itemBox = origItemBox;
      U.reset();
    }
  });

  await test("2. checks.js incremental tally deltas, meta-only pending, solo mergeable skip, DFM merge, and waiver candidates match full rebuild", async () => {
    const items = [];
    for (let i = 0; i < 80; i++) items.push(track("t" + i, "N" + i, [[i * 2, 0], [i * 2, 5]], .15));
    const doc = {kind: "pcb", id: "b1", name: "Board 1", items, notes: []};
    const project = {format: "atrium", name: "Delta", library: [], documents: [doc]};
    for (const s of ["drc", "drc-waived", "drc-net", "dfm", "insights"]) K.clear("b1", s);

    let adaptCalls = 0;
    const drcHeld = new WeakMap();
    const drcAdapt = Object.assign(v => {
      let x = drcHeld.get(v);
      if (x === undefined) { adaptCalls++; drcHeld.set(v, x = WaffleDRCFindings.fromDRC(v, "b1")); }
      return x;
    }, {
      doc: "b1",
      tally: WaffleDRCFindings.tally,
      soloSource: "drc",
      checkOf: x => x?.type ? "layout." + x.type : null,
      severityOf: x => x.type === "unrouted" || x.warning ? "warning" : "error"
    });
    const dfmAdapt = i => WaffleDFMFindings.fromDFM(i, "b1", "jlcpcb");
    const insAdapt = x => WaffleInsightsFindings.fromInsight(x);

    // Reference oracle: builds a completely fresh uncached report from raw lists + WaffleWaivers.match.
    const oracle = (drcList, waivedList, netList, dfmList, insList) => {
      const merged = F.merge([
        ...drcList.map(v => WaffleDRCFindings.fromDRC(v, "b1")),
        ...netList.map(v => WaffleDRCFindings.fromDRC(v, "b1")),
        ...dfmList.map(dfmAdapt),
        ...insList.map(insAdapt)
      ]);
      const priorWaived = waivedList.map(v => WaffleDRCFindings.fromDRC(v, "b1"));
      const m = W.match(project, merged.concat(priorWaived), {
        complete: (docId, rule) => {
          const src = F.engineOf(rule.check || "");
          return src === "drc" ? drcList.length >= 0 : src === "dfm" ? dfmList.length > 0 : false;
        }
      });
      const hidden = new Set(m.waived.map(x => x.violation));
      const active = merged.filter(v => !hidden.has(v));
      const waived = priorWaived.concat(merged.filter(v => hidden.has(v)));
      return {
        total: active.length + m.stale.length,
        worst: active.some(v => v.severity === "fatal" || v.severity === "error") ? "error"
          : m.stale.length || active.some(v => v.severity === "warning") ? "warning" : active.length ? "hint" : null,
        staleIds: m.stale.map(r => r.id).sort(),
        activeKeys: active.map(v => v.key).sort(),
        waivedKeys: waived.map(v => v.key).sort()
      };
    };

    const assertParity = (label, drcList, waivedList, netList, dfmList, insList) => {
      const rep = K.problemReport(project);
      const {total, worst} = rep;
      const want = oracle(drcList, waivedList, netList, dfmList, insList);
      assert.equal(total, want.total, label + ": total");
      assert.equal(worst, want.worst, label + ": worst");
      assert.deepEqual(rep.stale.map(r => r.id).sort(), want.staleIds, label + ": stale");
      assert.deepEqual(rep.active.map(v => v.key).sort(), want.activeKeys, label + ": active");
      assert.deepEqual(rep.waived.map(v => v.key).sort(), want.waivedKeys, label + ": waived");
    };

    // Initial publication: 400 clearance + 100 silkToMask (mergeable) + 50 width warnings.
    let drcList = [
      ...Array.from({length: 400}, (_, i) => ({type: "clearance", id: "t" + (i % 80), otherId: "t" + ((i + 1) % 80), actual: .1, required: .2, at: [i, 0]})),
      ...Array.from({length: 100}, (_, i) => ({type: "silkToMask", id: "t" + (i % 80), at: [i, 1], subject: {legendPrimitive: "p" + i}})),
      ...Array.from({length: 50}, (_, i) => ({type: "width", id: "t" + (i % 80), warning: true, at: [i, 2]}))
    ];
    let waivedList = [], netList = [{type: "unrouted", id: "t0", title: "Net N0 between A and B", at: [0, 0]}];
    let dfmList = [], insList = [];

    adaptCalls = 0;
    K.publish("b1", "drc", drcList, drcAdapt, {pending: false});
    K.publish("b1", "drc-waived", waivedList, drcAdapt, {waived: true});
    K.publish("b1", "drc-net", netList, drcAdapt, {batch: false});
    const r0 = K.problemReport(project);
    assert.equal(r0.total, 551);
    assert.equal(r0.worst, "error");
    assert.equal(adaptCalls, 0, "solo mergeable checks skip fromDRC adaptation when no other engine reports them");

    // Meta-only pending flip must not adapt anything or change shadowVersion.
    const sv0 = K.shadowVersion();
    const adaptBefore = adaptCalls;
    K.publish("b1", "drc", drcList, drcAdapt, {pending: true});
    const rPending = K.problemReport(project);
    assert.equal(rPending.total, 551);
    assert.equal(adaptCalls, adaptBefore, "meta-only pending publish adapts zero findings");
    assert.equal(K.shadowVersion(), sv0, "meta-only pending publish keeps shadowVersion");

    // Incremental exact delta touching only plain clearance findings keeps shadowVersion and adapts 0 findings.
    const gone1 = drcList.slice(10, 13), added1 = [{type: "clearance", id: "t5", otherId: "t6", actual: .08, required: .2, at: [5, 0]}];
    const drcList2 = drcList.filter(x => !gone1.includes(x)).concat(added1);
    K.publish("b1", "drc", drcList2, drcAdapt, {pending: false}, {from: drcList, gone: gone1, added: added1, exact: true});
    drcList = drcList2;
    const r1 = K.problemReport(project);
    assert.equal(r1.total, 549);
    assert.equal(adaptCalls, adaptBefore, "plain delta adapts zero findings");
    assert.equal(K.shadowVersion(), sv0, "plain delta does not invalidate shadows");

    // Now DFM publishes a silkPad issue on t0 -> soloChecks must promote silkToMask and merge!
    dfmList = [
      {check: "silkPad", level: "error", title: "Silk", text: "overlap", id: "t0", at: [0, 1], actual: .05, required: .15},
      {check: "minHole", level: "warning", title: "Hole", text: "small", id: "t1", at: [2, 1]}
    ];
    K.publish("b1", "dfm", dfmList, dfmAdapt, {});
    assertParity("after DFM publishes overlapping silkPad", drcList, waivedList, netList, dfmList, insList);

    // Incremental DRC delta while DFM is present (removes one silkToMask, adds one silkToMask + one clearance).
    const silkGone = drcList.find(v => v.type === "silkToMask" && v.id === "t1");
    const silkNew = {type: "silkToMask", id: "t0", at: [0, 1], subject: {legendPrimitive: "pNew"}};
    const clearNew = {type: "clearance", id: "t9", otherId: "t10", at: [9, 0]};
    const drcList3 = drcList.filter(x => x !== silkGone).concat([silkNew, clearNew]);
    K.publish("b1", "drc", drcList3, drcAdapt, {pending: false}, {from: drcList, gone: [silkGone], added: [silkNew, clearNew], exact: true});
    drcList = drcList3;
    assertParity("after incremental DRC delta alongside DFM", drcList, waivedList, netList, dfmList, insList);

    // Clear DFM and verify parity.
    dfmList = [];
    K.clear("b1", "dfm");
    assertParity("after clearing DFM", drcList, waivedList, netList, dfmList, insList);

    // Add an insight dismissal + muted check ONLY (no board waivers): must adapt ZERO new DRC findings!
    insList = [
      {check: "neck", kind: "pcb", severity: "tip", message: "Neck", objects: ["t2"], at: [4, 0], doc: "b1", key: "neck:t2"},
      {check: "stub", kind: "pcb", severity: "advice", message: "Stub", objects: ["t3"], at: [6, 0], doc: "b1", key: "stub:t3"}
    ];
    project.insights = {dismissed: {"neck:t2": {doc: "b1", check: "neck", objects: ["t2"]}}, muted: {}};
    K.publish("b1", "insights", insList, insAdapt, {});
    const freshList = drcList.map(v => ({...v})); // fresh objects so any unnecessary adapt would increment adaptCalls
    adaptCalls = 0;
    K.publish("b1", "drc", freshList, drcAdapt, {pending: false});
    drcList = freshList;
    const rIns = K.problemReport(project);
    assert.equal(adaptCalls, 0, "insight dismissal alone adapts zero DRC findings");
    assertParity("with insight dismissal", drcList, waivedList, netList, dfmList, insList);

    // Add a board DRC waiver (while-not-worse) on one clearance violation; must adapt only matching candidates!
    const targetV = drcList.find(v => v.type === "clearance" && v.id === "t5" && v.otherId === "t6");
    WaffleDRCWaivers.add(doc, targetV, {note: "ok"});
    const freshList2 = drcList.map(v => ({...v}));
    adaptCalls = 0;
    K.publish("b1", "drc", freshList2, drcAdapt, {pending: false});
    drcList = freshList2;
    const rWaived = K.problemReport(project);
    assert.ok(adaptCalls > 0 && adaptCalls < 30, "board waiver adapts only candidate findings (" + adaptCalls + " of " + drcList.length + ")");
    assertParity("with board waiver matching active clearance", drcList, waivedList, netList, dfmList, insList);

    // Split board waiver into drc-waived (as drc-view.js does) and verify parity + stale detection.
    const split = WaffleDRCWaivers.split(doc, drcList);
    drcList = split.active;
    waivedList = split.waived.map(x => ({...x.violation, waived: x.waiver}));
    K.publish("b1", "drc", drcList, drcAdapt, {pending: false});
    K.publish("b1", "drc-waived", waivedList, drcAdapt, {waived: true});
    assertParity("with waiver split into drc-waived", drcList, waivedList, netList, dfmList, insList);

    // Make waiver stale by deleting its object.
    doc.items = doc.items.filter(i => i.id !== "t5");
    drcList = drcList.filter(v => v.id !== "t5" && v.otherId !== "t5");
    waivedList = [];
    K.publish("b1", "drc", drcList, drcAdapt, {pending: false});
    K.publish("b1", "drc-waived", waivedList, drcAdapt, {waived: true});
    assertParity("with stale board waiver after object deletion", drcList, waivedList, netList, dfmList, insList);

    // Finding 1 regression: shadowed/merged insight (layout.hint.silk -> layout.silkToMask) muted/dismissed
    // must NOT falsely waive the merged DRC finding or corrupt report.total vs report.active.
    K.clear();
    const docM = {kind: "pcb", id: "b-merge", name: "Merge", items: [track("t0", "N0", [[0, 0], [5, 0]], .15)], notes: []};
    const projM = {format: "atrium", name: "Merge", library: [], documents: [docM], insights: {muted: {silk: true}, dismissed: {}}};
    const silkV = {type: "silkToMask", id: "t0", at: [2, 0], actual: .05, required: .15};
    const hintSilk = {kind: "pcb", check: "silk", severity: "warning", doc: "b-merge", message: "Silk", objects: ["t0"], at: [2, 0], key: "silk:t0"};
    const drcMAdapt = Object.assign(v => WaffleDRCFindings.fromDRC(v, "b-merge"), {
      doc: "b-merge", tally: WaffleDRCFindings.tally, soloSource: "drc",
      checkOf: x => x?.type ? "layout." + x.type : null,
      severityOf: x => x.type === "unrouted" || x.warning ? "warning" : "error"
    });
    K.publish("b-merge", "drc", [silkV], drcMAdapt, {pending: false});
    K.publish("b-merge", "insights", [hintSilk], insAdapt, {});
    const repMuted = K.problemReport(projM);
    assert.deepEqual({total: repMuted.total, active: repMuted.active.length, waived: repMuted.waived.length, worst: repMuted.worst},
      {total: 1, active: 1, waived: 0, worst: "error"},
      "muted shadowed layout.hint.silk must not waive merged DRC layout.silkToMask");
    projM.insights = {muted: {}, dismissed: {"silk:t0": {at: 1}}};
    const repDismissed = K.problemReport(projM);
    assert.deepEqual({total: repDismissed.total, active: repDismissed.active.length, waived: repDismissed.waived.length, worst: repDismissed.worst},
      {total: 1, active: 1, waived: 0, worst: "error"},
      "dismissed shadowed layout.hint.silk must not waive merged DRC layout.silkToMask");

    // Finding 2 regression: DFM published BEFORE DRC (scope.held = [dfm, drc]) with waiver on merged finding
    // must match the exact mergedView object identity in report.active and report.waived.
    K.clear();
    const dfmM = {check: "silkPad", severity: "error", id: "t0", at: [2, 0], actual: .05, limit: .15};
    const dfmMAdapt = i => WaffleDFMFindings.fromDFM(i, "b-merge", "jlcpcb");
    const dfmFinding = dfmMAdapt(dfmM);
    const projOrder = {format: "atrium", name: "Order", library: [], documents: [docM]};
    W.waive(projOrder, dfmFinding, {note: "ok"});
    K.publish("b-merge", "dfm", [dfmM], dfmMAdapt, {});
    K.publish("b-merge", "drc", [silkV], drcMAdapt, {pending: false});
    const repOrder = K.problemReport(projOrder);
    assert.deepEqual({total: repOrder.total, active: repOrder.active.length, waived: repOrder.waived.length, worst: repOrder.worst},
      {total: 0, active: 0, waived: 1, worst: null},
      "DFM published before DRC with waiver on merged silkPad/silkToMask matches oracle");

    // Finding 4 regression: repeated meta-only publishes without problemReport() collapse prev links
    // and still allow a subsequent exact delta publish to recount incrementally.
    K.clear();
    let metaAdaptCalls = 0;
    const metaHeld = new WeakMap();
    const metaAdapt = Object.assign(v => {
      let x = metaHeld.get(v);
      if (x === undefined) { metaAdaptCalls++; metaHeld.set(v, x = WaffleDRCFindings.fromDRC(v, "b-merge")); }
      return x;
    }, {
      doc: "b-merge", tally: WaffleDRCFindings.tally, soloSource: "drc",
      checkOf: x => x?.type ? "layout." + x.type : null,
      severityOf: x => x.type === "unrouted" || x.warning ? "warning" : "error"
    });
    const mBase = [
      {type: "clearance", id: "t0", otherId: "t1", at: [0, 0], actual: .1, required: .2},
      {type: "silkToMask", id: "t0", at: [1, 0], actual: .05, required: .15}
    ];
    K.publish("b-merge", "drc", mBase, metaAdapt, {pending: false});
    assert.equal(K.problemReport({format: "atrium", name: "M", library: [], documents: [docM]}).total, 2);
    for (let k = 0; k < 25; k++) K.publish("b-merge", "drc", mBase, metaAdapt, {pending: k % 2 === 0, seq: k});
    const mNext = [mBase[1], {type: "clearance", id: "t0", otherId: "t2", at: [2, 0], actual: .1, required: .2}, {type: "width", id: "t0", at: [3, 0], actual: .08, required: .15}];
    metaAdaptCalls = 0;
    K.publish("b-merge", "drc", mNext, metaAdapt, {pending: false}, {from: mBase, gone: [mBase[0]], added: [mNext[1], mNext[2]], exact: true});
    assert.equal(K.problemReport({format: "atrium", name: "M", library: [], documents: [docM]}).total, 3);
    assert.equal(metaAdaptCalls, 0, "delta after 25 collapsed meta-only publishes still counts incrementally with 0 fromDRC calls");

    // Finding 5 regression: second tally layer without soloSource (or different soloSource) forces soloConflict recount.
    K.clear();
    const docS = {kind: "pcb", id: "b-merge", name: "Merge", items: [track("t0", "N0", [[0, 0], [5, 0]], .15)], notes: []};
    const projS = {format: "atrium", name: "S", library: [], documents: [docS]};
    K.publish("b-merge", "drc", [silkV], drcMAdapt, {pending: false});
    assert.equal(K.problemReport(projS).total, 1);
    const otherTallyAdapt = Object.assign(i => WaffleDFMFindings.fromDFM(i, "b-merge", "jlcpcb"), {
      doc: "b-merge", tally: () => null
    });
    K.publish("b-merge", "dfm", [dfmM], otherTallyAdapt, {});
    const repMixedTally = K.problemReport(projS);
    assert.equal(repMixedTally.total, 1, "second tally layer without soloSource promotes solo-counted DRC check and merges cleanly");
    assert.equal(repMixedTally.active.length, 1);
    K.clear();
  });

  await test("3. drc-markers.js incremental tableOf + cellIndex matches fresh rebuild across edits, deltas, suffix moves, waivers, filters, and two panes", async () => {
    const items = [];
    for (let i = 0; i < 40; i++) {
      const x = (i % 10) * 6, y = Math.floor(i / 10) * 6;
      items.push(i % 3 === 0 ? part("p" + i, "R" + i, x, y, {"1": "N" + i, "2": "GND"}, (i % 4) * 90)
        : i % 3 === 1 ? via("v" + i, "N" + i, x, y)
        : track("t" + i, "N" + i, [[x, y], [x + 3, y + 1]], .2, i % 2 ? "Top" : "Bottom"));
    }
    const doc = {kind: "pcb", id: "b-inc", name: "Inc", items, notes: []};
    const project = {format: "atrium", name: "Inc", library: [r2], documents: [doc]};
    const spot = it => it.points ? it.points[0].slice() : [it.x, it.y];
    let seed = 17;
    const rnd = n => (seed = (seed * 48271) % 2147483647) % n;
    const mkV = (idx, type = null) => {
      const a = items[idx % items.length], b = items[(idx + 7) % items.length];
      const t = type || ["clearance", "width", "silkToMask", "courtyard", "holeSize"][idx % 5];
      const v = {type: t, id: a.id, at: spot(a), warning: idx % 4 === 0, actual: .1};
      if (t === "clearance" || t === "silkToMask") { v.otherId = b.id; v.otherAt = spot(b); }
      return v;
    };
    let active = Array.from({length: 140}, (_, i) => mkV(i));
    let pours = Array.from({length: 12}, (_, i) => ({type: "pourClearance", id: items[i].id, at: spot(items[i]), poured: true}));
    let list = active.concat(pours);
    let waived = [
      {...mkV(3, "clearance"), waived: {id: "w1"}},
      {...mkV(19, "width"), waived: {id: "w2"}}
    ];
    let pub = () => true;

    const host = {doc: () => doc, defs: () => defs, revision: () => 1, units: () => "mm", project: () => project};
    const freshHost = {...host, revision: () => null};
    const panes = [
      {canvas: {}, scale: 6, x: -5, y: -5, options: {hidden: new Set(), layer: "Top", layerMode: "all"}},
      {canvas: {}, scale: 12, x: 4, y: 2, options: {hidden: new Set(["Bottom"]), layer: "Top", layerMode: "all"}}
    ];
    const renderAndPick = (h, pane, srcList, srcWaived, publication, focused, hover, countFloors = false) => {
      const {canvas, scale, x, y, options} = pane;
      const worldToScreen = ([wx, wy]) => [(wx - x) * scale, (wy - y) * scale];
      const worldViewport = (area, pad = 0) => {
        const [l, t, r, b] = area || [0, 0, 480, 320];
        return [x + (l - pad) / scale, y + (t - pad) / scale, x + (r + pad) / scale, y + (b + pad) / scale];
      };
      const selectable = it => !it?.locked;
      const frame = {canvas, width: 480, height: 320, scale, options, worldToScreen, worldViewport, selectable};
      const rec = WafflePDF.recorder(480, 320);
      const ov = M.renderFor(h, doc, srcList, {focused, hover, waived: srcWaived, publication})?.overlay;
      let floors = 0;
      if (countFloors) Math.floor = n => { floors++; return origFloor(n); };
      try { ov?.(rec.ctx, frame); } finally { if (countFloors) Math.floor = origFloor; }
      const pObj = {
        docId: doc.id,
        canvas: Object.assign(canvas, {getBoundingClientRect: () => ({left: 0, top: 0, width: 480, height: 320})}),
        options,
        view: {scale: () => scale, worldToScreen, worldViewport, selectable}
      };
      const picks = [0, 3, 25, srcList.length - 1].filter(i => i >= 0 && i < srcList.length).map(i => {
        const at = srcList[i].at || srcList[i].otherAt || [0, 0];
        const [sx, sy] = worldToScreen(at);
        const g = M.groupAt(h, pObj, srcList, sx, sy, srcWaived, publication, focused, hover);
        return g && {v: g.v, members: g.members, at: g.at, boxes: g.boxes};
      });
      return {ink: rec.list, damage: ov?.panDamage(frame, 8, -4) || [], picks, floors};
    };

    U.reset(); J.record(project);
    let focused = null, hover = null, incrementalHits = 0;
    const origFloor = Math.floor;
    // Initial warm render on both panes
    for (const p of panes) {
      const a = renderAndPick(host, p, list, waived, pub, focused, hover);
      const b = renderAndPick(freshHost, {...p, canvas: {}}, list, waived, null, focused, hover);
      assert.deepEqual({ink: a.ink, damage: a.damage, picks: a.picks}, {ink: b.ink, damage: b.damage, picks: b.picks}, "initial parity");
    }

    // 40 incremental edits + Undo/Redo-like moves + suffix-preserving deltas + pane skipping!
    for (let step = 0; step < 40; step++) {
      const prevList = list;
      const target = items[rnd(items.length)];
      if (target.points) target.points = target.points.map(([px, py]) => [px + .4, py - .2]);
      else { target.x += .4; target.y -= .2; }
      if (step % 7 === 0) target.locked = !target.locked;
      J.record(project, {doc, items: [target]});

      // Alternate between suffix-preserving middle removals + tail appends and swap-remove in-place replacements (like drc-fixes.js).
      if (step % 4 === 1 && active.length > 6) {
        const idx = 1 + rnd(active.length - 4);
        const goneItem = active[idx], movedTail = active.pop(), freshItem = mkV(step * 13 + 200);
        active[idx] = movedTail;
        active.push(freshItem);
        list = active.concat(pours);
        pub = () => true;
        pub.delta = {
          from: prevList,
          gone: [goneItem, movedTail],
          added: [],
          replaced: [[goneItem, movedTail], [movedTail, freshItem]],
          exact: true,
          tail: true
        };
      } else {
        const rmStart = rnd(Math.max(1, active.length - 5));
        const rmCount = Math.min(1 + rnd(3), active.length - 1);
        const goneActive = active.splice(rmStart, rmCount);
        const addedActive = Array.from({length: 1 + rnd(3)}, (_, j) => mkV(step * 13 + j + 200));
        active = active.concat(addedActive);
        list = active.concat(pours);
        pub = () => true;
        pub.delta = {
          from: prevList,
          gone: goneActive.concat(pours),
          added: addedActive.concat(pours),
          exact: true,
          tail: true
        };
      }
      if (step % 5 === 0) focused = active.find(v => v.type === "courtyard") || active[0];
      else if (step % 5 === 2) focused = null;
      hover = step % 3 === 0 ? active[rnd(active.length)] : null;

      // Pane 0 renders every step; Pane 1 skips odd steps so it replays multi-step logs!
      for (let pi = 0; pi < panes.length; pi++) {
        if (pi === 1 && step % 2 === 1) continue;
        const kept = renderAndPick(host, panes[pi], list, waived, pub, focused, hover, pi === 0);
        if (pi === 0 && step >= 1 && kept.floors < list.length) incrementalHits++;
        const fresh = renderAndPick(freshHost, {...panes[pi], canvas: {}}, list, waived, null, focused, hover);
        assert.deepEqual({ink: kept.ink, damage: kept.damage, picks: kept.picks}, {ink: fresh.ink, damage: fresh.damage, picks: fresh.picks},
          "step " + step + " pane " + pi + " exact parity with fresh rebuild");
      }
    }
    assert.ok(incrementalHits >= 20, "incremental cellIndex avoided full re-binning on " + incrementalHits + "/39 steps");
    U.reset();
  });

  await test("4. WaffleDRCView end-to-end hosted worker delta publication, Undo/Redo, rule change, waivers, and redraw suppression", async () => {
    const project = A.project("HostedDelta");
    const doc = project.documents.find(d => d.kind === "pcb");
    doc.outline = [[-2, -2], [180, -2], [180, 40], [-2, 40]];
    // 20 spaced pairs of close tracks so moving one pair only re-checks its local neighbourhood.
    for (let k = 0; k < 20; k++) {
      const x = 4 + k * 8;
      doc.items.push(
        track("ta" + k, "NA" + k, [[x, 2], [x, 10]], .2),
        track("tb" + k, "NB" + k, [[x + .3, 2], [x + .3, 10]], .2)
      );
    }
    doc.items.push({id: "silk1", kind: "text", layer: "TopOverlay", x: 4, y: 34, text: "rev1", height: 1});
    const book = R.migrate(R.create());
    book.list = book.list.filter(r => r.type === "clearance" || r.type === "width");
    Object.assign(book.list.find(r => r.type === "clearance"), {gap: .5, id: "cl"});
    R.store(doc, project, book);

    const events = new Map(), emit = (n, ...a) => { for (const fn of events.get(n) || []) fn(...a); };
    let waiting = [], from = null, redraws = 0;
    const saved = {
      window: globalThis.window, document: globalThis.document, startPage: globalThis.WaffleStartPage,
      liveClient: globalThis.WaffleLivePourClient, checksPublish: K.publish
    };
    const publishedDeltas = [];
    const origPublish = K.publish;
    const wrappedChecks = Object.assign(Object.create(null), K, {
      publish(scope, source, raw, adapt, meta, change) {
        if (scope === doc.id && source === "drc") {
          publishedDeltas.push({len: raw?.length || 0, pending: !!meta?.pending, exact: !!change?.exact, gone: change?.gone?.length ?? null, added: change?.added?.length ?? null});
        }
        return origPublish(scope, source, raw, adapt, meta, change);
      }
    });
    const savedChecks = globalThis.WaffleChecks;
    globalThis.WaffleChecks = wrappedChecks;
    globalThis.window = globalThis;
    globalThis.document = {getElementById: () => null, addEventListener() {}, removeEventListener() {}};
    globalThis.WaffleStartPage = {isOpen: () => false};
    globalThis.WaffleLivePourClient = {
      check(d, lib, p, still, options) {
        return new Promise((resolve, reject) => waiting.push(async () => {
          const ch = from == null ? null : J.recordedChanges(d, from, 8192);
          const r = still() && await WaffleDRCWorker.check(p, d, lib,
            {...options, preferences: {}, from: ch ? from : null},
            {reader: J, ids: ch?.ids, items: ch?.items});
          if (r && options.operation === "online") from = options.version.seq;
          if (still()) resolve({...r, worker: 1});
          else reject(Object.assign(Error("Cancelled"), {cancelled: true}));
        }));
      }
    };

    const defs = new Map();
    const host = {
      project: () => project, doc: () => doc, panes: () => [{docId: doc.id}],
      docById: id => project.documents.find(d => d.id === id),
      defs: () => defs, units: () => "mm", revision: () => 0,
      invalidate() { redraws++; }, invalidateDocument() { redraws++; },
      registerAction() {}, addRenderer() {}, info() {}, drag: () => null,
      selection: () => new Set(), connections: () => WaffleConnectivity.inspect(doc, new Map()),
      on(n, fn) { if (!events.has(n)) events.set(n, []); events.get(n).push(fn); return () => {}; }
    };
    const {page: pageOf} = require("../support/follow.cjs");
    const page = pageOf();
    const soon = () => new Promise(done => setTimeout(done, 1));
    const rest = async () => { for (let n = 0; n < 12; n++) { page.settle(); await soon(); } };
    const drain = async () => { await rest(); while (waiting.length) { await waiting.shift()(); await rest(); } };

    try {
      U.reset();
      const history = [], future = [];
      let curProject = project;
      const edit = fn => {
        const before = U.mark(curProject, {current: doc.id});
        const items = fn();
        if (items) J.record(curProject, {doc: host.doc(), items});
        else { J.touch(curProject); J.sync(curProject); }
        U.checkpoint(history, future, before, "edit");
        emit("change", {});
      };
      const undo = () => {
        const here = U.mark(curProject, {current: doc.id});
        assert.ok(U.jump(history, future, here, -1));
        curProject = J.root();
        J.touch(curProject); J.sync(curProject);
        emit("change", {});
      };
      const redo = () => {
        const here = U.mark(curProject, {current: doc.id});
        assert.ok(U.jump(history, future, here, 1));
        curProject = J.root();
        J.touch(curProject); J.sync(curProject);
        emit("change", {});
      };
      host.project = () => curProject;
      host.doc = () => curProject.documents.find(d => d.id === doc.id);
      host.docById = id => curProject.documents.find(d => d.id === id);

      J.touch(curProject); J.sync(curProject);
      K.clear();
      WaffleFollowHost.attach(host);
      K.attach(host);
      V.attach(host);
      await drain();

      const initialViolations = V.violations(doc.id);
      assert.ok(initialViolations.length >= 20, "initial online DRC finds clearance violations");
      assert.equal(K.problemReport(curProject).total, initialViolations.length);

      // Move 1 track -> incremental worker partial reply -> exact delta published!
      publishedDeltas.length = 0;
      edit(() => {
        const tr = host.doc().items.find(i => i.id === "ta10");
        tr.points = tr.points.map(([x, y]) => [x, y + 20]);
        return [tr];
      });
      await drain();
      const afterMove = V.violations(doc.id);
      assert.ok(afterMove.length < initialViolations.length, "moving ta10 away clears its clearance violation");
      const deltaPub = publishedDeltas.find(p => !p.pending && p.exact);
      assert.ok(deltaPub && deltaPub.gone > 0, "online DRC published exact delta to WaffleChecks: " + JSON.stringify(publishedDeltas));
      assert.equal(K.problemReport(curProject).total, afterMove.length);

      // Waive one violation (committed through edit+drain), then make an unrelated edit with zero violation change -> no spurious redraw!
      edit(() => { WaffleDRCWaivers.add(host.doc(), afterMove[0], {note: "accepted"}); });
      V.refresh();
      await drain();
      const waivedCount = V.waived(doc.id).length;
      assert.equal(waivedCount, 1);
      redraws = 0;
      // Edit an unrelated silkscreen note so the reply brings back the exact same active & waived lists.
      edit(() => {
        const note = host.doc().items.find(i => i.id === "silk1");
        note.text = "rev2";
        return [note];
      });
      await drain();
      assert.equal(redraws, 0, "unchanged active and waived lists skip redrawBoard");

      // Undo -> exact parity with problemReport!
      undo();
      await drain();
      assert.equal(K.problemReport(curProject).total, V.violations(doc.id).length);

      // Redo -> exact parity!
      redo();
      await drain();
      assert.equal(K.problemReport(curProject).total, V.violations(doc.id).length);

      // Rule change (tighten clearance gap) -> full recheck, exact parity!
      edit(() => {
        const b = R.stored(host.doc(), curProject);
        b.list.find(r => r.type === "clearance").gap = 10.0;
        R.store(host.doc(), curProject, b);
      });
      await drain();
      const afterRule = V.violations(doc.id);
      assert.ok(afterRule.length > afterMove.length, "tighter clearance rule produces more violations");
      const ruleRep = K.problemReport(curProject);
      assert.equal(ruleRep.active.length, afterRule.length);
      assert.equal(ruleRep.stale.length, 1, "tightened clearance rule turns the earlier waiver stale");
      assert.equal(ruleRep.total, afterRule.length + ruleRep.stale.length);

      // Markers hidden -> redrawBoard suppressed even when violations change!
      WaffleProblemMarks.setVisible(false);
      redraws = 0;
      edit(() => {
        const tr = host.doc().items.find(i => i.id === "ta15");
        tr.points = tr.points.map(([x, y]) => [x, y + 20]);
      });
      await drain();
      assert.equal(redraws, 0, "hidden problem markers suppress redrawBoard on online update");
      WaffleProblemMarks.setVisible(true);

      // Finding 3 regression: replacing an undrawn courtyard violation in-place with a drawn clearance violation
      // (encoded via delta.replaced with empty delta.added) MUST trigger redrawBoard().
      const vKeep = {type: "clearance", id: "ta0", otherId: "tb0", at: [4, 2], otherAt: [4.3, 2], actual: .1, required: .5};
      const vUndrawn = {type: "courtyard", id: "ta1", at: [12, 2], actual: 0, required: .2};
      const vDrawn = {type: "clearance", id: "ta2", otherId: "tb2", at: [20, 2], otherAt: [20.3, 2], actual: .1, required: .5};
      let scriptedReplies = [
        {violations: [vKeep, vUndrawn], serials: new Float64Array([1, 2]), partial: false, complete: true, mark: "m/1", worker: 99, seeded: true},
        {violations: [vDrawn], serials: new Float64Array([1, 3]), partial: true, complete: true, mark: "m/2", worker: 99, seeded: true}
      ];
      const origLive = globalThis.WaffleLivePourClient;
      globalThis.WaffleLivePourClient = {
        check(d, lib, p, still) {
          return new Promise((resolve, reject) => waiting.push(async () => {
            const reply = scriptedReplies.shift();
            if (still() && reply) resolve(reply);
            else reject(Object.assign(Error("Cancelled"), {cancelled: true}));
          }));
        }
      };
      try {
        edit(() => {
          const note = host.doc().items.find(i => i.id === "silk1");
          note.text = "rep1";
          return [note];
        });
        await drain();
        redraws = 0;
        edit(() => {
          const note = host.doc().items.find(i => i.id === "silk1");
          note.text = "rep2";
          return [note];
        });
        await drain();
        assert.equal(redraws, 1, "in-place replacement of undrawn courtyard by drawn clearance triggers redrawBoard");
      } finally {
        globalThis.WaffleLivePourClient = origLive;
      }
    } finally {
      page.jobs.clear();
      WaffleFollow.reset();
      globalThis.WaffleChecks = savedChecks;
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.WaffleStartPage = saved.startPage;
      globalThis.WaffleLivePourClient = saved.liveClient;
      U.reset();
    }
  });

  console.log("PASS " + passed + " drc-delta-publish tests passed");
});
