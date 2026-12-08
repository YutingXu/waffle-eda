"use strict";
// The connection lines (canvas.js drawAirwires) keep their paths: a frame that draws the same airwires,
// highlight, net colours and viewport again strokes the paths it made last time, without reading the
// airwires; any of them changing makes the paths again, and the paths hold the lines a frame without
// Path2D draws one by one (those whose box meets the viewport, the highlighted net's only, tinted nets
// apart).
// Run: node tests/canvas/canvas-airwire-paths.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "connectivity", "canvas"]) require(appFile(m + ".js"));
let made = 0;
class Path { constructor() { made++; this.lines = []; } moveTo(x, y) { this.at = [x, y]; } lineTo(x, y) { this.lines.push([...this.at, x, y]); } }
globalThis.Path2D = Path;
const strokes = [], direct = [];
let pen = null;
const ctx = new Proxy({moveTo(x, y) { pen = [x, y]; }, lineTo(x, y) { direct.push([...pen, x, y]); }, beginPath() {}, stroke(path) { strokes.push({path, style: this.strokeStyle}); }}, {get: (t, k) => t[k] ?? (() => {}), set: (t, k, v) => { t[k] = v; return true; }});
const v = WaffleCanvas.create({isConnected: true, getContext: () => ctx, getBoundingClientRect: () => ({width: 400, height: 300})}); v.onRepaint(() => {});
const I = v.internals(), defs = new Map();
const via = (id, x, y, net) => ({id, kind: "via", x, y, net, diameter: .6, drill: .3, layer: "Multi"});
const board = items => ({...Waffle.sheet("pcb", "Wires"), items});
const doc = board([via("a", 0, 0, "A"), via("b", 10, 0, "A"), via("c", 20, 5, "A"), via("d", 0, 20, "B"), via("e", 30, 20, "B"), via("f", 60, 60, "C"), via("g", 62, 61, "C")]);
const draw = (d, viewport, highlight = null, colors = null) => { strokes.length = 0; const before = made; I.drawAirwires(d, defs, viewport, highlight, false, colors); return {made: made - before, strokes: strokes.slice()}; };
const lines = s => s.strokes.flatMap(x => x.path.lines).map(l => l.join()).sort();
const wires = I.airwireConnectivity(doc, defs).airwires;
assert.equal(wires.length, 4, "four airwires");
const all = [-100, -100, 100, 100];
let first = draw(doc, all);
assert.equal(first.made, 1, "one path for the untinted lines");
assert.deepEqual(lines(first), wires.map(w => [...w.from, ...w.to].join()).sort(), "the path holds every line");
let again = draw(doc, all);
assert.equal(again.made, 0, "the same frame again makes no path");
assert.equal(again.strokes[0].path, first.strokes[0].path, "and strokes the path it made");
assert.equal(draw(doc, [-1, -1, 5, 1]).made, 1, "another viewport makes the paths again");
assert.deepEqual(lines(draw(doc, [-1, -1, 5, 1])), ["0,0,10,0"], "only the lines whose box meets it");
draw(doc, all);
assert.deepEqual(lines(draw(doc, all, "B")), ["0,20,30,20"], "a highlighted net's lines alone");
const tint = draw(doc, all, null, new Map([["C", "#ff0000"]]));
assert.equal(tint.made, 2, "a tinted net has its own path");
assert.deepEqual(tint.strokes.map(s => [s.style, s.path.lines.length]).slice(1), [["#ff0000", 1]], "stroked in its colour");
assert.equal(draw(doc, all, null, new Map([["C", "#ff0000"]])).made, 0, "net colours of the same content keep the paths");
assert.equal(draw(doc, all, null, new Map([["C", "#00ff00"]])).made, 2, "other colours make them again");
const other = board(doc.items.map(i => i.id === "g" ? {...i, x: 70} : i));
assert.notEqual(I.airwireConnectivity(other, defs).airwires, wires);
assert.equal(draw(other, all).made, 1, "other airwires make the paths again");
// Without Path2D the lines are drawn on the context, as the paths hold them.
const P = globalThis.Path2D; delete globalThis.Path2D;
direct.length = 0; I.drawAirwires(doc, defs, all, null, false, null);
assert.deepEqual(direct.map(l => l.join()).sort(), lines(first), "without Path2D, the same lines");
globalThis.Path2D = P;
console.log("ok - connection lines keep their paths while the airwires, highlight, colours and viewport stand");
