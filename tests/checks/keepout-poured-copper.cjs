"use strict";
// Keep-outs over poured copper (pcb-draw.js keepoutViolations): a poured region's points are made only when read,
// and a keep-out reads the region's edges near it from the region's rings in place. The findings equal those of
// the features made whole (the same module with the rings not kept), keep-out by keep-out, for keep-outs across
// the pours' edges, inside the copper, inside its holes and outside it, on one layer and on every layer; and again
// after edits of keep-outs, objects, polygons and fills. A check after an edit decodes only copper runs that
// changed or are near a keep-out, and none of a layer where no keep-out restricts copper.
// Run: node tests/checks/keepout-poured-copper.cjs
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
for (const m of ["model", "nav-common", "spatial", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, lazy = WafflePCBDraw;
// The same module with the rings not kept and no layer skipped: every poured feature made whole, every edge on the edge grid.
const source = readFileSync(appFile("pcb-draw.js"), "utf8"), marker = "POURED.set(f, copper); ";
const skipping = "keepoutCopper(i, defs, doc, wanted, copper);";
assert.ok(source.includes(marker), "pcb-draw.js keeps a poured feature's rings");
assert.ok(source.includes(skipping), "pcb-draw.js skips the layers no keep-out restricts");
new Function(source.replace(marker, "").replace(skipping, "keepoutCopper(i, defs, doc, undefined, copper);"))();
const whole = globalThis.WafflePCBDraw;
globalThis.WafflePCBDraw = lazy;
assert.notEqual(whole, lazy);

const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Keep-outs over pours"), doc = p.documents.find(d => d.kind === "pcb");
const defs = new Map(p.library.map(d => [d.id, d]));
doc.outline = rect(0, 0, 40, 30);
const NETS = ["GND", "SIG", "A", "B", "C"];
const {d: bench, defs: benchDefs} = makeWaffleBenchmarkBoard(14);
for (const [id, def] of benchDefs) if (!defs.has(id)) {defs.set(id, def); p.library.push(def);}
let k = 0;
for (const i of bench.items) {
  if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5];
  if (i.x != null) i.x += 2;
  if (i.y != null) i.y += 2;
  if (i.points) i.points = i.points.map(q => [q[0] + 2, q[1] + 2]);
  k++; doc.items.push(i);
}
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top"}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom"}));
P.apply(doc, defs, {project: p, reuse: false});
const regions = doc.pcbDrawing.pours.length;
assert.ok(regions >= 3, "the pours are poured: " + regions);

// Keep-outs: short tracks and small rectangles, scattered by a fixed sequence, on Top or on every layer.
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (let n = 0; n < 160; n++) {
  const x = 0.5 + rnd() * 39, y = 0.5 + rnd() * 29, layer = n % 3 ? "Top" : "Keep-Out";
  if (n % 2) doc.items.push({id: "kt" + n, kind: "track", layer, net: "", width: 0.05 + rnd() * 0.5, keepout: true, points: [[x, y], [x + rnd() * 2, y + rnd() * 0.5]]});
  else {const w = 0.05 + rnd() * 1.5, h = 0.05 + rnd() * 1.5; doc.items.push({id: "kp" + n, kind: "graphic", layer, net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(x, y, x + w, y + h)});}
}
const found = D => D.keepoutViolations(doc, defs, {limit: Infinity});
const a = found(lazy), b = found(whole);
assert.ok(b.some(v => /Poured copper/.test(v.title)), "poured copper under keep-outs: " + b.length + " findings");
assert.deepEqual(a, b, "the findings of poured copper read in place equal those of the features made whole");
// A poured feature made whole on read is the feature made at once.
const poly = doc.items.find(i => i.id === "top"), [f] = lazy.pourFeatures(doc, poly), [g] = whole.pourFeatures(doc, poly);
assert.deepEqual(JSON.parse(JSON.stringify(f)), JSON.parse(JSON.stringify(g)));

// Edits: a keep-out moved, put on another layer, let copper through, added and removed; an object moved; a
// polygon's outline and clearance changed; each with or without a refill.
const keeps = () => doc.items.filter(i => lazy.isKeepout(i)), pick = l => l[Math.floor(rnd() * l.length)];
const shift = (i, d) => {const x = (rnd() - .5) * d, y = (rnd() - .5) * d; if (i.points) i.points = i.points.map(q => [q[0] + x, q[1] + y]); else {i.x += x; i.y += y;}};
const EDITS = [() => shift(pick(keeps()), 3), () => {pick(keeps()).layer = pick(["Top", "Bottom", "Keep-Out"]);}, () => {pick(keeps()).keepoutRestrictions = pick([undefined, 1, 4]);},
  () => doc.items.push({...pick(keeps()), id: "new" + doc.items.length}), () => doc.items.splice(doc.items.indexOf(pick(keeps())), 1),
  () => shift(pick(doc.items.filter(i => i.kind === "via" || i.kind === "part")), 4), () => shift(poly, 1), () => {poly.clearance = pick([.2, .5]);}];
let total = 0;
for (let n = 0; n < 48; n++) {
  EDITS[n % EDITS.length]();
  if (n % 3) P.apply(doc, defs, {project: p});
  const rows = found(lazy); total += rows.length;
  assert.deepEqual(rows, found(whole), "after edit " + n);
}
assert.ok(total > 48, "findings over the edits: " + total);

// What a check decodes: the runs of the copper read (their rings), with nothing left cached by the pour module.
const C = WafflePCBPours, contours = C.contours, decoded = new Set();
const reading = fn => {
  decoded.clear();
  C.contours = r => {for (const run of C.copperRuns(C.copperOf(r))) decoded.add(run); return contours(r);};
  try {fn();} finally {C.contours = contours;}
  return decoded.size;
};
const runsOf = layer => new Set(doc.pcbDrawing.pours.filter(r => r.layer === layer).flatMap(r => C.copperRuns(C.copperOf(r))));
doc.items = doc.items.filter(i => !lazy.isKeepout(i));
const keep = {id: "one", kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(2, 2, 2.4, 2.4)};
doc.items.push(keep);
P.apply(doc, defs, {project: p, reuse: false});
const top = runsOf("Top");
assert.ok(top.size > 4 && runsOf("Bottom").size, "the copper is held as runs: " + top.size);
reading(() => found(lazy));
assert.ok([...decoded].every(run => top.has(run)), "no copper of a layer without a keep-out is read");
const near = reading(() => found(lazy));
assert.ok(near < top.size / 2, "a second check reads the runs near the keep-out: " + near + " of " + top.size);
shift(pick(doc.items.filter(i => i.kind === "via")), .3);
P.apply(doc, defs, {project: p});
const changed = [...runsOf("Top")].filter(run => !top.has(run)).length, again = reading(() => found(lazy));
assert.ok(again <= changed + near, "after a refill, those and the runs it changed: " + again + " (" + changed + " changed)");
keep.keepoutRestrictions = 1;
assert.equal(reading(() => found(lazy)), 0, "a keep-out that lets copper through reads none");
console.log("ok - " + a.length + " keep-out findings over " + regions + " poured regions equal those of the features made whole, and " + total + " over 48 edits; one keep-out reads " + near + " of " + top.size + " runs");
