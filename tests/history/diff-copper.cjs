"use strict";
// Poured copper in the design diff (app/packages/history-diff-merge/diff.js pourChanges).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh diff-copper).
const {ok, eq, neq, deq, clone, json, clock: now, loadDiff, cadDesign, denseBoard} = require("../support/history-test.cjs");
loadDiff("spatial", "pcb-appearance", "pcb-pours", "board-shape", "rules", "polygon-pour");
try { require("../../app/engine-core.js"); } catch { /* JS core */ }
const D = WaffleDiff, PP = WafflePolygonPour, P = WafflePCBPours, board = p => p.documents[1], sum = (r, k) => r.stats.suppressed[k];
let seed = 7; const jitter = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed / 4294967296 * 2 - 1) * 3e-5; };
function reencode(doc) {
  doc.pcbDrawing.pours = doc.pcbDrawing.pours.map(r => {
    const [island, ...holes] = P.contours(r).map((xy, k) => {
      const n = xy.length >> 1, pts = [];
      for (let i = 0; i < n; i++) {
        const j = (i + 1 + k) % n, q = (j + 1) % n; pts.push([xy[2 * j] + jitter(), xy[2 * j + 1] + jitter()]);
        if (i % 3 === 0) pts.push([(xy[2 * j] + xy[2 * q]) / 2 + jitter(), (xy[2 * j + 1] + xy[2 * q + 1]) / 2 + jitter()]);
      }
      return k % 2 ? pts.reverse() : pts;
    });
    const {layer, net, bounds: _b, count: _c, data: _d, ...extra} = r;
    return P.region([island, ...holes.reverse()], layer, net, {...extra, links: [...(extra.links || [])].reverse()});
  }).reverse();
  doc.pcbDrawing.pourSignatures = Object.fromEntries(Object.keys(doc.pcbDrawing.pourSignatures || {}).map(k => [k, "3:" + k]));
  doc.pcbDrawing.pourSignatureVersion = 3; doc.sourcePourSignature = "0123456789abcdef";
  for (const p of doc.items) if (p.copperBasis) p.copperBasis = {inputs: "3:" + p.id, contours: "0123456789abcdef"};
}
const a = (() => {
  const p = cadDesign(), b = board(p), defs = new Map(p.library.map(d => [d.id, d]));
  b.items.push(PP.make([[2, 2], [34, 2], [34, 20], [2, 20]], {id: "vddpour", net: "VDD", layer: "Top", pourIndex: 3}),
    PP.make([[24, 14], [34, 14], [34, 20], [24, 20]], {id: "gndtop", net: "GND", layer: "Top", pourIndex: 1, removeDeadCopper: false}),
    PP.make([[28.6, 13], [29.2, 13], [29.2, 21], [28.6, 21]], {id: "slot", layer: "Top", cutout: true}));
  PP.apply(b, defs, {}); return p;
})();
ok(board(a).pcbDrawing.pours.length >= 3 && board(a).pcbDrawing.pours.filter(r => r.polygon === "gndtop").length >= 2);
{
  const b = clone(a); reencode(board(b)); neq(json(board(b).pcbDrawing.pours), json(board(a).pcbDrawing.pours));
  for (const opts of [{}, {ignorePourFill: false}, {ignorePourFill: false, ignoreMetadata: false}]) { const r = D.compare(a, b, opts); deq([r.changes.map(c => c.text), sum(r, "pourFill")], [[], 0]); }
  const c = clone(a), d = board(c);
  d.pcbDrawing.pours = [...d.pcbDrawing.pours.filter(r => r.polygon === "gndtop").reverse(), ...d.pcbDrawing.pours.filter(r => r.polygon !== "gndtop")];
  deq([sum(D.compare(a, c), "pourFill"), D.compare(b, a).changes.length], [0, 0]);
  const contours = P.contours, fromBase64 = Uint8Array.fromBase64; P.contours = undefined; Uint8Array.fromBase64 = undefined;
  try {
    eq(sum(D.compare(clone(a), clone(b)), "pourFill"), 0); const e = clone(b); board(e).pcbDrawing.pours.pop(); eq(sum(D.compare(clone(a), e), "pourFill"), 1);
  } finally { P.contours = contours; if (fromBase64) Uint8Array.fromBase64 = fromBase64; else delete Uint8Array.fromBase64; }
}
const editPour = (d, poly, fn) => {
  const k = d.pcbDrawing.pours.findIndex(r => r.polygon === poly), r = d.pcbDrawing.pours[k];
  const rings = P.contours(r).map(xy => Array.from({length: xy.length >> 1}, (_, i) => [xy[2 * i], xy[2 * i + 1]]));
  fn(rings); const {layer, net, bounds: _b, count: _c, data: _d, ...extra} = r; d.pcbDrawing.pours[k] = P.region(rings, layer, net, extra);
};
for (const [name, edit] of Object.entries({
  "island removed": d => d.pcbDrawing.pours.splice(d.pcbDrawing.pours.findIndex(r => r.polygon === "gndtop"), 1),
  "edge moved 0.1 mm": d => editPour(d, "vddpour", rings => { const x0 = Math.min(...rings[0].map(p => p[0])); for (const p of rings[0]) if (Math.abs(p[0] - x0) < 1e-6) p[0] += .1; }),
  "other net": d => { d.pcbDrawing.pours.find(x => x.polygon === "vddpour").net = "VIN"; },
  "other layer": d => { d.pcbDrawing.pours.find(x => x.polygon === "gndpour").layer = "Top"; }
})) {
  const b = clone(a); reencode(board(b)); edit(board(b));
  const quiet = D.compare(a, b), loud = D.compare(a, b, {ignorePourFill: false}), rows = loud.changes.filter(c => /^pour\.copper/.test(c.kind));
  ok(quiet.changes.length === 0 && sum(quiet, "pourFill") >= 1 && rows.length >= 1 && rows.length === loud.changes.length && sum(loud, "pourFill") === 0, name);
  for (const c of rows) ok(c.geometry?.box?.every(Number.isFinite) && c.target.doc === board(b).id && c.category === "pcb");
  if (name === "edge moved 0.1 mm") ok(rows[0].geometry.box[2] < 6 && rows[0].kind === "pour.copper");
  if (name === "other net") deq([rows.map(c => c.kind).sort(), rows.map(c => c.status).sort()], [["pour.copper.added", "pour.copper.removed"], ["added", "removed"]]);
}
const shift = dx => { const b = clone(a); editPour(board(b), "vddpour", rings => { for (const r of rings) for (const p of r) p[0] += dx; }); return b; };
deq([sum(D.compare(a, shift(.0004)), "pourFill"), sum(D.compare(a, shift(.005)), "pourFill"), sum(D.compare(a, shift(.005), {copperTolerance: .01}), "pourFill")], [0, 1, 0]);
const b = clone(a); board(b).pcbDrawing.annotations = {"components/data#0": [{field: "ref", at: [1, 2], angle: 0, size: 1, layer: "Top silk", mirrored: false}]};
eq(sum(D.compare(a, b), "pourFill"), 1); ok(D.compare(a, b, {ignorePourFill: false, ignoreMetadata: false}).changes.some(c => c.kind === "document.setting" && c.target.field === "pcbDrawing"));
const {d, defs} = denseBoard(160, {id: null}), W = 160 * 2.3, H2 = 160 * 1.72, nets = ["GND", "VCC", "V3", "V5", "AGND"];
for (let k = 0; k < 10; k++) {
  const s = k % 5, x0 = s * W / 5 + .5, x1 = (s + 1) * W / 5 - .5;
  d.items.push(PP.make([[x0, .5], [x1, .5], [x1, H2 - .5], [x0, H2 - .5]], {id: "dp" + k, net: nets[s], layer: k < 5 ? "Top" : "Bottom", pourIndex: k, removeDeadCopper: false}));
}
const t0 = now(); PP.apply(d, defs, {}); const tPour = now() - t0;
const p = {format: "atrium", version: 1, name: "Dense", library: WaffleParts.catalogue, documents: [d]}, q = clone(p); reencode(q.documents[0]);
let t = now(), r = D.compare(p, q, {ignorePourFill: false}); const tAll = now() - t; deq([r.changes.length, sum(r, "pourFill")], [0, 0]);
const plain = clone(p); delete plain.documents[0].pcbDrawing; delete plain.documents[0].sourcePourSignature; t = now(); D.compare(plain, clone(plain)); const tBase = now() - t;
console.log("dense board: pour " + Math.round(tPour) + " ms; diff " + Math.round(tAll) + " ms (copper ≈ " + Math.round(tAll - tBase) + " ms)");
console.log("diff-copper ok");
