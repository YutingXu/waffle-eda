"use strict";
// Polygon Pour dialog (WafflePolygonPourUI.open) internal plane row: shown only on Plane-type inner layers
// of the stack, ticking it numbers the plane for its layer, a relief edit changes only the edited value
// of the plane's own pad and via reliefs, and a plane moved to an outer layer becomes a positive pour.
// Pour says what it filled, or why it did not.
const assert = require("node:assert/strict");
let parseHTML;
try { ({parseHTML} = require("linkedom")); } catch { console.log("SKIP polygon-pour-dialog: linkedom is not installed"); return; }
const w = parseHTML("<!doctype html><html><body></body></html>");
for (const k of ["document", "window", "Event"]) globalThis[k] = w[k];
// linkedom lacks a few form and dialog behaviours the dialog uses.
const proto = tag => w.document.createElement(tag).constructor.prototype;
Object.assign(proto("dialog"), {showModal() { this.open = true; }, close() { this.open = false; this.dispatchEvent(new w.Event("close")); }});
proto("select").add = function (o) { this.appendChild(o); };
Object.defineProperty(proto("select"), "value", {get() { return this._v ?? this.querySelector("option")?.getAttribute("value") ?? ""; }, set(v) { this._v = String(v); }, configurable: true});
Object.defineProperty(proto("input"), "checked", {get() { return this._c ?? this.hasAttribute("checked"); }, set(v) { this._c = !!v; }, configurable: true});
Object.defineProperty(proto("input"), "value", {get() { return this._val ?? this.getAttribute("value") ?? ""; }, set(v) { this._val = String(v); }, configurable: true});
globalThis.Option = function (t, v) { const o = w.document.createElement("option"); o.textContent = t; o.setAttribute("value", v); return o; };
if (!globalThis.performance) globalThis.performance = require("node:perf_hooks").performance;
globalThis.WaffleNavCommon = {ready() {}};
for (const m of ["model", "project-session", "spatial", "pcb-appearance", "pcb-pours", "impedance", "stackup", "polygon-pour", "dialog", "polygon-pour-ui", "signals", "rules", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index", "design-query"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const PP = WafflePolygonPour;
const rect = [[0, 0], [30, 0], [30, 20], [0, 20]];
const relief = (expansion, airGap, width, entries) => ({expansion, airGap, width, entries});

// A 6-layer board: Inner 1 and Inner 4 are Plane-type, Inner 2 and Inner 3 Signal.
function open(fields, extra = [], more = {}) {
  const doc = {kind: "pcb", outline: rect, stackup: WaffleStackup.preset(6), items: [
    {id: "v", kind: "via", x: 10, y: 10, diameter: .8, drill: .3, layer: "Multi", net: "GND"},
    ...["Inner 1", "Inner 2", "Inner 4"].map((layer, k) => ({id: "t" + k, kind: "track", layer, points: [[1, 1], [2, 1]], width: .2, net: "SIG"})), ...extra], ...more}, said = [];
  const pour = PP.make(rect, {id: "pp", net: "GND", ...fields});
  doc.items.push(pour);
  const dlg = WafflePolygonPourUI.open({doc, defs: new Map(), polygon: pour, edit: fn => fn(), info: m => said.push(m)});
  const byLabel = l => [...dlg.querySelectorAll("[aria-label]")].find(n => n.getAttribute("aria-label") === l);
  const row = [...dlg.querySelectorAll("label.ui-checkbox-row")].find(l => l.textContent.includes("Internal plane"));
  const set = (label, v) => { const n = byLabel(label); n.value = v; n.dispatchEvent(new w.Event(n.tagName === "SELECT" ? "change" : "input")); };
  const tick = on => { const box = row.querySelector("input"); box.checked = on; box.dispatchEvent(new w.Event("change")); };
  const ok = () => { [...dlg.querySelectorAll("button")].find(b => b.textContent === "Pour").onclick(); return doc.items.find(i => i.id === "pp"); };
  return {doc, dlg, row, set, tick, ok, byLabel, said};
}

// Opening the dialog on a pour shows its preview, and Preview works it out again.
{
  const d = open({layer: "Top"});
  assert.match(d.dlg.textContent, /1 region · 0 dead islands removed · \d+ ms/, "the status counts the preview's regions");
  assert.ok(d.dlg.querySelector(".pp-copper"), "the copper is drawn");
  d.dlg.querySelector(".pp-copper").remove();
  [...d.dlg.querySelectorAll("button")].find(b => b.textContent === "Preview").onclick();
  assert.ok(d.dlg.querySelector(".pp-copper"), "Preview draws it again");
}

// The row shows on Plane-type inner layers only.
{
  const d = open({layer: "Inner 2"});
  assert.equal(d.row.hidden, true, "Signal-type inner layer: no plane row");
  d.set("Layer", "Inner 1");
  assert.equal(d.row.hidden, false, "Plane-type inner layer: the row shows");
  d.set("Layer", "Top");
  assert.equal(d.row.hidden, true, "outer layer: no plane row");
}
// Ticking numbers the plane for its layer: the lowest number no other layer uses.
{
  const d = open({layer: "Inner 1"}, [PP.make(rect, {id: "other", layer: "Inner 4", net: "VCC", powerPlane: {sourceLayer: "PLANE1"}})]);
  d.tick(true);
  assert.deepEqual(d.ok().powerPlane, {sourceLayer: "PLANE2"});
}
// A relief edit sets only that value, for pads and vias; untouched values keep their own pad and via values.
{
  const plane = () => ({sourceLayer: "PLANE1", pad: relief(.1, .25, .3, 4), via: relief(.05, .2, .2, 2)});
  const d = open({layer: "Inner 1", powerPlane: plane(), reliefAirGap: .5, reliefConductorWidth: .4});
  assert.equal(d.byLabel("Air gap").value, "0.25", "the rows show the plane's own reliefs");
  d.set("Air gap", "0.3");
  const p = d.ok();
  assert.deepEqual(p.powerPlane, {sourceLayer: "PLANE1", pad: relief(.1, .3, .3, 4), via: relief(.05, .3, .2, 2)});
  assert.equal(p.reliefAirGap, .5, "the pour's own relief is kept");
  const same = open({layer: "Inner 1", powerPlane: plane()}).ok();
  assert.equal(JSON.stringify(same.powerPlane), JSON.stringify(plane()), "Pour without edits keeps both groups as they were");
}
// A plane moved to an outer layer with the box still ticked becomes a positive pour there.
{
  const d = open({layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1"}});
  d.set("Layer", "Top");
  const p = d.ok();
  assert.equal(p.layer, "Top");
  assert.equal(p.powerPlane, undefined);
}
// What Pour says of a pour that was filled and of one that a copper rule stopped.
{
  const d = open({layer: "Top"});
  d.ok();
  assert.match(d.said.at(-1), /^Polygon poured · 1 region · \d+ ms$/);
  const near = {...WaffleRules.create().list.find(r => r.type === "clearance"), id: "wide", name: "Wide gap", enabled: true, priority: 1, gap: .9,
    scope: {languageVersion: 1, source: "object near U1 within 3 mm"}, scope2: {languageVersion: 1, source: "object"}}, part = id => ({id, kind: "part", def: "x", ref: "U1", x: 12, y: 10, angle: 0, layer: "Top", pinNets: {}});
  const stopped = open({layer: "Top"}, [part("a"), part("b")], {rules: {...WaffleRules.create(), list: [near]}});
  assert.match(stopped.dlg.querySelector(".pp-status").textContent, /^Wide gap .*Choose a unique object/);
  stopped.ok();
  assert.match(stopped.said.at(-1), /^The GND on Top pour has no copper: a design rule could not be applied \(Wide gap/);
  assert.deepEqual(WaffleCopper.regions(stopped.doc), []);
}
console.log("polygon-pour-dialog: ok");
