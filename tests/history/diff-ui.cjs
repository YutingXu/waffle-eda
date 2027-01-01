"use strict";
// Visual design diff (diff-model.js, diff-export.js, lazy registration, no HTML sinks).
const fs = require("node:fs"), path = require("node:path"), APP = path.join(__dirname, "../../app");
const {ok, eq, deq, match, clone, mutate, loadFrom, appFileFrom, cadDesign, pcbOf, schOf, partOf: part} = require("../support/history-test.cjs");
loadFrom(APP, "model", "parts", "sch-objects", "hierarchy", "diff", "diff-model", "diff-export");
const M = WaffleDiffModel, base = cadDesign(), P1 = mutate(base, p => {
  const pcb = pcbOf(p), sch = schOf(p); part(pcb, "R1").x += 2.54; part(pcb, "J1").angle = 90; pcb.items.splice(pcb.items.findIndex(i => i.kind === "track" && i.net === "VIN"), 1);
  pcb.items.push({id: "via-new", kind: "via", x: 14, y: 14.5, diameter: .7, drill: .35, net: "GND", layer: "Multi"});
  part(pcb, "C1").pinNets = {...part(pcb, "C1").pinNets, 1: "GND"}; part(sch, "C1").value = "4.7 nF"; pcb.items.find(i => i.kind === "label").text = "REV B";
});
require("../support/async-suite.cjs")(async () => {
  const same = M.create(base, clone(base)); await same.run({}); deq([same.changes.length, same.summary().text], [0, "No changes"]);
  const m = M.create(base, P1, {from: "c43bcfa", to: "Working design"}); let parts = 0; await m.run({onPartial: () => parts++});
  ok(m.done && m.engine && parts >= 1 && m.changes.every(c => M.SEVERITIES.includes(c.severity) && M.STATUSES.includes(c.status)));
  const s = m.summary(), groups = m.groups(); match(s.text, /^\d+ electrical · \d+ layout · \d+ cosmetic changes$/); eq(s.total, m.changes.length);
  deq([groups.map(g => g.severity), groups[0].severity], [M.SEVERITIES.filter(x => groups.some(g => g.severity === x)), "electrical"]);
  const pin = m.changes.find(c => c.objectKind === "pin"), mv = m.changes.find(c => c.objectKind === "part" && c.ref === "R1" && c.status === "moved");
  const val = m.changes.find(c => c.docKind === "schematic" && c.ref === "C1");
  ok(pin && pin.severity === "electrical" && /C1\.1 moved from FILTER to GND/.test(pin.sentence) && mv && mv.layer === "Top" && mv.severity === "electrical");
  ok(m.changes.some(c => c.status === "added" && /Via/.test(c.sentence)) && m.changes.some(c => c.status === "removed" && /Track/.test(c.sentence)) &&
    val.severity === "electrical" && val.fields.some(f => f.changed && /10 nF/.test(f.before) && /4\.7 nF/.test(f.after)) &&
    m.routing.some(x => x.net === "VIN" && x.lengthBefore - x.lengthAfter > 5.29 && x.docName === "Sensor board") &&
    m.routing.some(x => x.net === "GND" && x.viasAfter - x.viasBefore === 1));
  ok(m.filter({hideCosmetic: true}).every(c => c.severity !== "cosmetic") && m.filter({query: "r1 moved"}).every(c => c.ref === "R1") && m.filter({query: "r1 moved"}).length >= 1 &&
    m.filter({nets: new Set(["GND"])}).length >= 2 && m.filter({statuses: new Set(["added"])}).every(c => c.status === "added"));
  const g = m.geometry(mv);
  ok(g.before && g.after && g.span && Math.abs((g.after.box[0] - g.before.box[0]) - 2.54) < 1e-6 && Math.abs(mv.move.dx - 2.54) < 1e-6 &&
    Math.abs(mv.move.dy) < 1e-9 && m.geometry(pin).box && m.layerCounts(pcbOf(P1).id).get("Top") >= 1 &&
    m.linked(val).some(c => c.docKind === "pcb" && c.ref === "C1") && m.linked(m.linked(val).find(c => c.docKind === "pcb")).includes(val));
  const link = m.link(mv); match(link, /^waffle-diff:c43bcfa\.\.Working%20design#/); eq(m.find(link), mv);
  match(m.speak(mv, 2, 10), /^Change 3 of 10\. Electrical, moved\. R1 moved .*\. On Sensor board, layer Top\.$/);
  const P2 = mutate(base, p => { for (const d of p.documents) for (const i of d.items) if (i.pinNets) for (const k in i.pinNets) if (i.pinNets[k] === "FILTER") i.pinNets[k] = "GND"; });
  const mm = M.create(base, P2); await mm.run({}); const merge = mm.changes.find(c => c.topology?.type === "merge");
  if (merge) ok(merge.topology.before.some(x => x.net === "FILTER") && merge.topology.after.some(x => x.net === "GND") && merge.topology.after[0].nodes.length >= 2);
  eq(await M.create(base, P1).run({active: () => false}), null);
  const re = M.create(base, cadDesign("reimport-new-ids")); await re.run({});
  ok(re.docs.length === 2 && re.docs.every(d => d.side === "both" && d.before && d.after && re.sides(d.id).before && re.sides(d.id).after));
  const mg = M.create(base, cadDesign("merge-nets")); await mg.run({});
  const mrg = mg.changes.find(c => c.topology?.type === "merge"), afterPins = mrg.topology.after.flatMap(x => x.nodes);
  ok(mrg && mrg.topology.after[0].gained.length > 0 && mrg.topology.where === "Schematic" && mrg.doc);
  for (const pt of mrg.topology.before.flatMap(x => x.nodes)) ok(afterPins.includes(pt));
  const da = M.create(base, cadDesign("delete-add")); await da.run({});
  const rmC2 = da.changes.find(c => c.objectKind === "part" && c.status === "removed" && c.ref === "C2"), labels = rmC2.fields.filter(f => !f.hidden).map(f => f.label);
  for (const w of ["Designator", "Value", "Library part", "Pin 1 net"]) ok(labels.includes(w));
  ok(!labels.includes("link") && !labels.includes("pinNets") && !labels.includes("refAt") && rmC2.fields.some(f => f.hidden && f.label === "Link") &&
    !/^(PCB [^:]+|Schematic): /.test(da.changes.map(c => c.sentence).join("\n")) &&
    da.groups(da.changes, "document").every(gr => gr.kinds.every(k => k.items.every(c => (c.doc ?? "~project") === gr.doc))));
  const added = mutate(base, p => {
    const ex = clone(schOf(base)); ex.id = "sheet-new"; ex.name = "Power"; ex.items = ex.items.filter(i => i.kind !== "part").map(i => ({...i, id: i.id + "-p"})); p.documents.push(ex);
  });
  const ad = M.create(base, added); await ad.run({}); const sr = ad.changes.find(c => c.objectKind === "document" && c.status === "added");
  if (sr) ok(ad.wholeCount(sr.doc) > 0 && ad.filter({}).filter(c => c.doc === sr.doc).length === 1 && ad.filter({expanded: new Set([sr.doc])}).filter(c => c.doc === sr.doc).length > 1);
  ok(Array.isArray(ad.warnings) && Array.isArray(ad.headline));
  const odd = M.fromEngine({changes: [null, {kind: "part.moved", severity: "mechanical", target: {doc: "d", id: "x", ref: "R9"}, text: "R9 moved",
    geometry: {doc: "d", box: [0, 0, 1, 1], before: {box: [0, 0, 1, 1]}, after: {box: [2, 0, 3, 1]}}}, {kind: "weird", severity: "?", target: null, before: [1], after: {a: 1}}]}, null, null);
  deq([odd.length, odd[0].status, odd[0].severity, odd[0].move, odd[1].severity], [2, "moved", "layout", {dx: 2, dy: 0}, "layout"]);
  const [dot] = M.fromEngine({changes: [{kind: "junction.property", severity: "cosmetic", target: {doc: "d", id: "j"},
    text: "Junction auto true → none", before: {auto: true}, after: {}, fields: ["auto"]}]}, null, null);
  deq(dot.fields.map(f => [f.label, f.before, f.after]), [["Automatic", "yes", "—"]]);
  for (const [k, w] of [["netTag", "Net tags"], ["netClass", "Net classes"], ["signal", "Signals"], ["waiver", "Waivers"],
    ["componentClass", "Component classes"], ["fooBox", "Foo boxes"], ["glass", "Glasses"]]) eq(M.kindLabel(k), w);
  const kinds = M.fromEngine({changes: [
    {kind: "signal.added", severity: "electrical", target: {type: "signal", id: "s1", name: "USB", doc: "b"}, text: "Signal USB added"},
    {kind: "netTag.changed", severity: "electrical", target: {type: "net", id: "VBUS", net: "VBUS", doc: "b"}, text: "Net VBUS tags +power"},
    {kind: "library.resolved", severity: "electrical", target: {type: "part", id: "u9", ref: "U9", doc: "b"}, before: null,
      after: {family: "LDO", map: {1: "1"}}, text: "U9 LDO placeholder → TLV733"},
    {kind: "library.model3d", severity: "cosmetic", target: {type: "project", id: null, name: "body.step"}, before: null,
      after: {sha256: "ab", name: "body.step"}, text: "3D model body.step added"}]}, null, null);
  eq(m.byId(mv.id), mv); deq([kinds.map(c => c.objectKind), kinds.map(c => c.nets), kinds[2].item, kinds[3].doc, m.byId("nope")],
    [["signal", "netTag", "library", "library"], [[], ["VBUS"], [], []], "u9", null, null]);
  const big = M.create(base, P1), rows = Array.from({length: 5000}, (_, k) =>
    ({id: "r" + k, key: "k" + k, ref: "R" + (k % 49), doc: k % 2 ? "sch" : "pcb", docKind: k % 2 ? "schematic" : "pcb", objectKind: "part", severity: "layout", status: "moved", nets: []}));
  big.add(rows, null); eq(big.byId("r4999"), rows[4999]); const t0 = Date.now(); for (let k = 0; k < 2000; k++) big.linked(rows[k]);
  ok(big.linked(rows[0]).length === rows.filter(x => x.ref === "R0" && x.docKind === "schematic").length && big.linked(rows[0]).length > 40 && Date.now() - t0 < 1500);
  const L = WaffleDiffExport.lines({model: m}); ok(L.rows.length === m.changes.length && M.SEVERITIES.includes(L.rows[0][0]) && L.rows[0][5] === 1);
  eq(WaffleDiffExport.esc("<img src=x onerror='a'>&\""), "&lt;img src=x onerror=&#39;a&#39;&gt;&amp;&quot;");
  for (const f of ["diff-view.js", "diff-export.js", "diff-model.js"])
    ok(!/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write\(|\beval\(|new Function\(/.test(fs.readFileSync(appFileFrom(APP, f), "utf8")), f);
  require(path.join(APP, "lazy.js"));
  deq([WaffleLazy.forAction("diff-compare", "pcb"), WaffleLazy.forAction("diff-compare-with", "schematic"), WaffleLazy.forAction("review-changes", "pcb")],
    [["WaffleDiffView"], ["WaffleDiffView"], ["WaffleGitPicker"]]);
  const files = WaffleLazy.files(), idx = f => files.indexOf(f);
  for (const f of ["packages/history-diff-merge/diff-model.js", "packages/history-diff-merge/diff-view.js", "packages/history-diff-merge/diff-export.js"]) ok(files.includes(f));
  ok(idx("packages/history-diff-merge/diff.js") < idx("packages/history-diff-merge/diff-model.js") &&
    idx("packages/history-diff-merge/diff-model.js") < idx("packages/history-diff-merge/diff-view.js") &&
    !fs.existsSync(path.join(APP, "diff-core.js")) && !files.includes("diff-core.js") &&
    idx("kernel/model/signals.js") >= 0 && idx("kernel/model/signals.js") < idx("packages/history-diff-merge/diff.js"));
  match(fs.readFileSync(path.join(APP, "packages/history-diff-merge/diff-worker.js"), "utf8"),
    /importScripts\([^)]*"\.\.\/\.\.\/kernel\/model\/signals\.js"[^)]*"\.\/diff\.js"\)/);
  match(fs.readFileSync(path.join(__dirname, "../../mcp/board_runner.py"), "utf8"), /"diff": _app\("packages\/history-diff-merge\/diff",[^)]*"signals"/);
  deq([typeof WaffleDiff.warm, WaffleDiff.warm(base, P1)], ["function", false]);
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  ok(!/<script src="packages\/history-diff-merge\/diff-(?:model|view|export)\.js">/.test(html) && html.includes('data-action="diff-compare"'));
  console.log("diff-ui: ok");
});
