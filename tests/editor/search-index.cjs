"use strict";
// Search everything (app/shell/palette-search/search-index.js + palette.js searchAll): golden ranking queries (typos,
// transpositions, acronyms, synonyms, designators, pins), Unicode normalisation, kind and usage
// ranking, incremental re-indexing after edits, and per-keystroke latency on the 25.6k-object
// board with a 50,000-part library.
const assert = require("node:assert/strict");
for (const f of ["model.js", "parts.js", "import-link.js", "connectivity.js", "keymap.js", "nav-common.js", "palette-words.js", "palette.js", "search-data.js", "search-index.js"]) require(require("../support/app-source-paths.cjs").appFile(f));
require("../pcb/dense-board.js");
const S = WaffleSearchIndex, P = WafflePalette, KW = WafflePaletteWords;
const now = () => globalThis.performance?.now?.() ?? Date.now();

// ------------------------------------------------------------ text
assert.equal(S.norm("10 kΩ"), "10 kohm");
assert.equal(S.norm("10 kΩ"), "10 kohm", "U+2126 ohm sign");
assert.equal(S.norm("4.7 µF"), "4.7 uf"); assert.equal(S.norm("4.7 μF"), "4.7 uf", "Greek mu");
assert.equal(S.norm("−5V"), "-5v", "U+2212 minus");
assert.equal(S.norm("±1%"), "+-1%"); assert.equal(S.norm("+/-1%"), "+-1%");
assert.equal(S.norm("Résistance"), "resistance", "accents dropped");
assert.deepEqual(S.tokens("RC0603FR-0710KL 4.7µF"), ["rc0603fr", "0710kl", "4.7uf"]);
assert.ok(S.tokens("netClass").includes("net") && S.tokens("netClass").includes("netclass"), "camelCase parts");
assert.equal(S.osa("teardorps", "teardrops", 2), 1, "a transposition is one edit");
assert.equal(S.osa("updte", "update", 1), 1);
assert.equal(S.osa("polgon", "polygon", 1), 1);
assert.equal(S.osa("xyzzy", "update", 1), 2, "bounded: k + 1 when over");
assert.equal(S.osa("upd", "update", 1, true), 0, "prefix distance"); assert.equal(S.osa("updt", "update", 1, true), 1, "typo in a prefix");

// ------------------------------------------------------------ fixture
const project = WaffleParts.example(), sch = project.documents.find(d => d.kind === "schematic"), pcb = project.documents.find(d => d.kind === "pcb");
// Values and nets with the symbols people type differently.
const r1 = pcb.items.find(i => i.kind === "part" && i.ref === "R1");
r1.value = "10 kΩ";
const cpart = pcb.items.find(i => i.kind === "part" && /^C/.test(i.ref));
cpart.value = "4.7 µF ±10%";
pcb.items.push({id: "t-neg", kind: "track", layer: "Top", width: .2, points: [[0, 0], [1, 0]], net: "-5V"});
pcb.items.push({id: "t-3v3", kind: "track", layer: "Top", width: .2, points: [[0, 1], [1, 1]], net: "+3V3"});
for (let n = 0; n < 130; n++) pcb.items.push({id: "rx" + n, kind: "part", def: "std-r", x: n, y: 40, ref: "R" + (100 + n), value: "1k"});
pcb.items.push({id: "r12", kind: "part", def: "std-r", x: 0, y: 50, ref: "R12", value: "1k"});
const lib = [];
for (let n = 0; n < 40; n++) lib.push({id: "lib-" + n, name: ["RC0603FR-07", "GRM188R71", "DRC-guard-", "LM317-"][n % 4] + n, description: ["Resistor", "Capacitor", "Test part", "Regulator"][n % 4], footprint: {name: "R_0603", pads: []}});
project.library.push(...lib);
const defs = new Map(project.library.map(d => [d.id, d]));
// Commands: the keymap's, plus menu-only actions with their menu wording and palette words.
const menu = [["teardrops", "Teardrops…", "Tools"], ["polygon-pour", "Polygon Pour", "Place"], ["eco", "Update PCB document…", "Design"], ["fab", "Fabrication outputs…", "File"],
  ["board-wizard", "Board wizard…", "Design"], ["bom", "Bill of materials…", "Reports"]];
const commands = [...P.entries(">").filter(e => !menu.some(m => e.key === "cmd:" + m[0])),
  ...menu.map(([a, label, m]) => ({key: "menu:" + a, kind: "command", label, detail: m + " › " + label, alias: a, keywords: KW[a] || "", run() {}}))];

// A minimal editor host, so palette.js searchAll() (pins, groups, catalogue merge) runs headless.
let current = pcb.id;
const host = {project: () => project, defs: () => defs, currentId: () => current, doc: () => project.documents.find(d => d.id === current), units: () => "mm",
  registerAction() {}, on(t, f) {(host.ls[t] ||= []).push(f);}, onEdit(f, o) { return this.on("change", f, o); }, ls: {}, selectDocument(id) {current = id;}, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() {}};
P.attach(host);
P.startIndex();
assert.ok(P.readyIndex(), "index built");
const IX = P.index();
IX.setGroup("golden-commands", commands);
const top = (q, mode = "") => P.searchAll(q, mode);
const first = (q, mode) => top(q, mode)[0];
const rank = (q, pred, mode) => top(q, mode).findIndex(pred);
const golden = [];
function expect(q, pred, within = 1, mode = "") {
  const at = rank(q, pred, mode), res = top(q, mode);
  golden.push({q, ok: at >= 0 && at < within, at, got: res.slice(0, 3).map(e => e.label).join(" | ")});
}
const label = l => e => e.label === l;
const starts = l => e => e.label.startsWith(l);

// ------------------------------------------------------------ golden queries
expect("ucb", starts("Update PCB"));                       // acronym / subsequence
expect("tdr", label("Teardrops…"));                        // acronym
expect("teardorps", label("Teardrops…"));                  // transposition
expect("teardrps", label("Teardrops…"));                   // deletion
expect("updte pcb", starts("Update PCB"));                 // typo + exact
expect("update pbc", starts("Update PCB"));                // three-letter transposition
expect("polygn pour", label("Polygon Pour"));              // typo
expect("plygon", label("Polygon Pour"));                   // typo as the word is typed
expect("zone", label("Polygon Pour"));                     // KiCad synonym
expect("copper pour", label("Polygon Pour"));              // synonym phrase
// PR #169 added three literal "Gerber" commands (Viewer, Overlay, Compare Gerbers) that rank ahead of fab's synonym match.
expect("gerber", label("Fabrication outputs…"), 5);        // synonym
expect("gerbr", label("Fabrication outputs…"), 5);         // synonym with a typo
expect("bom", label("Bill of materials…"));                // initials
expect("r12", e => e.label === "R12" && e.kind === "component"); // designator first, before R120..R129
expect("R1", e => e.label === "R1" && e.kind === "component");
expect("u1", e => e.label === "U1" && e.kind === "component");
expect("U1.3", e => e.kind === "pin" && /^U1\.3\b/.test(e.label));  // pin
expect("U1-3", e => e.kind === "pin" && /^U1\.3\b/.test(e.label));  // pad, Altium/KiCad style
expect("10kΩ", e => e.label === "R1");                     // Unicode value
expect("10 kohm", e => e.label === "R1");
expect("10k", e => e.label === "R1");
expect("4.7µF", e => e.label === cpart.ref);
expect("4.7uf", e => e.label === cpart.ref);
expect("−5V", e => e.label === "-5V" && e.kind === "net"); // U+2212 typed or pasted
expect("+3v3", e => e.label === "+3V3");
expect("vin", e => e.label === "VIN" && e.kind === "net");
expect("rc0603", e => e.kind === "library" && e.label.startsWith("RC0603FR"));   // library part by MPN prefix
expect("lm317", e => e.kind === "library" && e.label.startsWith("LM317"));
expect("drc", e => e.kind === "command", 1);               // a command outranks a library part named DRC-…
expect("prefrences", e => e.kind === "command" || e.kind === "setting", 2); // typo
expect("autosave", e => e.kind === "setting");             // preference names
expect("getting started", e => e.kind === "help");          // help headings
for (const g of golden) console.log((g.ok ? "ok   " : "FAIL ") + JSON.stringify(g.q).padEnd(16) + " rank " + g.at + "  → " + g.got);
const failed = golden.filter(g => !g.ok);
console.log("golden ranking: " + (golden.length - failed.length) + "/" + golden.length);
assert.equal(failed.length, 0, "golden queries: " + failed.map(g => g.q).join(", "));

// Groups: every result carries a group in display order; the everything view caps each group.
const grouped = top("r");
assert.ok(grouped.groups.length >= 1 && grouped.groups.every(g => g.count <= 8), "groups capped");
assert.ok(grouped.groups.some(g => g.name === "Components"));
// > and @ restrict kinds.
assert.ok(top("drc", ">").every(e => e.kind === "command"), "> is commands only");
assert.ok(top("r1", "@").every(e => ["component", "net", "netclass", "port", "pin"].includes(e.kind)), "@ is objects only");
// Usage: frequency and recency lift a result.
const before = rank("design rul", e => e.kind === "command" && /rules/i.test(e.label));
const target = top("design rul").find(e => e.kind === "command" && /rules/i.test(e.label));
assert.ok(target, "design rules command");
for (let n = 0; n < 4; n++) P.remember(target.key);
assert.ok(P.usageBonus(target.key) > 40, "used four times just now");
assert.ok(rank("design rul", e => e.key === target.key) <= Math.max(0, before - 0) && rank("design rul", e => e.key === target.key) === 0, "frequently used result first");

// ------------------------------------------------------------ incremental updates
const fresh = S.create();
let st = S.runNow(fresh.sync(project, defs));
assert.ok(st.added > 100, "first sync indexes everything");
st = S.runNow(fresh.sync(project, defs));
assert.equal(st.added + st.removed, 0, "no change, nothing re-indexed");
const libraryPart = lib[0];
const libraryKey = "lib:" + libraryPart.id;
libraryPart.footprint.name = "PackageFixtureXM147";
S.runNow(fresh.sync(project, defs));
assert.ok(fresh.search("PackageFixtureXM147").some(h => h.rec.key === libraryKey), "an in-place footprint rename refreshes the library posting");
libraryPart.footprint.name = "R_0603";
S.runNow(fresh.sync(project, defs));
assert.ok(!fresh.search("PackageFixtureXM147").some(h => h.rec.key === libraryKey), "the stale footprint posting is removed");
const v0 = fresh.version();
r1.value = "47 kΩ";
st = S.runNow(fresh.sync(project, defs));
assert.equal(st.added, 1, "one edited part re-indexed"); assert.equal(st.removed, 0);
assert.ok(fresh.version() > v0);
assert.equal(fresh.search("47k")[0].rec.label, "R1", "new value found");
assert.ok(!fresh.search("10kohm").some(h => h.rec.key === "obj:" + pcb.id + ":" + r1.id), "old value gone");
pcb.items.push({id: "new1", kind: "part", def: "std-r", x: 0, y: 60, ref: "R999", value: "1k"});
st = S.runNow(fresh.sync(project, defs));
assert.equal(st.added, 1); assert.equal(fresh.search("r999")[0].rec.label, "R999", "added part found");
pcb.items.splice(pcb.items.findIndex(i => i.id === "new1"), 1);
st = S.runNow(fresh.sync(project, defs));
assert.equal(st.removed, 1); assert.ok(!fresh.search("r999").some(h => h.rec.label === "R999"), "deleted part gone");
pcb.items.splice(pcb.items.findIndex(i => i.id === "t-neg"), 1);
S.runNow(fresh.sync(project, defs));
assert.ok(!fresh.has("net:-5V"), "net with no objects left is removed");
const extra = Waffle.sheet("schematic", "Power supply");
extra.items.push({id: "pp1", kind: "port", x: 0, y: 0, text: "VBUS_SENSE"});
project.documents.push(extra);
S.runNow(fresh.sync(project, defs));
assert.ok(fresh.search("vbus sense").some(h => h.rec.kind === "port"), "port on a new sheet");
assert.ok(fresh.search("power supply").some(h => h.rec.kind === "document"), "new sheet");
const note = {id:"review-note",kind:"textframe",text:"Projection",richText:{blocks:[
  {style:"check",runs:[{text:"Verify "},{text:"brownout monitor "},{expression:"U1.threshold"}]}
]}};
extra.items.push(note);
S.runNow(fresh.sync(project, defs));
for (const term of ["brownout","threshold","todo","checklist"]) {
  assert.ok(fresh.search(term).some(h => h.rec.key === "note:" + extra.id + ":" + note.id), "rich note indexed by " + term);
}
note.richText.blocks[0].style = "paragraph";
S.runNow(fresh.sync(project, defs));
assert.ok(!fresh.search("checklist").some(h => h.rec.kind === "notebook"), "converting a checklist removes its type keyword");
const checklist = {id:"widget-list",kind:"textframe",text:"Superseded words",widget:{type:"todo",
  state:{rows:[{id:"task-a",text:"Verify transient",assignee:"Jasper",due:"2027-05-20",done:false}]},
  fallback:{type:"text",text:"Superseded words"}}};
const plainFrame = {id:"plain-tf",kind:"textframe",x:0,y:0,w:20,h:10,text:"Board revision note"};
const schLabel = {id:"sch-label",kind:"label",x:10,y:20,text:"Calibration point"};
const schHiddenLabel = {id:"sch-hidden",kind:"label",x:10,y:30,text:"Hidden schematic text",hidden:true};
const pcbSilkLabel = {id:"pcb-silk",kind:"label",x:5,y:5,text:"Silkscreen legend",layer:"Top silk"};
const pcbHiddenLabel = {id:"pcb-hidden",kind:"label",x:6,y:6,text:"EasyEDA hidden ref",layer:"Top silk",hidden:true};
extra.items.push(checklist,{id:"older-note",kind:"textframe",text:"Legacy annotation",richText:{blocks:[null,{runs:{}}]}},plainFrame,schLabel,schHiddenLabel);
pcb.items.push(pcbSilkLabel,pcbHiddenLabel);
S.runNow(fresh.sync(project,defs));
assert.ok(fresh.search("legacy annotation").some(h => h.rec.target?.id === "older-note"),"an unreadable rich body keeps its plain fallback");
assert.ok(fresh.search("calibration point").some(h => h.rec.key === "lbl:" + extra.id + ":" + schLabel.id && h.rec.detail === "Text · " + extra.name),"schematic label items are indexed as Text");
assert.ok(!fresh.search("hidden schematic text").some(h => h.rec.target?.id === schHiddenLabel.id),"hidden schematic labels are skipped");
assert.ok(!fresh.search("silkscreen legend").some(h => h.rec.target?.id === pcbSilkLabel.id),"PCB silk labels are not indexed in Quick Search");
assert.ok(!fresh.search("easyeda hidden ref").some(h => h.rec.target?.id === pcbHiddenLabel.id),"hidden PCB labels are not indexed in Quick Search");
// A schematic text string and a net label with the same text stay distinct in palette search.
extra.items.push(
  {id:"lbl-vcc",kind:"label",x:20,y:20,text:"VCC_TEST"},
  {id:"nl-vcc",kind:"netlabel",x:25,y:20,text:"VCC_TEST"}
);
S.runNow(IX.sync(project,defs));
const vccRows = P.searchAll("VCC_TEST").filter(e => e.label === "VCC_TEST" && e.kind === "port");
assert.ok(vccRows.some(e => e.detail.startsWith("Text ·")),"text string is not folded into net label");
assert.ok(vccRows.some(e => e.detail.startsWith("Net label ·")),"net label stays reachable alongside same-text label");
const hasTask = term => fresh.search(term).some(h => h.rec.key === "note:" + extra.id + ":" + checklist.id);
for (const term of ["transient","Jasper","2027-05-20","checklist"]) assert.ok(hasTask(term),"stored widget task indexed by " + term);
assert.ok(!hasTask("superseded"),"stale print fallback does not resurrect a deleted task");
checklist.widget.state.rows[0].assignee = "Minerva";
S.runNow(fresh.sync(project,defs));
assert.ok(hasTask("Minerva") && !hasTask("Jasper"),"task edits update the shared index");
checklist.widget.state.rows.length = 0;
S.runNow(fresh.sync(project,defs));
assert.ok(!hasTask("transient") && hasTask("checklist"),"removing the last task keeps the widget searchable");
S.runNow(fresh.sync(project,defs,{notebook:false}));
assert.ok(!hasTask("checklist"),"turning off Notebook removes the checklist from search");
assert.ok(!fresh.search("superseded").some(h => h.rec.target?.id === checklist.id),"widget textframe is not indexed as a plain textframe when Notebook is off");
assert.ok(fresh.search("board revision note").some(h => h.rec.key === "lbl:" + extra.id + ":" + plainFrame.id && h.rec.detail === "Text frame · " + extra.name),"plain textframe stays indexed when Notebook is off");
assert.ok(fresh.search("calibration point").some(h => h.rec.key === "lbl:" + extra.id + ":" + schLabel.id),"schematic label stays indexed when Notebook is off");
S.runNow(fresh.sync(project,defs));
assert.ok(fresh.search("board revision note").some(h => h.rec.key === "lbl:" + extra.id + ":" + plainFrame.id && h.rec.detail === "Text frame · " + extra.name),"plain textframe stays indexed as Text frame when Notebook is on");
extra.name = "Power input";
S.runNow(fresh.sync(project, defs));
assert.ok(fresh.search("power input").some(h => h.rec.kind === "document"), "renamed sheet");
assert.ok(fresh.search("vbus").some(h => /Power input/.test(h.rec.detail)), "items on a renamed sheet carry the new name");
extra.items.push({id:"extra-resistor",kind:"part",ref:"RXQ",def:"std-r",x:0,y:0});
S.runNow(fresh.sync(project, defs));
assert.ok(fresh.search("RXQ").some(h => h.rec.kind === "pin"), "pins appear on the added sheet");
project.documents.pop();
S.runNow(fresh.sync(project, defs));
assert.ok(!fresh.search("vbus sense").length, "removed sheet's ports gone");
assert.ok(!fresh.search("RXQ").some(h => h.rec.docId === extra.id), "removed sheet's pins gone");
// The palette's own index follows the host's change events.
r1.value = "68 kΩ";
for (const f of host.ls.change || []) f();
P.readyIndex();
assert.equal(first("68k").label, "R1", "palette index catches up after an edit");
// Stale postings are compacted.
const churn = S.create();
for (let n = 0; n < 5000; n++) churn.put({key: "k" + n, kind: "library", label: "Part " + n});
for (let n = 0; n < 4000; n++) churn.remove("k" + n);
assert.ok(churn.stats().stale < 2001, "compacted");
assert.equal(churn.search("part 4999")[0].rec.key, "k4999");

// Board net classes (signal model net tags, app/kernel/model/signals.js) have independent targets and follow rename,
// deletion and undo.
{
  require("../../app/packages/insights/net-intent.js");require("../../app/kernel/model/signals.js");require("../../app/packages/drc/rules.js");require("../../app/kernel/transactions/undo-store.js");
  const U = WaffleUndoStore, J = WaffleJournal, SG = WaffleSignals, name = "Review traces", renamed = "Review inputs";
  const left = Waffle.sheet("pcb", "Driver"), right = Waffle.sheet("pcb", "Receiver");
  const p = {documents: [left, right], library: []}, defs = new Map(), index = S.create();
  p.signals = {version: 1, signals: [], tags: [], nets: {VIN: {tags: [name], boards: [left.id]}, GND: {tags: [name], boards: [right.id]}}};
  const history = [], future = [], kinds = new Set(["netclass"]);
  const sync = ix => S.runNow(ix.sync(p, defs, {journal: J, library: []}));
  const apply = fn => {
    const before = U.mark(p); fn(); U.checkpoint(history, future, before); J.record(p);
  };
  const members = {[left.id]: ["VIN"], [right.id]: ["GND"]};
  const verify = (query, documents, currentDoc = right.id) => {
    sync(index); const fresh = S.create(); sync(fresh);
    const results = ix => ix.search(query, {kinds, currentDoc}).filter(h => h.rec.label === query)
      .map(({rec}) => ({detail: rec.detail, target: rec.target}));
    const expected = results(fresh), actual = results(index);
    assert.deepEqual(actual, expected, "warm and fresh net-class results match");
    assert.deepEqual(actual.map(row => row.target.docId), documents.map(d => d.id));
    for (let i = 0; i < actual.length; i++) assert.deepEqual(actual[i].target.nets, members[documents[i].id]);
  };
  const undo = () => U.jump(history, future, U.mark(p), -1);
  try {
    J.record(p);
    verify(name, [right, left]);
    verify(name, [left, right], left.id);
    apply(() => {right.name = "Receiver revision B"; SG.edit(p, st => { st.nets.GND = {tags: [renamed], boards: [right.id]}; });});
    verify(name, [left]); verify(renamed, [right]);
    apply(() => {SG.edit(p, st => { delete st.nets.VIN; });});
    verify(name, []); verify(renamed, [right]);
    undo(); verify(name, [left]);
    undo(); verify(name, [right, left]); verify(renamed, []);
    apply(() => {p.documents.pop();});
    verify(name, [left]);
    undo(); verify(name, [right, left]);
  } finally {U.reset();}
}

// ------------------------------------------------------------ latency: 25.6k objects + 50k library
const {d: dense} = makeWaffleBenchmarkBoard();
let k = 0;
for (const i of dense.items) if (i.kind === "track" || i.kind === "via") i.net = "SIG" + (k++ % 400);
const big = {documents: [dense], library: []};
const base = WaffleParts.catalogue.find(p => p.id === "std-r");
for (let n = 0; n < 50000; n++) big.library.push({...base, id: "bench-" + n, name: ["RC0603FR", "CRCW0805", "GRM188R7", "LM317", "STM32F4"][n % 5] + "-" + (1000 + n), description: ["Resistor", "Capacitor", "Regulator", "Microcontroller", "Diode"][n % 5]});
for (let i=0; i<big.library.length; i++) {
  if (i % 9 === 0) big.library[i].symbol = null;
  if (i % 7 === 0) big.library[i].footprint = null;
}
require("../../app/packages/library/component-families.js");
WaffleComponentFamilies.create(big,"Receiver front ends",[{defId:"bench-3",part:"AD5940"},{defId:"bench-8",part:"AD5941"}]);
WaffleComponentFamilies.create(big,"Precision impedance",[{defId:"bench-13",part:"AD5941"}]);
const bigDefs = new Map(big.library.map(d => [d.id, d]));
const bix = S.create();
bix.setGroup("commands", commands);
let t0 = now();
S.runNow(bix.sync(big,bigDefs,{notebook:true}));
const buildMs = now() - t0, stats = bix.stats();
// Bounded library prefix results exactly match exhaustive scoring, including a
// frequently used part outside the initial top 160 and different editor geometries.
const recentlyUsed = ["lib:bench-49995","lib:bench-49800","lib:bench-48001"];
for (const mask of [1,2,3]) {
  const opts = {limit:24,recent:recentlyUsed,usage:key => recentlyUsed.includes(key) ? 149 : 0,
    group:r => r.kind === "library" ? "Parts" : "Other",
    filter:r => !r.def || mask === 3 || (r.libraryMask & mask)};
  for (const q of ["r","rc","c","st","1","10","le"]) {
    const warm = bix.search(q,{...opts,libraryView:mask}), full = bix.search(q,{...opts,libraryView:0});
    assert.deepEqual(warm.map(h => [h.rec.key,h.score]),full.map(h => [h.rec.key,h.score]),"exact ranked head for " + mask + "/" + q);
    assert.equal(warm.total,full.total);
  }
}
// The interactive palette knows all ordinary library rows share a group and
// only get exact-title and usage boosts. Compare its scoring path with full
// filter, bonus and usage callbacks, including a previously used deep result.
const libraryUsage = new Map(recentlyUsed.map(key => [key,149]));
bix.setGroup("local-insert",[{key:"fixture:resistor",kind:"insert",label:"Resistor for schematic",run() {}}]);
for (const view of [1,2]) {
  for (const q of ["r","rc","rc0","rc0603fr","rc0603fr-1005","res","resi","resisotr","capacitor","cermaic","ceramic cap","grid","teardorps","r12"]) {
    const exact = S.norm(q);
    let checked = 0;
    const opts = {limit:24,libraryView:view,
      group:r => r.kind === "library" || r.kind === "insert" ? "Parts" : r.kind,
      usage:key => libraryUsage.get(key) || 0,
      filter:r => {checked++; return !r.def || (r.libraryMask & view);},
      bonus:r => r.kind === "library" && r.ln === exact ? 35 : 0};
    const reference = bix.search(q,{...opts,recent:libraryUsage.keys()});
    const totalChecked = checked;
    checked = 0;
    const local = bix.search(q,{...opts,recent:libraryUsage.keys(),libraryRanking:{group:"Parts",exact,usage:libraryUsage}});
    assert.deepEqual(local.map(h=>[h.rec.key,h.score]),reference.map(h=>[h.rec.key,h.score]),"interactive order and score for "+q+"/"+view);
    assert.deepEqual(local.totalByGroup,reference.totalByGroup,"interactive totals for "+q+"/"+view);
    if (q === "res") assert.ok(totalChecked - checked > 4000,"exclude wide library postings from per-record ranking");
  }
}
{
  const words = S.create();
  const input = ["ba1a","b12a","ab1baba2","ab1ba2b3","foobar123"];
  for (const label of input) words.put({key:label,kind:"library",label});
  const hits = text => new Set(words.search(text).map(hit=>hit.rec.key));
  assert.ok(hits("baba").has("ba1a") && !hits("baba").has("b12a"),"each digit needs one edit");
  assert.ok(hits("abababab").has("ab1baba2") && !hits("abababab").has("ab1ba2b3"),"two-edit whole-word digit budget");
  assert.ok(hits("foobat").has("foobar123"),"suffix digits still allow fuzzy prefixes");
}

// Switching off family search selects the ordinary prepared results immediately,
// including when the same initial has family postings and thousands of other parts.
for (const q of ["c","r"]) for (const families of [true,false]) {
  const count = libraryView => {
    let checked = 0;
    const hits = bix.search(q,{kinds:new Set(["library"]),families,libraryView,limit:24,
      filter:()=>{checked++;return true;}});
    return {checked,total:hits.total,rows:hits.map(h=>[h.rec.key,h.score])};
  };
  const fast = count(3), exhaustive = count(0);
  assert.equal(fast.total,exhaustive.total);
  assert.deepEqual(fast.rows,exhaustive.rows);
  assert.ok(fast.checked < 160 && exhaustive.checked > 5000,q + " should use the prepared prefix in both profiles");
  console.log("50k family prefix",JSON.stringify({q,families,fast:fast.checked,exhaustive:exhaustive.checked,total:fast.total}));
}
const queries = ["resistor 10k", "update pcb d", "r1234", "sig123", "stm32f4-102", "teardrops", "polygon pour", "gerber drill", "rc0603fr-100", "updte pbc"];
const lat = [];
for (let rep = 0; rep < 3; rep++) for (const q of queries) for (let n = 1; n <= Math.min(12, q.length); n++) {
  bix.invalidate();
  const t = now(); bix.search(q.slice(0, n), {limit: 160}); lat.push(now() - t);
}
lat.sort((a, b) => a - b);
const p50 = lat[Math.ceil(lat.length * .50) - 1], p95 = lat[Math.ceil(lat.length * .95) - 1];
console.log("search index: " + stats.records + " records, " + stats.tokens + " tokens, build " + buildMs.toFixed(1) +
  " ms; invalidated exhaustive query p50/p95/max " + [p50, p95, lat.at(-1)].map(ms => ms.toFixed(2)).join("/") + " ms");
// This benchmark isolates exhaustive ranking outside the editor. The palette gate measures
// whole handler and DOM work per real input, as well as dispatch to presentation.
// A folder exposes the full title manifest while its renderer owns just one hydrated document.
{
  const refs = Array.from({length:1000},(_,i) => Object.freeze({id:"folder-"+i,kind:i%2 ? "pcb" : "schematic",
    name:i===998 ? "Quasar calibration" : i===999 ? "Aurora receiver" : "Engineering sheet " + i,
    get items() {throw Error("Searching a title tried to hydrate a document.");}}));
  const folder = {id:"lazy-folder",library:[],documents:[{id:refs[0].id,kind:refs[0].kind,name:refs[0].name,
    items:[{id:"only-loaded",kind:"port",text:"LOADED_ONLY"}]}]};
  const opened = [], events = new Map(); let manifestReads = 0;
  const lazyHost = {...host,project:() => folder,defs:() => new Map(),doc:() => folder.documents[0],currentId:() => folder.documents[0].id,
    documentRefs() {manifestReads++; return refs;},on:(name,fn) => events.set(name,fn),
    selectDocument(id) {const ref=refs.find(r=>r.id===id);opened.push(id);
      folder.documents = [{id,kind:ref.kind,name:ref.name,items:[]}];events.get("document")();return Promise.resolve();}};
  P.attach(lazyHost); events.get("change")({source:"open"});
  assert.equal(manifestReads,0,"a closed palette leaves manifest search cold");
  P.readyIndex();
  for (const [title,id] of [["Quasar calibration","folder-998"],["Aurora receiver","folder-999"]]) {
    for (const mode of ["","@"]) assert.equal(P.searchAll(title,mode)[0].key,"doc:"+id);
  }
  assert.equal(P.index().stats().kinds.document,1000);
  assert.deepEqual(opened,[],"reading both result lists hydrates zero owners");
  P.searchAll("Aurora receiver","@")[0].run();
  assert.deepEqual(opened,["folder-999"],"Enter hydrates only the selected board");
  P.readyIndex();
  assert.ok(P.index().has("doc:folder-0") && !P.index().has("lbl:folder-0:only-loaded"),"evicting an owner preserves its title only");
  refs[998] = Object.freeze({id:"folder-998",kind:"schematic",name:"Quasar thermal"});
  refs.splice(997,1); events.get("change")({source:"manifest"});
  const readsBefore = manifestReads; P.readyIndex();
  assert.equal(manifestReads,readsBefore+1);
  assert.equal(P.searchAll("Quasar thermal","@")[0].key,"doc:folder-998");
  assert.ok(!P.index().has("doc:folder-997"));
  assert.equal(P.index().stats().kinds.document,999);
  assert.deepEqual(opened,["folder-999"]);
}
// Reusing starter postings must still allow a project or linked library to shadow them.
{
  for (const f of ["library-panel","footprint-wizard","starter-library","catalogue"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const blank = {library:[],documents:[]}, ix = S.create(), map = new Map();
  const sync = () => S.runNow(ix.sync(blank,map));
  const id = "starter-r-0603", key = "lib:" + id;
  sync();
  const cold = ix.get(key), template = WaffleCatalogue.get(id);
  assert.equal(cold.def,template);
  assert.equal(template,WaffleStarterLibrary.templates().find(d=>d.id===id));
  sync();
  assert.equal(ix.get(key),cold,"warm starter postings remain in the palette index");

  const local = {...Waffle.clone(template),name:"Project's resistor"};
  const linked = {...Waffle.clone(template),name:"Linked library's resistor"};
  const external = {id:"overlay-lib",name:"Overlay library",defs:[linked]};
  const externalKey = "lib:overlay-lib:" + id;
  const sources = globalThis.WaffleLibrarySources;
  try {
    globalThis.WaffleLibrarySources = {libraries:()=>[external]};
    blank.library.push(local);map.set(id,local);sync();
    assert.equal(ix.get(key).def,local);
    assert.equal(ix.get(externalKey).def,linked);
    assert.equal(WaffleCatalogue.get(id,{project:blank}),local);

    blank.library.length=0;map.clear();
    globalThis.WaffleLibrarySources = {libraries:()=>[]};
    sync();
    assert.equal(ix.get(externalKey),null);
    assert.equal(ix.get(key).def,template);
  } finally {globalThis.WaffleLibrarySources=sources;}
}
// Enhanced family lookup follows the owner's canonical metadata and its undo journal.
{
  require("../../app/packages/library/component-families.js");
  require("../../mcp/authoring.js");
  const A = Waffle, F = WaffleComponentFamilies, U = WaffleUndoStore, J = WaffleJournal;
  const family = "Precision impedance AFE", rename = "Measurement network";
  const source = WaffleStarterLibrary.defs()[0];
  const part = (id, name) => ({...A.clone(source),id,name});
  const q = part("afe40-qfn","Lab chip alpha"), l = part("afe41-lfcsp","Lab chip beta"), b = part("afe41-bga","Lab chip gamma");
  const p = {library:[q,l,b],documents:[]};
  const initial = F.create(p,family,[{defId:q.id,part:"AD5940"},{defId:l.id,part:"AD5941"},{defId:b.id,part:"AD5941"}]);
  const lib = {id:"scoped-parts",name:"Fixture source",defs:[part(l.id,"External chip beta")]};
  F.create(lib,"External calibrated range",[{defId:l.id,part:"External AD9142"}]);
  const ix = S.create(), old = S.create(), defs = new Map(p.library.map(d=>[d.id,d]));
  const kinds = new Set(["library"]), history = [], future = [], original = globalThis.WaffleLibrarySources;
  let enhanced = true;
  const sync = (target = ix, mode = enhanced) => S.runNow(target.sync(p,defs,{journal:J,notebook:mode}));
  const results = (query, families) => ix.search(query,{kinds,families}).map(h=>h.rec.key).sort();
  try {
    globalThis.WaffleLibrarySources = {libraries:()=>[lib]};
    J.record(p);sync();sync(old,false);
    const oracle = query => {
      const catalogue = WaffleCatalogue.find(query,{project:p}).map(row=>"lib:"+row.id).sort();
      const mcp = WaffleAuthorV2.headless("find_parts",{query},{project:()=>p,page:items=>({items})}).items.map(row=>"lib:"+row.def_id).sort();
      assert.deepEqual(results(query),catalogue);
      assert.deepEqual(mcp,catalogue);
    };
    oracle(family);
    oracle("AD5941");
    assert.deepEqual(results("AD5941"),["lib:afe41-bga","lib:afe41-lfcsp"]);
    assert.deepEqual(results("External AD9142"),["lib:scoped-parts:afe41-lfcsp"]);
    assert.deepEqual(results("AD5941",false),[],"opting out hides a previously indexed family immediately");
    const heads = (target, query) => target.search(query,{kinds}).map(h=>[h.rec.key,h.score]);
    for (const query of ["qfn","resistor","Lab chip","Impedanxe"]) assert.deepEqual(heads(ix,query),heads(old,query));

    const before=U.mark(p), revision=J.familyVersion(), ordinary=ix.get("lib:starter-r-0603");
    p.componentFamilies[0].name=rename;
    U.checkpoint(history,future,before);J.record(p);
    assert.equal(p.componentFamilies[0].id,initial);
    assert.notEqual(J.familyVersion(),revision);
    sync();
    assert.deepEqual(results(family),[]);
    oracle(rename);
    assert.equal(ix.get("lib:starter-r-0603"),ordinary);
    U.jump(history,future,U.mark(p),-1);sync();
    oracle(family);
    assert.deepEqual(results(rename),[]);

    F.rename(lib,lib.componentFamilies[0].id,"New supplier family");sync();
    assert.deepEqual(results("External calibrated range"),[]);
    assert.deepEqual(results("New supplier family"),["lib:scoped-parts:afe41-lfcsp"]);
    globalThis.WaffleLibrarySources = {libraries:()=>[]};sync();
    assert.deepEqual(results("New supplier family"),[]);
    oracle("AD5941");
    enhanced = false;sync();
    assert.deepEqual(results("AD5941"),[]);
  } finally {globalThis.WaffleLibrarySources=original;U.reset();}
}
// Incremental sync yields within small work budgets on dense multi-part boards so idle slices stay short,
// and runIdle defers when an idle deadline has under 2 ms left without timing out.
{
  const ix = S.create();
  const def = {id: "p-qfn", name: "QFN", footprint: {name: "QFN16", pads: Array.from({length: 8}, (_, i) => ({number: String(i + 1), x: i, y: 0}))}};
  const items = Array.from({length: 200}, (_, i) => ({id: "u" + i, kind: "part", def: def.id, ref: "U" + (i + 1), value: "IC", x: i, y: 0, pinNets: {"1": "GND", "2": "VCC"}}));
  const proj = {library: [def], documents: [{id: "b-yield", kind: "pcb", name: "Dense", items}]};
  const gen = ix.sync(proj, new Map([[def.id, def]]), {library: []});
  let yields = 0, r;
  do { r = gen.next(); if (!r.done) yields++; } while (!r.done);
  assert.ok(yields >= 10, "dense 200-part board yields across small work slices (" + yields + ")");
  assert.equal(r.value.scanned, 200, "scanned count matches total items");

  const origIdle = globalThis.WaffleIdle;
  let queued = null, steps = 0, completed = false;
  globalThis.WaffleIdle = {idle(fn) { queued = fn; return 1; }, cancel() { queued = null; }};
  try {
    function* tiny() { steps++; yield; steps++; return {ok: true}; }
    S.runIdle(tiny(), () => { completed = true; });
    queued({didTimeout: false, timeRemaining: () => 1});
    assert.equal(steps, 0, "tight idle slice (< 2 ms) defers without stepping the generator");
    assert.equal(completed, false);
    queued({didTimeout: false, timeRemaining: () => 8});
    assert.ok(steps >= 1, "generous idle slice advances the generator");
  } finally { globalThis.WaffleIdle = origIdle; }
}
// Palette reopen: a reopening with unchanged state indexes nothing, command-mode open defers files/settings,
// and a change to any source, told or not, is in the next opening.
{
  const p = WaffleParts.example();
  const pcbDoc = p.documents.find(d => d.kind === "pcb");
  const schDoc = p.documents.find(d => d.kind === "schematic");
  const schDoc2 = Waffle.sheet("schematic", "Sheet 2");
  p.documents.push(schDoc2);
  p.layoutBlocks = [{id: "blk-1", name: "AlphaBlock"}];
  const defsMap = new Map(p.library.map(d => [d.id, d]));
  let curId = pcbDoc.id, curUnit = "mm", recentFiles = [{name: "Alpha.waffle", path: "/tmp/Alpha.waffle"}];
  let autosaveFiles = [{slot: "s1", name: "AutoOne", updated: 1000, size: 512, path: "/tmp/AutoOne.waffle", dirty: false}];
  let aliasesObj = {"cmd:fit": ["zoomhome"]};
  let quicklinksArr = [{id: "q1", name: "SpecLink", template: "https://example.invalid/?q={query}"}];
  const listeners = {}, prefListeners = [];
  const mockHost = {
    project: () => p, defs: () => defsMap, currentId: () => curId,
    doc: () => p.documents.find(d => d.id === curId), units: () => curUnit,
    on(t, f) { (listeners[t] ||= []).push(f); },
    onEdit(f) { (listeners.change ||= []).push(f); },
    selectDocument(id) { curId = id; for (const f of listeners.document || []) f(); },
    select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() { return null; }
  };
  const prevView = globalThis.WafflePaletteView, prevLazy = globalThis.WaffleLazy;
  const prevCat = globalThis.WaffleWidgetCatalogue;
  const prevHost = globalThis.WaffleHost, prevPersonal = globalThis.WafflePalettePersonal;
  const prevAutosave = globalThis.WaffleAutosave;
  const prevPrefs = globalThis.WafflePrefs, prevRAF = globalThis.requestAnimationFrame, prevCAF = globalThis.cancelAnimationFrame;
  const prevIdle = globalThis.WaffleIdle;
  let rendered = [], deferredCallbacks = [];
  const fakeInput = {value: "", addEventListener() {}, setSelectionRange() {}, focus() {}};
  const attrs = new Set(["data-palette-commands"]);
  const fakeDialog = {
    open: true, dataset: {mode: "command"}, paletteRequest: null,
    hasAttribute: a => attrs.has(a),
    toggleAttribute(a, on) { if (on) attrs.add(a); else attrs.delete(a); },
    removeAttribute(a) { attrs.delete(a); },
    querySelector: s => s === "[role=combobox]" ? fakeInput : null,
    querySelectorAll: () => [],
    addEventListener() {}, close() { this.open = false; }
  };
  // A source that tells nobody of its changes, as the macros and the names of the sheets are.
  let quiet = [];
  const builtinEntriesFn = ctx => ctx.kind === "pcb"
    ? [...quiet.map(([id, label]) => ({key: "insert:macro-" + id, kind: "command", label, detail: "Run on selection", run() {}})), {key: "insert:pcb-tune", kind: "command", label: "Tune track length", detail: "Routing", run() {}}]
    : [{key: "insert:sch-port", kind: "insert", label: "Port", detail: "Schematic", run() {}}];
  const personalEntriesFn = ctx => [
    ...quicklinksArr.map(l => ({key: "personal:quicklink:" + l.id, kind: "command", label: l.name, detail: "example.invalid", run() {}})),
    ...(ctx.kind === "pcb" ? (ctx.host.project().layoutBlocks || []).map(b => ({key: "personal:block:" + b.id, kind: "insert", label: b.name, detail: "Layout block", run() {}})) : [])
  ];
  const widgetProviderFn = ctx => {
    if (ctx.kind !== "schematic") return [];
    const capturedDocId = ctx.docId;
    return [{
      key: "insert:widget-checklist", kind: "insert", label: "Checklist widget", detail: "Sheet widget",
      run() {
        if (mockHost.currentId() !== capturedDocId) throw Error("The sheet changed. Open the palette again.");
        return capturedDocId;
      }
    }];
  };
  globalThis.WafflePaletteView = {
    create: () => ({open() {}, close() {}, clearCache() {}, results(list) { rendered = list.slice(); }, select() {}})
  };
  globalThis.WaffleLazy = {modules: () => [], need: async () => null};
  globalThis.WaffleWidgetCatalogue = {};
  globalThis.WaffleHost = {recentFiles: () => recentFiles};
  globalThis.WaffleAutosave = {recent: () => autosaveFiles, fmtTime: () => "now", fmtSize: () => "1 KB", openRecent: async () => {}};
  // Deep-clone on every WafflePrefs.get(), matching real app/shell/prefs-theme-i18n/prefs.js behavior.
  globalThis.WafflePrefs = {
    get: k => k === "search.commandAliases" ? JSON.parse(JSON.stringify(aliasesObj))
      : k === "search.quicklinks" ? JSON.parse(JSON.stringify(quicklinksArr)) : null,
    on(prefix, fn) { prefListeners.push([prefix, fn]); return () => {}; }
  };
  const emitPref = key => { for (const [pre, fn] of prefListeners) if (key.startsWith(pre)) fn({key}); };
  globalThis.WafflePalettePersonal = {allAliases: () => new Map(Object.entries(aliasesObj)), entries: personalEntriesFn};
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.WaffleIdle = {afterFrame(fn) { deferredCallbacks.push(fn); }, idle: () => 0, cancel() {}};
  const unreg = [];
  try {
    P.attach(mockHost);
    unreg.push(P.registerProvider("builtin", builtinEntriesFn));
    unreg.push(P.registerProvider("personal", personalEntriesFn));
    unreg.push(P.registerProvider("sheet-widgets", widgetProviderFn));
    P.startIndex();
    const ix = P.index();
    const setCalls = []; // the sources whose records an opening wrote
    const origSetGroup = ix.setGroup;
    ix.setGroup = (name, list) => { const was = ix.version(); origSetGroup(name, list); if (ix.version() !== was) setCalls.push(name); };
    const openMode = (mode, text = "") => {
      deferredCallbacks.length = 0;
      fakeDialog.open = true;
      fakeInput.value = text;
      fakeDialog.dataset.mode = mode === ">" ? "command" : "search";
      fakeDialog.toggleAttribute("data-palette-commands", mode === ">");
      const req = {docId: curId, selection: [], source: "test"};
      fakeDialog.paletteRequest = req;
      P.resume(fakeDialog, req);
      return req;
    };
    const flushDeferred = () => { for (const fn of deferredCallbacks.splice(0)) fn(); };

    // 1. First command-mode open indexes commands + PCB builtin/personal commands and defers files/settings.
    setCalls.length = 0;
    openMode(">");
    assert.ok(setCalls.includes("commands"), "first open indexes commands");
    assert.ok(!setCalls.includes("files"), "command-mode open defers files");
    assert.ok(!setCalls.includes("settings"), "command-mode open defers settings");
    assert.ok(ix.has("insert:pcb-tune"), "PCB command-mode open indexes builtin PCB commands");
    const firstKeys = rendered.map(e => e.key);
    assert.ok(firstKeys.length > 0, "command-mode open renders commands");
    flushDeferred();
    assert.ok(setCalls.includes("files") && setCalls.includes("settings"), "afterFrame materializes deferred files and settings");
    P.close(false);

    // 2. Reopen in command mode with deep-cloning WafflePrefs (aliases + quicklinks set):
    //    0 IX.setGroup calls both synchronously AND after afterFrame!
    setCalls.length = 0;
    openMode(">");
    flushDeferred();
    assert.deepEqual(setCalls, [], "unchanged command-mode reopen with saved aliases/quicklinks indexes nothing");
    assert.deepEqual(rendered.map(e => e.key), firstKeys, "cached reopen matches initial results");
    P.close(false);

    // 3. Keymap/command invalidation refreshes commands immediately.
    setCalls.length = 0;
    const late = WaffleKeymap.registerCommand({id: "test.late", title: "Late arrival", category: "View", run() {}});
    openMode(">", "Late arrival");
    assert.deepEqual(setCalls, ["commands"], "a command registered late is indexed");
    assert.equal(rendered[0]?.key, "cmd:test.late", "a command registered late is found");
    P.close(false);
    late.dispose();
    openMode(">", "Late arrival");
    assert.ok(!rendered.some(e => e.key === "cmd:test.late"), "a command taken away is no longer offered");
    P.close(false);

    // 4. Direct WafflePrefs 'search.' edit invalidates commands and personal provider immediately.
    aliasesObj = {"cmd:route": ["mywirealias"]};
    setCalls.length = 0;
    emitPref("search.commandAliases");
    openMode(">", "mywirealias");
    assert.ok(setCalls.includes("commands"), "direct WafflePrefs alias edit re-indexes commands");
    assert.equal(rendered[0]?.key, "cmd:route", "new personal alias ranks the aliased command first");
    P.close(false);

    // 5. All-mode reopen with unchanged state indexes nothing.
    setCalls.length = 0;
    openMode("", "Alpha");
    assert.deepEqual(setCalls, [], "unchanged All-mode reopen indexes nothing");
    assert.ok(rendered.some(e => e.key === "file:/tmp/Alpha.waffle"), "recent file appears in All mode");
    P.close(false);

    // 6. Renaming a layout block in place (same array length) invalidates provider:personal immediately.
    openMode("", "AlphaBlock");
    assert.ok(rendered.some(e => e.key === "personal:block:blk-1" && e.label === "AlphaBlock"), "initial layout block found");
    P.close(false);
    p.layoutBlocks[0].name = "RenamedBlock";
    setCalls.length = 0;
    openMode("", "RenamedBlock");
    assert.ok(setCalls.includes("provider:personal"), "in-place layout block rename invalidates provider:personal");
    assert.ok(rendered.some(e => e.key === "personal:block:blk-1" && e.label === "RenamedBlock"), "renamed layout block found");
    P.close(false);

    // 7. Changing recent files, autosave path, or units invalidates only that group immediately.
    recentFiles = [{name: "Beta.waffle", path: "/tmp/Beta.waffle"}];
    setCalls.length = 0;
    openMode("", "Beta");
    assert.ok(setCalls.includes("files") && !setCalls.includes("commands") && !setCalls.includes("settings"), "file change re-indexes only files");
    assert.ok(rendered.some(e => e.key === "file:/tmp/Beta.waffle"), "updated file list is immediately searchable");
    P.close(false);

    autosaveFiles = [{slot: "s1", name: "AutoOne", updated: 1000, size: 512, path: "/tmp/MovedAutoOne.waffle", dirty: false}];
    setCalls.length = 0;
    openMode("", "MovedAutoOne");
    assert.ok(setCalls.includes("files"), "autosave path change invalidates files group");
    assert.ok(rendered.some(e => e.key === "recent:s1" && e.detail.includes("/tmp/MovedAutoOne.waffle")), "updated autosave path is reflected");
    P.close(false);

    curUnit = "mil";
    setCalls.length = 0;
    openMode("", "Mils");
    assert.ok(setCalls.includes("settings") && !setCalls.includes("commands") && !setCalls.includes("files"), "unit change re-indexes only settings");
    assert.ok(rendered.some(e => e.key === "set:units-mil" && e.label.includes("(current)")), "updated setting reflects current unit");
    P.close(false);

    // 8. PCB '>' -> Schematic '>': stale PCB builtin commands are purged immediately on command-mode open,
    //    and a second unchanged Schematic '>' reopen indexes nothing.
    mockHost.selectDocument(schDoc.id);
    setCalls.length = 0;
    openMode(">", "Tune track length");
    assert.ok(setCalls.includes("commands") && setCalls.includes("provider:builtin"), "switching PCB -> Schematic purges stale PCB builtin commands");
    assert.ok(!rendered.some(e => e.key === "insert:pcb-tune"), "stale PCB command is absent in Schematic command palette");
    P.close(false);

    setCalls.length = 0;
    openMode(">");
    assert.deepEqual(setCalls, [], "second unchanged Schematic command-mode reopen indexes nothing");
    P.close(false);

    // 9. Multi-sheet sheet-widgets provider invalidation (Sheet 1 -> Sheet 2, same kind 'schematic'):
    //    widget run closure captures the active sheet rather than throwing stale Sheet 1 error.
    openMode("", "Checklist widget");
    const w1 = rendered.find(e => e.key === "insert:widget-checklist");
    assert.ok(w1, "sheet widget indexed on Sheet 1");
    assert.equal(w1.run(), schDoc.id, "sheet widget executes against Sheet 1");
    P.close(false);

    mockHost.selectDocument(schDoc2.id);
    setCalls.length = 0;
    openMode("", "Checklist widget");
    const w2 = rendered.find(e => e.key === "insert:widget-checklist");
    assert.ok(w2, "sheet widget indexed on Sheet 2");
    assert.equal(w2.run(), schDoc2.id, "sheet widget executes against Sheet 2 without stale capture error");
    P.close(false);

    setCalls.length = 0;
    openMode("", "Checklist widget");
    assert.deepEqual(setCalls, [], "unchanged Sheet 2 reopen indexes nothing");
    P.close(false);

    // 10. A source that changes without a word: new, renamed and deleted rows, and rows that swap names.
    mockHost.selectDocument(pcbDoc.id);
    for (const next of [[["a", "Sweep vias"]], [["a", "Sweep vias twice"]], [["a", "Sweep vias twice"], ["b", "Count pads"]],
      [["a", "Count pads"], ["b", "Sweep vias twice"]], [["b", "Sweep vias twice"]], []]) {
      quiet = next;
      openMode(">");
      flushDeferred();
      const offered = ix.source("provider:builtin").filter(e => e.key.startsWith("insert:macro-")).map(e => [e.key.slice(13), e.label]);
      assert.deepEqual(offered, next, "an opening offers the source as it is now");
      P.close(false);
      for (const label of ["Sweep vias", "Sweep vias twice", "Count pads"]) {
        openMode(">", label);
        assert.deepEqual(rendered.filter(e => e.label === label && e.detail === "Run on selection").map(e => e.key.slice(13)),
          next.filter(row => row[1] === label).map(row => row[0]), "searching finds " + label + " only while it is there");
        P.close(false);
      }
    }

    // 11. Usage cache invalidates immediately on remember().
    const pick = P.entries(">").find(e => e.key === "cmd:fit");
    assert.ok(pick);
    P.remember(pick.key);
    openMode(">", "fit");
    assert.equal(rendered[0]?.key, pick.key, "remembered command invalidates usage cache immediately");
    P.close(false);

    // 12. Provider inversion & leave-out: palette works with no WafflePaletteActions global
    // and delegates surface, context and actions through registered providers.
    delete globalThis.WafflePaletteActions;
    const savedForAction = globalThis.WaffleLazy.forAction;
    let shownActions = null, actionModules = null;
    const prevResultTitle = globalThis.WafflePaletteView.resultTitle;
    globalThis.WafflePaletteView.resultTitle = e => e.label;
    globalThis.WaffleLazy.forAction = a => a === "insert-palette" ? actionModules : null;
    // Ensure a library entry is present and leave-out (no insert provider) still opens & searches.
    const libDef = p.library.find(d => d.symbol && d.footprint);
    assert.ok(libDef, "fixture has a library part");
    P.readyIndex();
    openMode("", libDef.name);
    const libRow = rendered.find(e => e.key === "lib:" + libDef.id);
    assert.ok(libRow, "library item appears when palette-actions is absent");
    P.close(false);

    const fakeSurface = {kind: "symbol", point: () => [3, 4], commands: () => [], objects: () => []};
    actionModules = ["WaffleInsertProviderStub"];
    globalThis.WaffleInsertProviderStub = {};
    const offHooks = P.registerProvider("test-hooks", {
      surface: target => target === "surface-target" ? fakeSurface : null,
      context: () => ({dangling: true, customFlag: 42}),
      entries: () => [{key: "insert:stub-note", kind: "insert", group: "Notes", label: "Stub note", run: () => "ran-stub"}],
      actions: () => [{id: "custom-act", label: "Custom provider action", run() {}}]
    });
    fakeDialog.open = true; fakeInput.value = "";
    fakeDialog.dataset.mode = "search"; fakeDialog.toggleAttribute("data-palette-commands", false);
    const reqSurf = {docId: curId, selection: [], target: "surface-target", source: "test"};
    fakeDialog.paletteRequest = reqSurf;
    P.resume(fakeDialog, reqSurf);
    assert.equal(P.context().surface, fakeSurface, "snapshot resolves surface through registered provider");
    assert.equal(P.context().customFlag, 42, "snapshot merges context from registered provider");
    P.close(false);
    offHooks();
    delete globalThis.WaffleInsertProviderStub;
    globalThis.WaffleLazy.forAction = savedForAction;
    if (prevResultTitle !== undefined) globalThis.WafflePaletteView.resultTitle = prevResultTitle;
    else delete globalThis.WafflePaletteView.resultTitle;
    void shownActions;

    ix.setGroup = origSetGroup;
  } finally {
    for (const off of unreg) off?.();
    if (prevView !== undefined) globalThis.WafflePaletteView = prevView; else delete globalThis.WafflePaletteView;
    if (prevLazy !== undefined) globalThis.WaffleLazy = prevLazy; else delete globalThis.WaffleLazy;
    if (prevCat !== undefined) globalThis.WaffleWidgetCatalogue = prevCat; else delete globalThis.WaffleWidgetCatalogue;
    if (prevHost !== undefined) globalThis.WaffleHost = prevHost; else delete globalThis.WaffleHost;
    if (prevAutosave !== undefined) globalThis.WaffleAutosave = prevAutosave; else delete globalThis.WaffleAutosave;
    if (prevPersonal !== undefined) globalThis.WafflePalettePersonal = prevPersonal; else delete globalThis.WafflePalettePersonal;
    if (prevPrefs !== undefined) globalThis.WafflePrefs = prevPrefs; else delete globalThis.WafflePrefs;
    if (prevRAF !== undefined) globalThis.requestAnimationFrame = prevRAF; else delete globalThis.requestAnimationFrame;
    if (prevCAF !== undefined) globalThis.cancelAnimationFrame = prevCAF; else delete globalThis.cancelAnimationFrame;
    if (prevIdle !== undefined) globalThis.WaffleIdle = prevIdle; else delete globalThis.WaffleIdle;
  }
}
// Quick-open typing on a 25.6k-object board + 62 documents stays well under 50 ms synchronously,
// and object previews forward netBox/viewQuery to avoid full-board rescans in scene previews.
{
  const stressProj = Waffle.project("Stress quick-open", WaffleParts.catalogue);
  const oldBoard = stressProj.documents.find(x => x.kind === "pcb");
  const {d: stressBoard} = makeWaffleBenchmarkBoard();
  stressProj.documents = stressProj.documents.map(x => x === oldBoard ? stressBoard : x);
  let nk = 0;
  for (const it of stressBoard.items) {
    if (it.kind === "part") it.pinNets = {"1": "N" + (nk % 64), "2": "N" + ((nk + 1) % 64)};
    else if (it.kind !== "track") it.net = "N" + (nk % 64);
    nk++;
  }
  for (let s = 0; s < 60; s++) stressProj.documents.push(Waffle.sheet("schematic", "Sheet " + (s + 2)));
  const stressDefs = new Map(stressProj.library.map(x => [x.id, x]));
  let queryCalls = 0;
  const stressHost = {
    project: () => stressProj, defs: () => stressDefs, currentId: () => stressBoard.id,
    doc: () => stressBoard, units: () => "mm",
    view: () => ({query: (doc, defs, box) => { queryCalls++; return doc.items.slice(0, 10); }}),
    on() {}, onEdit() {}, selectDocument() {}, select() {}, zoomTo() {}, info() {}, setHighlight() {}, act() {}, canvas() {}
  };
  P.attach(stressHost);
  P.startIndex();
  assert.ok(P.readyIndex(), "stress index built");
  let maxMs = 0;
  for (const word of ["R1", "N12", "res", "gnd", "o2001"]) {
    let q = "";
    for (const ch of word) {
      q += ch;
      const t = now();
      const res = P.searchAll(q, "");
      const dt = now() - t;
      if (dt > maxMs) maxMs = dt;
      assert.ok(dt < 50, "quick-open query " + JSON.stringify(q) + " stayed under 50 ms (" + dt.toFixed(2) + " ms)");
      if (q === "N12" && res[0]?.preview) {
        const pv = res[0].preview();
        assert.equal(pv?.kind, "scene-pcb");
        assert.equal(typeof pv.scene?.viewQuery, "function", "active-board scene preview exposes spatial viewQuery");
        pv.scene.viewQuery([0, 0, 10, 10]);
        assert.equal(queryCalls, 1, "scene preview viewQuery routes through host.view().query");
      }
    }
  }
  console.log("stress quick-open (25.6k items + 62 docs): max sync search " + maxMs.toFixed(2) + " ms");
}
// Compaction with > BROAD library records must not corrupt preparedLibrary/wideLibrary bitsets.
{
  const cx = S.create(), freshCx = S.create();
  const baseDef = WaffleParts.catalogue.find(p => p.id === "std-r");
  const libDefs = [];
  for (let n = 0; n < 4200; n++) {
    const def = {...baseDef, id: "cmp-" + n, name: ["RC0603FR", "GRM188R7", "LM317", "STM32F4"][n % 4] + "-" + (1000 + n),
      description: ["Resistor", "Capacitor", "Regulator", "Microcontroller"][n % 4]};
    if (n % 5 === 0) def.symbol = null;
    if (n % 7 === 0) def.footprint = null;
    libDefs.push(def);
  }
  const cmpProj = {documents: [Waffle.sheet("schematic", "Sheet1")], library: libDefs};
  const cmpDefs = new Map(libDefs.map(d => [d.id, d]));
  // Add non-library records first so token IDs and record IDs shift when compacted.
  for (let n = 0; n < 5000; n++) cx.put({key: "tmp:" + n, kind: "port", label: "ZTEMP_" + n, detail: "TempPort " + n});
  S.runNow(cx.sync(cmpProj, cmpDefs, {library: libDefs}));
  S.runNow(freshCx.sync(cmpProj, cmpDefs, {library: libDefs}));
  // Removing all 5000 non-library records crosses dead > 2000 && dead > live -> triggers compact().
  for (let n = 0; n < 5000; n++) cx.remove("tmp:" + n);
  assert.ok(cx.stats().stale < 1000, "compaction ran after removing non-library records");
  const usage = new Map([["lib:cmp-4199", 100]]);
  const checkMatches = label => {
    for (const view of [1, 2, 3]) {
      const opts = {limit: 24, libraryView: view, kinds: new Set(["library"]),
        filter: r => !r.def || view === 3 || !!(r.libraryMask & view)};
      for (const q of ["r", "rc", "g", "gr", "l", "s"]) {
        const got = cx.search(q, opts), ref = freshCx.search(q, opts), exh = cx.search(q, {...opts, libraryView: 0});
        assert.equal(got.total, ref.total, label + " total for " + q + "/" + view);
        assert.deepEqual(got.map(h => [h.rec.key, h.score]), ref.map(h => [h.rec.key, h.score]), label + " hits for " + q + "/" + view);
        assert.equal(got.total, exh.total, label + " exhaustive total for " + q + "/" + view);
      }
      if (view === 1 || view === 2) {
        for (const q of ["res", "resistor", "cap", "capacitor", "reg"]) {
          const rankOpts = {...opts, group: () => "Parts", usage: k => usage.get(k) || 0, recent: usage.keys(),
            bonus: r => r.ln === q ? 35 : 0, libraryRanking: {group: "Parts", exact: q, usage}};
          const got = cx.search(q, rankOpts), ref = freshCx.search(q, rankOpts);
          assert.equal(got.total, ref.total, label + " wide total for " + q + "/" + view);
          assert.deepEqual(got.map(h => [h.rec.key, h.score]), ref.map(h => [h.rec.key, h.score]), label + " wide hits for " + q + "/" + view);
        }
      }
    }
  };
  checkMatches("immediately after compact()");
  S.runNow(cx.prepareLibrary());
  S.runNow(cx.prepareWideLibrary());
  checkMatches("after rebuilding preparedLibrary and wideLibrary post-compact()");

  // Triggering compact() mid-yield of prepareWideLibrary() (both in the libraryPost scan loop
  // and in the inner postings loop) and mid-yield of prepareLibrary() must abort cleanly without
  // throwing or corrupting the rebuilt caches.
  for (const stage of ["library", "wide-scan", "wide-posts"]) {
    const mid = S.create();
    for (let n = 0; n < 5000; n++) mid.put({key: "tmp:" + n, kind: "port", label: "ZTEMP_" + n, detail: "TempPort " + n});
    S.runNow(mid.sync(cmpProj, cmpDefs, {library: libDefs}));
    // Force a fresh build pass so the generators actually run and yield.
    mid.remove("lib:cmp-0");
    mid.put({key: "lib:cmp-0", kind: "library", def: libDefs[0], label: libDefs[0].name, detail: libDefs[0].description,
      libraryMask: (libDefs[0].symbol ? 1 : 0) | (libDefs[0].footprint ? 2 : 0)});
    const gen = stage === "library" ? mid.prepareLibrary(true) : mid.prepareWideLibrary();
    let step = gen.next();
    assert.equal(step.done, false, stage + " generator yielded");
    if (stage === "wide-posts") {
      // Advance past the libraryPost scan yields (id % 4096 === 4095) into the inner posts loop.
      for (let k = 0; k < 4 && !step.done; k++) step = gen.next();
      assert.equal(step.done, false, "wide-posts generator yielded inside inner loop");
    }
    // Now remove all 5000 temp records to trigger compact() while the generator is suspended.
    for (let n = 0; n < 5000; n++) mid.remove("tmp:" + n);
    assert.ok(mid.stats().stale < 1000, stage + " triggered compact() mid-yield");
    // Resuming the stale generator must return immediately without throwing.
    const next = gen.next();
    assert.equal(next.done, true, stage + " stale generator aborted immediately after compact()");
    S.runNow(mid.prepareLibrary());
    S.runNow(mid.prepareWideLibrary());
    for (const view of [1, 2]) {
      const opts = {limit: 24, libraryView: view, kinds: new Set(["library"]),
        filter: r => !r.def || !!(r.libraryMask & view)};
      const got = mid.search("resistor", opts), ref = freshCx.search("resistor", opts);
      assert.equal(got.total, ref.total, stage + " total after mid-yield compact()");
      assert.deepEqual(got.map(h => [h.rec.key, h.score]), ref.map(h => [h.rec.key, h.score]), stage + " hits after mid-yield compact()");
    }
  }
}
console.log("PASS search-index");
