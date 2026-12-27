"use strict";
// Layer sets (layer-sets.js): built-in sets from the stack-up (Signal / Plane), custom sets
// stored on the board and accepted by the project validator, and the editor host flow.
const assert = require("node:assert/strict");
require("../../app/shell/prefs-theme-i18n/i18n.js");
for (const m of ["model", "parts", "stackup", "layer-sets", "pcb-appearance", "pcb-layer-bar"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const L = WaffleLayerSets, S = WaffleStackup;
const p = WaffleParts.example(), board = p.documents[1], defs = new Map(p.library.map(d => [d.id, d]));
board.stackup = S.preset("4");
const lay = L.layers(board, defs);
assert.deepEqual(lay.copper.map(c => c.type), ["Signal", "Plane", "Plane", "Signal"]);
assert.ok(lay.other.includes("Silk") && lay.other.includes("Multi"));
assert.deepEqual(L.shown(board, defs, "signal"), ["Top", "Bottom", "Multi"]);
assert.deepEqual(L.shown(board, defs, "plane"), ["Inner 1", "Inner 2", "Multi"]);
assert.ok(!L.shown(board, defs, "nonsignal").some(k => /^(Top|Bottom|Inner \d+)$/.test(k)));
assert.ok(L.shown(board, defs, "mech").every(k => /mech|keep|outline|dimension|assembly|courtyard|fab/i.test(k)));
assert.equal(L.shown(board, defs, "all").length, lay.copper.length + lay.other.length);
assert.equal(L.shown(board, defs, "nope"), null);
// A board can place the same footprint many times. Its artwork contributes the same layers at every placement.
let shapeReads = 0, revision = 1;
const artwork = [{layer:"Mechanical 3"}, {layer:"Bottom mask"}];
const footprint = {get shapes() {shapeReads++; return artwork;}, pads:[{layer:"Top"}]};
const layerDefs = new Map([["a",{footprint}], ["b",{footprint}]]);
const items = Array.from({length:200}, (_, i) => ({kind:"part", def:i % 2 ? "a" : "b"}));
items.push({kind:"track",layer:"Inner 9"}, {kind:"line",layer:"Bottom silk"});
const layersHost = {doc:() => ({items}), defs:() => layerDefs, revision:() => revision};
const names = WafflePCBLayerBar.otherLayers(layersHost);
assert.deepEqual(names, ["Mechanical","Mechanical 3","Silk","Bottom silk","Bottom mask","Keepout","Multi"]);
assert.equal(shapeReads, 1);
assert.equal(WafflePCBLayerBar.otherLayers(layersHost), names, "reuse the same result between edits");
assert.equal(shapeReads, 1);
artwork.push({layer:"Top paste"}); revision++;
assert.ok(WafflePCBLayerBar.otherLayers(layersHost).includes("Top paste"));
assert.equal(shapeReads, 2, "a new revision reads the shared artwork once");
const nextDoc = {id:"layers", items:[{kind:"line",layer:"Mechanical 7"}]};
const nextHost = {...layersHost, doc:() => nextDoc};
assert.ok(WafflePCBLayerBar.otherLayers(nextHost).includes("Mechanical 7"));
const firstDoc = {id:nextDoc.id, items};
const firstHost = {...layersHost, doc:() => firstDoc};
const retainedNames = WafflePCBLayerBar.otherLayers(firstHost);
assert.ok(retainedNames.includes("Mechanical 3") && !retainedNames.includes("Mechanical 7"),
  "distinct boards with the same ID discover their own layer names");
const tabs = {dataset:{layers:"board tabs"}, children:["old PCB tab"], replaceChildren(){this.children.length=0;}};
WafflePCBLayerBar.release(tabs);
assert.deepEqual(tabs.children, [], "replacement releases the previous tab handlers");
assert.equal(tabs.dataset.layers, undefined);
assert.notEqual(WafflePCBLayerBar.otherLayers(firstHost), retainedNames, "replacement releases the layer discovery cache");
// Non-copper layer tabs can be activated as the current drawing layer and stay active across sync().
{
  const savedNav = globalThis.WaffleNavCommon;
  const makeNode = (tag, text, cls) => {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      textContent: text || "",
      className: cls || "",
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; } },
      children: [],
      classList: { contains: c => node.className.split(/\s+/).includes(c) },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(attrs, k) ? attrs[k] : null; },
      removeAttribute(k) { delete attrs[k]; },
      append(...kids) { node.children.push(...kids); },
      replaceChildren(...kids) { node.children.length = 0; node.children.push(...kids); }
    };
    return node;
  };
  globalThis.WaffleNavCommon = {
    el: (tag, text, cls) => makeNode(tag, text, cls),
    button: (text, fn, cls) => { const b = makeNode("button", text, cls); b.onclick = fn; return b; },
    shortcutTitle() {}
  };
  try {
    let active = "Top";
    const barHidden = new Set(["Keepout"]), bar = makeNode("div", "", "layer-tabs");
    bar.closest = () => null;
    const barHost = {
      doc: () => board, defs: () => defs, revision: () => 1,
      activeLayer: () => active, setLayer: v => { active = v; },
      hiddenLayers: () => barHidden
    };
    const syncBar = () => WafflePCBLayerBar.sync(bar, barHost, ["Top", "Bottom"], "all", {visibilityChanged() {}});
    assert.equal(syncBar(), "Top");
    const mechTab = bar.children.find(b => b.dataset.layer === "Mechanical");
    const keepTab = bar.children.find(b => b.dataset.layer === "Keepout");
    assert.ok(mechTab && keepTab, "Mechanical and Keepout tabs are rendered");
    assert.equal(keepTab.getAttribute("aria-pressed"), "false");
    mechTab.onclick();
    assert.equal(active, "Mechanical");
    assert.equal(syncBar(), "Mechanical", "sync preserves active non-copper layer");
    assert.equal(mechTab.getAttribute("aria-current"), "true");
    assert.equal(bar.children.find(b => b.dataset.layer === "Top").getAttribute("aria-pressed"), "false");
    keepTab.onclick();
    assert.equal(active, "Keepout");
    assert.ok(!barHidden.has("Keepout"), "activating a hidden non-copper layer shows it");
    assert.equal(syncBar(), "Keepout");
    assert.equal(keepTab.getAttribute("aria-current"), "true");
    assert.equal(keepTab.getAttribute("aria-pressed"), "true");
    // Each tab says what a press does, and only what changed is set again (as the tooltip host turns a title
    // into data-tooltip, a tab whose tooltip already reads so keeps it).
    assert.match(keepTab.title, /\(current layer\)$/, "the current tab's tooltip: " + keepTab.title);
    assert.match(mechTab.title, /^Make .+ the current layer$/, "another tab's: " + mechTab.title);
    for (const b of bar.children) if (b.dataset.layer) { b.setAttribute("data-tooltip", b.title); b.title = ""; b.removeAttribute("title"); }
    let sets = 0;
    for (const b of bar.children) { let t = ""; Object.defineProperty(b, "title", {configurable: true, get: () => t, set: v => { t = v; sets++; }}); }
    syncBar();
    assert.equal(sets, 0, "a tab whose tooltip reads as it should is not told again");
    mechTab.onclick(); syncBar();
    assert.equal(sets, 2, "making another layer current retitles the two tabs it changes");
    // While liveRoute() is active, clicking a hidden non-copper tab forwards to host.setLayer without unhiding it.
    let refused = null;
    barHost.liveRoute = () => true;
    barHost.setLayer = v => { refused = v; };
    active = "Top";
    barHidden.add("Keepout");
    syncBar();
    keepTab.onclick();
    assert.equal(refused, "Keepout");
    assert.equal(active, "Top", "live routing stays on copper");
    assert.ok(barHidden.has("Keepout"), "live routing refusal leaves hiddenLayers untouched");
    WafflePCBLayerBar.release(bar);
  } finally {
    globalThis.WaffleNavCommon = savedNav;
  }
}
// Host flow: apply a set, save the current visibility, rename and delete it (undoable edits).
const hidden = new Set(); let edits = 0, info = "";
const host = {doc:() => board, defs:() => defs, project:() => p, hiddenLayers:() => hidden, copperLayers:() => lay.copper.map(c => c.key), activeLayer:() => "Top",
  edit(fn) {edits++; fn();}, info(t) {info = t;}, redraw() {}, registerAction() {}, canvas:() => null};
L.attach(host);
assert.ok(L.applySet("plane"));
assert.ok(hidden.has("Silk") && hidden.has("Top") && !hidden.has("Inner 1"), [...hidden].join());
assert.ok(L.applySet("mech") && !hidden.has("Top"), "a set without copper keeps the current layer visible");
L.applySet("plane");
assert.equal(L.active(board.id), "plane");
L.saveAs("Planes and top");
assert.equal(edits, 1); assert.equal(board.layerSets[0].name, "Planes and top");
assert.deepEqual(board.layerSets[0].shown.sort(), ["Inner 1", "Inner 2", "Multi"]);
assert.ok(A_valid(), "the project validator accepts doc.layerSets");
assert.ok(L.applySet("all")); assert.equal(hidden.size, 0);
assert.ok(L.choose("custom:Planes and top")); assert.ok(hidden.has("Bottom"));
assert.throws(() => L.saveAs("Signal layers"), /built-in/);
assert.throws(() => L.saveAs(""), /name/);
L.rename("Planes and top", "Inner"); assert.equal(board.layerSets[0].name, "Inner");
L.remove("Inner"); assert.equal(board.layerSets, undefined);
assert.throws(() => L.validate([{name:"a", shown:[1]}]), /malformed/);
assert.throws(() => L.validate(Array(40).fill(0).map((_, i) => ({name:"s" + i, shown:[]}))), /at most/);
function A_valid() {board.layerSets && L.validate(board.layerSets); try {Waffle.validate(JSON.parse(JSON.stringify(p))); return true;} catch (e) {console.log(e.message); return false;}}
console.log("PASS layer sets: built-in Signal/Plane/Non-Signal/Mechanical/All, custom sets on the board, " + info);
