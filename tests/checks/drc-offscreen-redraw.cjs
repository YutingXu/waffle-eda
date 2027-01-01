"use strict";
// A landed check redraws the board only when the change can show (drc-view.js, drc-markers.js changeShows): every edit
// that asked for no redraw is compared with the picture before it, at overview and detail scales, with and without
// waivers. The split of the findings by the board's waivers follows the edits and equals a split of the whole list.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "nav-common", "spatial", "connectivity", "connectivity-live", "rules", "drc", "drc-findings", "erc-findings",
  "dfm-findings", "insights-findings", "diagnostics", "checks", "drc-pours", "drc-online", "drc-fixes", "finding-table", "drc-view",
  "shell/problems-diagnostics/problem-marks", "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup",
  "viastack", "board-shape", "pcb-pours", "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves", "kernel/geometry/geometry-material",
  "kernel/geometry/resolved-geometry", "parts", "drc-worker", "path-record", "pdf", "print"]) require(appFile(m + ".js"));
const J = WaffleJournal, V = WaffleDRCView, T = WaffleFindingTable, COLS = 60, SIZE = 400;
const page = require("../support/follow.cjs").page(), soon = () => new Promise(r => setTimeout(r, 0));

async function run(waivers, edits) {
  let seed = 7 + waivers; const r = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296, int = n => Math.floor(r() * n);
  const spot = i => [(i % COLS) * 2, Math.floor(i / COLS) * 2];
  const items = Array.from({length: 2400}, (_, i) => ({kind: "track", id: "t" + i, net: "N" + i % 500, points: [spot(i), [spot(i)[0] + 1, spot(i)[1]]], width: .08, layer: "Top"}));
  const doc = {id: "b" + waivers, kind: "pcb", name: "B", items}, project = {format: "atrium", name: "P", library: [], documents: [doc]}, defs = new Map();
  const finding = (i, type, at = spot(i), rev = 0) => type === "width" ? {type, ruleName: "Width", id: "t" + i, at, actual: .08 + rev * 1e-6, required: .15, limit: "min", title: "Track t" + i}
    : {type, ruleName: "Clearance", id: "t" + i, otherId: "t" + (i + 1) % items.length, at, actual: .05 + rev * 1e-6, required: .15, limit: "min", title: "Track t" + i + " \u2194 Track t" + (i + 1) % items.length};
  let serial = 0, list = items.flatMap((_, i) => i % 3 === 2 ? [] : [[++serial, finding(i, i % 3 ? "width" : "clearance")]]);
  const pours = Array.from({length: 20}, (_, i) => [++serial, {...finding(i * 7, "clearance"), poured: true, copper: "c" + i}]);
  // The worker: the whole lists at first, then what came, with the numbers of all.
  let mark = 0, fresh = null, rev = 1, redraws = 0, renderer = null, scale = 20, ox = 0, oy = 0; const waiting = [], events = new Map();
  globalThis.WaffleLivePourClient = {check: (d, lib, p, still, o) => new Promise((done, fail) => waiting.push(() => {
    if (!still()) return fail(Object.assign(Error("Cancelled"), {cancelled: true}));
    const partial = !!fresh && o.have === mark, reply = {mode: partial ? "incremental" : "full", complete: true, violations: partial ? fresh : list.map(x => x[1]), serials: Uint32Array.from(list, x => x[0]),
      pours: partial ? [] : pours.map(x => x[1]), pourSerials: Uint32Array.from(pours, x => x[0]), mark: ++mark, partial, worker: 1, ms: 1, dirty: 1}, transfer = T.pack(reply);
    done(T.unpack(structuredClone(reply, {transfer})));
  }))};
  const canvas = {width: SIZE, height: SIZE, getBoundingClientRect: () => ({left: 0, top: 0, width: SIZE, height: SIZE})};
  const view = {scale: () => scale, worldToScreen: ([x, y]) => [(x - ox) * scale, (y - oy) * scale],
    worldViewport: (a, pad = 0) => { const [x, y, w, h] = a || [0, 0, SIZE, SIZE]; return [ox + (x - pad) / scale, oy + (y - pad) / scale, ox + (x + w + pad) / scale, oy + (y + h + pad) / scale]; }};
  const host = {project: () => project, doc: () => doc, docById: () => doc, defs: () => defs, units: () => "mm", revision: () => rev, panes: () => [{docId: doc.id, canvas, view}],
    invalidate() { redraws++; }, invalidateDocument() { redraws++; }, registerAction() {}, addRenderer(f) { renderer = f; }, info() {}, drag: () => null, selection: () => new Set(),
    on(n, f) { if (!events.has(n)) events.set(n, []); events.get(n).push(f); return () => {}; }};
  const settle = async () => { for (let n = 0; n < 8; n++) { page.settle(); waiting.shift()?.(); await soon(); } };
  const edited = () => { J.touch(project); J.sync(project); rev++; for (const f of events.get("change") || []) f({}); };
  const paint = () => { const rec = WafflePDF.recorder(SIZE, SIZE); renderer(doc)?.overlay(rec.ctx, {canvas, width: SIZE, height: SIZE, ...view, scale, options: {hidden: new Set(), layer: "Top", layerMode: "all"}, selectable: () => true}); return JSON.stringify(rec); };
  const off = [...Object.keys(WaffleRules.types).filter(t => t !== "width" && t !== "clearance"), "netAntennae", "courtyard"]; doc.ruleCheckSelection = {online: off, batch: off};
  WaffleUndoStore.reset(); J.touch(project); J.sync(project); WaffleFollowHost.attach(host); WaffleChecks.attach(host); V.attach(host); await settle();
  for (let k = 0; k < waivers; k++) WaffleDRCWaivers.add(doc, V.violations(doc.id).find(v => v.id === "t" + (k * 33 + 1)), {note: "w"});
  fresh = []; edited(); await settle(); V.refresh(); await settle();
  let skipped = 0, drawn = 0;
  for (let e = 0; e < edits; e++) {
    if (e % 5 === 0) { scale = [4, 8, 14, 25, 45, 80][int(6)]; ox = r() * 100 - 5; oy = r() * 70 - 5; }
    fresh = [];
    for (let k = 1 + int(3); k > 0; k--) {
      const span = SIZE / scale, col = Math.floor((ox + r() * span) / 2), row = Math.floor((oy + (r() < .5 ? 0 : span) + (r() - .5) * 12) / 2);  // near the view's edge, or anywhere
      const i = r() < .6 ? Math.min(39, Math.max(0, row)) * COLS + Math.min(COLS - 1, Math.max(0, col)) : int(items.length), [x, y] = spot(i), id = "t" + i;
      list = list.filter(([, v]) => v.id !== id && v.otherId !== id); fresh = fresh.filter(v => v.id !== id && v.otherId !== id);
      if (r() < .3) items[i].points = [[x + r() * 3, y + r() * 3], [x + 1, y]]; else items[i].width = .05 + r() * .1;
      if (r() < .8) fresh.push(finding(i, r() < .5 ? "width" : "clearance", items[i].points[0].slice(), e));
    }
    for (const v of fresh) list.push([++serial, v]);
    if (r() < .1) list.splice(int(list.length), 0, list.splice(int(list.length), 1)[0]);
    fresh = list.map(x => x[1]).filter(v => fresh.includes(v));
    edited(); const before = paint(), asked = redraws; await settle();
    const want = WaffleDRCWaivers.split(doc, list.concat(pours).map(x => x[1]));
    assert.deepEqual([V.violations(doc.id).length, V.waived(doc.id).length], [want.active.length, want.waived.length], "edit " + e + ": split by the waivers");
    if (redraws !== asked) { drawn++; paint(); } else { skipped++; assert.ok(paint() === before, "edit " + e + " changed the picture without a redraw at scale " + scale); }
  }
  assert.ok(skipped > edits / 10 && drawn > edits / 10, JSON.stringify({skipped, drawn}));
  console.log("ok - " + waivers + " waivers: " + skipped + " edits without a redraw left the picture as it was, " + drawn + " were drawn");
}
require("../support/async-suite.cjs")(async () => {
  globalThis.window = globalThis; globalThis.document = {getElementById: () => null, addEventListener() {}, removeEventListener() {}}; globalThis.WaffleStartPage = {isOpen: () => false};
  await run(0, 150); await run(12, 150);
});
