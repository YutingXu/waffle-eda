"use strict";
// The tile engine keeps a row's shape object only while the component cache can use it
// (polygon-pour.js PourTiles shapeOf, releaseUnused): the cache holds the components of the last run
// alone, so after edits spread over a board the kept objects are those of the rows the last run's
// tiles read (the global rows and the rows in its tiles), not every row an earlier edit touched.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "polygon-pour"]) require(appFile(name + ".js"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const PP = WafflePolygonPour, A = Waffle;
const rect = (x0, y0, x1, y1) => [[x0,y0],[x1,y0],[x1,y1],[x0,y1]];

const doc = A.sheet("pcb", "Kept shapes");
doc.outline = rect(0, 0, 40, 30);
doc.rules = {format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.2,trackWidth:.15,viaDrill:.3},nets:{}};
doc.items = [];
for (let r = 0; r < 6; r++) for (let c = 0; c < 8; c++)
  doc.items.push({id:`v${r}_${c}`, kind:"via", x:3 + c * 4.8, y:3 + r * 4.8, net:(r + c) % 3 ? "SIG" : "GND", diameter:.6, drill:.3, layer:"Multi"});
doc.items.push({...PP.make(rect(1, 1, 39, 29), {net:"GND", layer:"Top"}), id:"pour"});
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));

const st = PP.tiles.build(doc, defs, {}), E = PP.tiles.engine();
E.init(st.specs, st.ord); E.run(); E.takeChanged();
const overlaps = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const vias = doc.items.filter(i => i.kind === "via");
let edits = 0, last = null;
// Twenty edits spread over the board: each moves a via in another part of it.
for (let k = 0; k < 20; k++) {
  const v = vias[(k * 7) % vias.length]; v.x += .2;
  const d = PP.tiles.diff(doc, defs, st, {});
  assert.ok(d, "edit " + k + " is diffed into the sessions");
  E.update(d.diffs, st.ord);
  const stats = E.run(), changed = E.takeChanged();
  assert.ok(stats.tiles > 0, "edit " + k + " solves tiles");
  edits++;
  for (const id of E.ids()) {
    const s = E.session(id), boxes = (changed[id] || []).map(t => E.tileBox(s, t));
    let kept = 0, live = s.n - s.dead;
    for (let i = 0; i < s.n; i++) {
      const e = s.obj[i];
      if (!e) continue;
      kept++;
      assert.ok(s.global.has(i) || boxes.some(b => overlaps(e.box, b)),
        `edit ${k}: row ${i} keeps its shape object although no tile of the last run read it`);
    }
    last = {kept, live, tiles:boxes.length};
  }
}
assert.ok(last.kept < last.live / 2, `after spread edits few rows keep objects (${last.kept} of ${last.live})`);
E.clear();
console.log(`tile-kept-shapes: ${edits} spread edits; after the last, ${last.kept} of ${last.live} rows keep objects (${last.tiles} tiles solved)`);
