"use strict";
// What an edit costs on a board with much copper text: with the certificate store built, the design rule worker makes
// the copper features of the edited object alone, whatever the board prints (many labels, a long text, parts of many
// pads with a text); a check with no edit and a rule edit make none. A text whose shown field, board name or saved
// lettering changed is found by the key of what it prints (WafflePCBText.inkKey), made without its ink, and only it
// is made again; another glyph source makes every text again, once.
// Run: node tests/checks/drc-text-cost.cjs
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const {appFile} = require(resolve(__dirname, "../support/app-source-paths.cjs"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "note-fields", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "net-ties", "drc-certs", "drc-pours", "drc-findings", "checks", "drc", "drc-online", "drc-fixes"])
  require(appFile(m + ".js"));
const R = WaffleRules, T = WafflePCBText;
// Each item whose features are made, a row at a time (an edited one has a row from before and one from after).
let made = [];
const counted = () => {
  const table = R.kit.featureTable(), seen = new WeakSet();
  return {...table, of(doc, defs, item, project) {
    const e = table.of(doc, defs, item, project);
    if (!seen.has(e)) { seen.add(e); made.push(item.id); }
    return e;
  }};
};
const remade = () => { const ids = [...new Set(made)].sort(); made = []; return ids; };
globalThis.WaffleRules = {...R, kit: {...R.kit, featureTable: counted}};
require(appFile("drc-worker.js"));

function board({labels = 0, text = k => "AB" + k, parts = 0}) {
  const project = Waffle.project("Texts"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
  doc.name = "Main"; doc.outline = [[-2, -2], [202, -2], [202, 400], [-2, 400]];
  for (let k = 0; k < 500; k++) { const x = k % 200, y = Math.floor(k / 200) * .6; doc.items.push({id: "t" + k, kind: "track", layer: k % 2 ? "Top" : "Bottom", net: "N" + k % 10, width: .12, points: [[x + .1, y], [x + .7, y]]}); }
  for (let k = 0; k < labels; k++) doc.items.push({id: "l" + k, kind: "label", layer: "Top", text: text(k), x: k % 50 * 4, y: 20 + Math.floor(k / 50) * 1.9, size: 1, net: ""});
  const pads = Array.from({length: 400}, (_, n) => ({number: String(n + 1), x: n % 20 * .8, y: Math.floor(n / 20) * .8, w: .3, h: .3, shape: "round", layer: "Top"}));
  const def = {id: "bga", name: "bga", pins: [], footprint: {pads, shapes: [{kind: "text", layer: "Top", text: "REV", x: 0, y: -2, size: 1}]}};
  defs.set("bga", def); project.library = [def];
  for (let k = 0; k < parts; k++) doc.items.push({id: "u" + k, kind: "part", def: "bga", ref: "U" + k, x: 5 + k * 19, y: 380, angle: 0, layer: "Top", pinNets: {}});
  doc.items.push({id: "r1", kind: "part", def: "none", ref: "R1", value: "11", x: 190, y: 10, angle: 0, layer: "Top"});
  return {project, doc, defs};
}
const rules = gap => { const b = R.migrate(R.create()); b.list = b.list.filter(r => r.type === "clearance"); Object.assign(b.list[0], {gap, id: "c"}); return b; };
const put = (doc, id, change) => { const at = doc.items.findIndex(i => i.id === id); doc.items[at] = {...doc.items[at], ...change}; };

require("../support/async-suite.cjs")(async () => {
  const shown = k => ["{R1.Value}", "{Sheet.Name}", "AB" + k][k % 3];
  const BOARDS = {
    "no text": {},
    "1,000 labels, some of them showing a field": {labels: 1000, text: shown},
    "9,000 labels": {labels: 9000},
    "one text of 3,000 characters": {labels: 1, text: () => "8".repeat(3000)},
    "ten parts of 400 pads and a text": {parts: 10}
  };
  for (const [name, what] of Object.entries(BOARDS)) {
    const {project, doc, defs} = board(what), journal = WaffleDRCOnline.snapshots();
    let outer = 0;
    const set = gap => { R.store(doc, project, rules(gap)); outer++; };
    const ask = async operation => {
      journal.record(doc, null, null, String(outer));
      const r = await WaffleDRCWorker.check(project, doc, defs, {operation, checkPours: true, preferences: {}, version: journal.documentVersions(doc), outer: String(outer)}, {reader: journal});
      return {mode: r.mode, ids: remade()};
    };
    set(.35);
    await ask("online"); put(doc, "t1", {width: .13}); await ask("online");
    assert.ok((await ask("certificates")).ids.length > doc.items.length - 2, name + ": the store read the board");
    put(doc, "t1", {width: .14});
    assert.deepEqual(await ask("online"), {mode: "incremental", ids: ["t1"]}, name + ": a track edited");
    assert.deepEqual(await ask("online"), {mode: "none", ids: []}, name + ": no edit");
    set(.4);
    assert.deepEqual(await ask("online"), {mode: "rules", ids: []}, name + ": a rule edit");
    if (what.text !== shown) continue;
    put(doc, "l2", {x: 9});
    assert.deepEqual((await ask("online")).ids, ["l2"], name + ": a label moved");
    put(doc, "r1", {value: "12"});
    assert.deepEqual((await ask("online")).ids, [...doc.items.filter(i => i.text === "{R1.Value}").map(i => i.id), "r1"].sort(), name + ": the shown value");
  }
  console.log("ok - an edit makes the features of the edited object alone, and a check without one, or a rule edit, none");

  // The store itself: the texts it finds changed, without making one, and what an update with them makes.
  const {project, doc, defs} = board({labels: 60, text: shown, parts: 2}), texts = doc.items.filter(i => i.kind === "label" || i.id === "u0" || i.id === "u1").map(i => i.id).sort();
  put(doc, "l5", {text: "SAVED", sourceTextBox: {letterSet: 0, width: 4, height: 1, size: 1, font: "stroke", strokeFont: "default", strokeWidth: 0, text: "SAVED", mode: "ink"}});
  // (a part's field in its footprint's text, and the module that draws TrueType not loaded yet)
  const noted = structuredClone(project.library[0]); noted.id = "noted"; noted.footprint.shapes[0].text = '="Note"';
  project.library.push(noted); defs.set("noted", noted); put(doc, "u1", {def: "noted", parameters: {Note: "{Sheet.Name}"}});
  // (an imported part's designator, whose place is the board's, not its row's)
  const annotations = x => ({"components6/data#0": [{field: "ref", at: [x, -4], angle: 0, size: 1, layer: "Top"}]});
  put(doc, "u0", {sourceRecord: "components6/data#0"}); doc.pcbDrawing = {...doc.pcbDrawing, annotations: annotations(0)};
  const rich = globalThis.WafflePCBTextRich, inkKey = T.inkKey; let asked = [];
  globalThis.WafflePCBTextRich = undefined;
  T.inkKey = (item, ...rest) => { asked.push(item.id); return inkKey(item, ...rest); };
  const table = counted(), store = WaffleDRCCerts.create(doc, defs, rules(.35), {project, features: table});
  remade();
  const step = (what, change, want) => {
    table.release(); // (as after each request of the worker)
    change();
    const found = store.changedTexts(() => false), ids = found.map(i => i.id).sort();
    assert.deepEqual([ids, remade()], [want, []], what + ": the texts found, and none made to find them");
    store.update(new Set(ids), new Map(found.map(i => [i.id, i])));
    assert.deepEqual(remade(), want, what + ": those made again");
    assert.deepEqual(store.changedTexts(() => false), [], what + ": once");
  };
  asked = [];
  step("nothing", () => {}, []);
  assert.deepEqual([...new Set(asked)].sort(), [...doc.items.filter(i => i.text?.startsWith("{")).map(i => i.id), "l5", "u0", "u1"].sort(), "the texts read to find it: those with a field, saved lettering or an imported place");
  step("the board renamed", () => { doc.name = "1"; }, [...doc.items.filter(i => i.text === "{Sheet.Name}").map(i => i.id), "u1"].sort());
  step("another field of the board", () => { doc.note = "x"; }, []);
  step("an imported designator moved", () => { doc.pcbDrawing = {...doc.pcbDrawing, annotations: annotations(1)}; }, ["u0"]);
  step("saved lettering", () => { doc.pcbDrawing = {...doc.pcbDrawing, letterSets: [{S: 1}]}; }, ["l5"]);
  step("the module that draws TrueType loaded", () => { globalThis.WafflePCBTextRich = rich; }, texts);
  step("another glyph source", () => T.setGlyphSource({available: () => true, metrics: () => ({cap: .7, descent: .2, cell: 1}), advance: (key, s) => s.length, glyph: () => []}), texts);
  console.log("ok - a changed text is found by what it prints, and it alone is made again");
});
