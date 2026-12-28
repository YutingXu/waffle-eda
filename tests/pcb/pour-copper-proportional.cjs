"use strict";
// Poured copper that costs what an edit touched (docs/design/pour-copper-proportional.md): what is
// kept between versions of an island must be exactly what a cold start computes. Seeded random edit
// sequences on a netted board with ten pours (the edits of tests/checks/drc-copper-incremental.cjs:
// moves inside pours and beside their outlines, adds, deletes, a paste, net and width changes, pour
// outline and clearance edits, a collaboration peer's edit, Undo and Redo) go through the undo store
// as the editor makes them, and every stale pour is refilled as a live refill does. After each step:
//   (a) the stored regions equal a from-scratch pour of the same board (no earlier copper, nothing
//       reused): the same regions in the same order, every field, the data byte for byte;
//   (b) a region kept from before the step (WafflePCBPours.regionLike) is content-identical to the
//       freshly encoded island it stands for (part of (a), counted separately);
//   (c) every cache answers what a cold one does: contours, ring boxes, run tables (computed, and as
//       a region held as runs rebuilt as the live worker sends it), display LOD at two scales, and
//       copperChange against the original ring-by-ring implementation (kept below as the oracle);
//   (d) --digest file writes a digest of the stored copper and signatures after every step, so the same
//       sequence run with the base branch's app gives a file to compare byte for byte.
// SEEDS=n adds seeds; --quick runs fewer steps.
// Run: node tests/pcb/pour-copper-proportional.cjs [--quick] [--digest out.json]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pour-paint", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "rules", "viastack", "polygon-pour", "connectivity", "undo-store"]) require(P.appFile(m + ".js"));
require("../pcb/dense-board.js");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, PP = WafflePolygonPour, C = WafflePCBPours, D = WafflePourPaint;
const quick = process.argv.includes("--quick"), digestAt = process.argv.indexOf("--digest"), digestFile = digestAt > 0 ? process.argv[digestAt + 1] : null;
const engine = typeof C.table === "function";   // the base branch has no runs: (c) is skipped there
let passed = 0;
// Structured clone as a worker message does it: typed arrays survive (the JavaScriptCore test shim's
// structuredClone goes through JSON, which would not keep them).
const cloned = (() => {
  try { if (structuredClone(new Uint8Array(1)) instanceof Uint8Array) return structuredClone; } catch { /* below */ }
  const deep = v => ArrayBuffer.isView(v) ? v.slice() : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
  return deep;
})();
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
let uid = 0;
const fresh = p => p + "-x" + (++uid);

function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, touched); },
    derive(fn, touched) { fn(project); J.touch(project, touched); },
    peer(fn, touched) { J.peerPatch(project, () => { fn(project); J.touch(project, touched); }); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); return true; },
    get position() { return history.length; }
  };
}
function board(n) {
  const {d, defs} = makeWaffleBenchmarkBoard(n);
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else if (i.kind !== "track") i.net = "N" + (k % 64); else if (k % 3 === 0) i.net = "N" + (k % 64); k++; }
  const w = d.outline[1][0], h = d.outline[2][1], rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
  const polys = [["Top", "GND", rect(1, 1, w / 2, h - 1)], ["Top", "VCC", rect(w / 2, 1, w - 1, h - 1)], ["Bottom", "GND", rect(1, 1, w - 1, h / 2)], ["Bottom", "VCC", rect(1, h / 2, w - 1, h - 1)]];
  for (let j = 0; j < 6; j++) polys.push([j % 2 ? "Top" : "Bottom", "N" + j, rect(3 + j * w / 6, 3, w / 6 * (j + 1) - 2, h / 4)]);
  polys.forEach(([layer, net, o], j) => d.items.push({...PP.make(o, {layer, net, pourIndex: j, removeDeadCopper: j % 3 === 0}), id: "poly" + j}));
  const p = A.project("Copper"); p.documents = [d]; p.library = [...defs.values()];
  return p;
}
const defsCache = new WeakMap();
const defsOf = p => { let d = defsCache.get(p.library); if (!d) defsCache.set(p.library, d = new Map(p.library.map(x => [x.id, x]))); return d; };
function refill(ed, doc) {
  const defs = defsOf(ed.project), stale = PP.inspectCopper(doc, defs, {project: ed.project}).stale.slice();
  if (!stale.length) return 0;
  ed.derive(() => PP.apply(doc, defs, {project: ed.project, only: stale, derived: true}));
  return stale.length;
}
function ops(docOf) {
  const kinds = (ed, k) => docOf(ed).items.filter(i => i.kind === k);
  const near = (ed, r, kind, inPour) => {
    const doc = docOf(ed), w = doc.outline[1][0], h = doc.outline[2][1], list = doc.items.filter(i => i.kind === kind);
    const at = i => i.points ? i.points[0] : [i.x, i.y];
    const edge = q => [q[0] - 1, w / 2 - q[0], w - 1 - q[0], q[1] - 1, h / 2 - q[1], h - 1 - q[1]].some(d => Math.abs(d) < 1);
    const sel = list.filter(i => inPour ? !edge(at(i)) : edge(at(i)));
    return pick(r, sel.length ? sel : list);
  };
  const touched = (ed, items) => ({doc: docOf(ed), items});
  return [
    ["move part (inside a pour)", (ed, r) => { const p = near(ed, r, "part", true); if (!p) return false; ed.edit(() => { p.x += (r() - .5) * 2; p.y += (r() - .5) * 2; }, touched(ed, [p])); return true; }],
    ["move part (near an outline)", (ed, r) => { const p = near(ed, r, "part", false); if (!p) return false; ed.edit(() => { p.x += (r() - .5) * 2; p.y += (r() - .5) * 2; }, touched(ed, [p])); return true; }],
    ["bend track", (ed, r) => { const t = near(ed, r, "track", r() < .7); if (!t) return false; ed.edit(() => { const k = 1 + Math.floor(r() * (t.points.length - 1)); t.points[k] = [t.points[k][0] + (r() - .5) * 2, t.points[k][1] + (r() - .5) * 2]; }, touched(ed, [t])); return true; }],
    ["track width", (ed, r) => { const t = pick(r, kinds(ed, "track")); if (!t) return false; ed.edit(() => { t.width = pick(r, [.1, .15, .22, .3, .6]); }, touched(ed, [t])); return true; }],
    ["net change", (ed, r) => { const t = pick(r, docOf(ed).items.filter(i => i.kind === "track" || i.kind === "via" || i.kind === "pad")); if (!t) return false; ed.edit(() => { t.net = pick(r, ["GND", "VCC", "N1", "N7", "N40", ""]); }, touched(ed, [t])); return true; }],
    ["add track", (ed, r) => { const o = near(ed, r, "via", r() < .7); if (!o) return false; const t = {id: fresh("t"), kind: "track", net: o.net, layer: pick(r, ["Top", "Bottom"]), width: pick(r, [.15, .22]), points: [[o.x, o.y], [o.x + 1 + r() * 2, o.y + (r() - .5) * 2]]};
      ed.edit(() => { docOf(ed).items.push(t); }, touched(ed, [t])); return true; }],
    ["delete", (ed, r) => { const doc = docOf(ed), o = pick(r, doc.items.filter(i => ["track", "via", "part", "pad"].includes(i.kind))); if (!o) return false; ed.edit(() => { doc.items.splice(doc.items.indexOf(o), 1); }); return true; }],
    ["paste 4", (ed, r) => { const doc = docOf(ed), start = Math.floor(r() * doc.items.length), src = doc.items.slice(start, start + 6).filter(i => ["track", "via", "part"].includes(i.kind)).slice(0, 4); if (!src.length) return false;
      ed.edit(() => { for (const s of src) { const c = JSON.parse(JSON.stringify(s)); c.id = fresh(s.kind); if (c.points) c.points = c.points.map(q => [q[0] + .7, q[1] + 1.3]); else { c.x += .7; c.y += 1.3; } if (c.ref) c.ref += "_" + uid; doc.items.push(c); } }); return true; }],
    ["pour outline", (ed, r) => { const p = pick(r, kinds(ed, "polygon")); if (!p) return false; ed.edit(() => { const k = Math.floor(r() * p.points.length); p.points = p.points.map((q, j) => j === k ? [q[0] + (r() - .5) * 3, q[1] + (r() - .5) * 3] : q); }, touched(ed, [p])); return true; }],
    ["pour clearance", (ed, r) => { const p = pick(r, kinds(ed, "polygon")); if (!p) return false; ed.edit(() => { if (p.clearance) delete p.clearance; else p.clearance = .12; }, touched(ed, [p])); return true; }],
    // A net renamed on the board as a channel sync does it (multichannel.js applySync): its objects and
    // its poured regions keep their objects and change their net in place.
    ["rename net", (ed, r) => { const doc = docOf(ed), from = pick(r, ["GND", "VCC", "N0", "N1", "N2", "N3"]), to = from + "_" + (++uid);
      if (!(doc.pcbDrawing?.pours || []).some(x => x.net === from)) return false;
      ed.edit(() => { for (const i of doc.items) if (i.kind !== "part" && i.net === from) i.net = to; for (const x of doc.pcbDrawing.pours) if (x.net === from) x.net = to; }); return true; }],
    ["peer edit (touched)", (ed, r) => { const t = near(ed, r, "track", true); if (!t) return false; ed.peer(() => { t.points[0] = [t.points[0][0] + .4, t.points[0][1]]; }, touched(ed, [t])); return true; }],
    ["undo", ed => ed.go(-1)], ["redo", ed => ed.go(1)], ["undo", ed => ed.go(-1)]
  ];
}

// ---- the oracles
const unit = .00000254;
function coldRings(r) {
  const b = Buffer.from(r.data, "base64"), v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [];
  let at = 0;
  for (let k = 0; k < r.count; k++) {
    const n = v.getUint32(at, true); at += 4;
    const xy = new Float64Array(2 * n);
    for (let i = 0; i < n; i++) { xy[2 * i] = v.getFloat64(at, true) * unit; xy[2 * i + 1] = -v.getFloat64(at + 8, true) * unit; at += 16; }
    out.push(xy);
  }
  assert.equal(at, b.length);
  return out;
}
// copperChange as first written (pcb-pours.js before runs, plus true arcs): rings from the stored words, compared word by word.
function changeOracle(before, after) {
  const key = r => (r.polygon ?? "") + "\u0000" + r.layer + "\u0000" + (r.net || ""), groups = new Map();
  const kept = new Set(before || []), group = k => { let g = groups.get(k); if (!g) groups.set(k, g = {old: [], now: []}); return g; };
  const sameArcs = (a, b) => a === b || !(a?.length) && !(b?.length) || !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const fresh = [];
  for (const r of after || []) if (kept.has(r)) kept.delete(r); else fresh.push(r);
  for (const r of kept) group(key(r)).old.push(r);
  for (const r of fresh) { const g = group(key(r)), i = g.old.findIndex(o => o.count === r.count && o.data === r.data && sameArcs(o.arcs, r.arcs)); if (i >= 0) g.old.splice(i, 1); else g.now.push(r); }
  const words = r => {
    const b = Buffer.from(r.data, "base64"), w = new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const decoded = coldRings({data: r.data, count: r.count}), byRing = new Map(), out = [];
    if (r.arcs?.length) for (let j = 0; j + 4 < r.arcs.length; j += 5) {
      const ri = r.arcs[j]; let l = byRing.get(ri); if (!l) byRing.set(ri, l = []);
      l.push(r.arcs[j + 1], r.arcs[j + 2], r.arcs[j + 3], r.arcs[j + 4]);
    }
    let at = 0;
    for (let k = 0; k < r.count; k++) { const n = w[at]; out.push({w: w.subarray(at + 1, at + 1 + 4 * n), role: k ? 1 : 0, ring: decoded[k], arcs: byRing.get(k) || null}); at += 1 + 4 * n; }
    return out;
  };
  const changes = [];
  const tally = (m, id, v) => { const y = m.get(id); if (y && y.side !== v.side && y.n) { y.n--; if (!y.n) m.delete(id); } else if (y && y.side === v.side) y.n++; else m.set(id, v); };
  for (const g of groups.values()) {
    if (!g.old.length && !g.now.length) continue;
    const rings = [];
    for (const [list, side] of [[g.old, 0], [g.now, 1]]) for (const r of list) for (const e of words(r)) {
      const twin = rings.findIndex(x => x.side !== side && x.role === e.role && x.w.length === e.w.length && x.w.every((v, i) => v === e.w[i]) && sameArcs(x.arcs, e.arcs));
      if (twin >= 0) rings.splice(twin, 1); else rings.push({...e, side});
    }
    const edges = new Map(), arcEdges = new Map();
    for (const x of rings) {
      const n = x.ring.length >> 1;
      for (let i = 0; i < n; i++) { const j = (i + 1) % n, e = [x.ring[2 * i], x.ring[2 * i + 1], x.ring[2 * j], x.ring[2 * j + 1]]; tally(edges, x.role + ":" + e.join(","), {e, side: x.side, n: 1}); }
      if (x.arcs) for (let j = 0; j + 3 < x.arcs.length; j += 4) { const i0 = x.arcs[j] % n, i1 = x.arcs[j + 1] % n, cx = x.arcs[j + 2], cy = x.arcs[j + 3], ax = x.ring[2 * i0], ay = x.ring[2 * i0 + 1]; tally(arcEdges, x.role + ":" + ax + "," + ay + "," + x.ring[2 * i1] + "," + x.ring[2 * i1 + 1] + "," + cx + "," + cy, {ax, ay, cx, cy, side: x.side, n: 1}); }
    }
    if (!edges.size && !arcEdges.size) continue;
    const s = g.now[0] || g.old[0], out = {polygon: s.polygon ?? null, layer: s.layer, net: s.net || "", boxes: []};
    for (const {ax, ay, cx, cy} of arcEdges.values()) { const rad = Math.hypot(ax - cx, ay - cy); out.boxes.push([cx - rad, cy - rad, cx + rad, cy + rad]); }
    changes.push(out);
    if (!edges.size) continue;
    if (edges.size > 20000) { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const {e} of edges.values()) { b[0] = Math.min(b[0], e[0], e[2]); b[1] = Math.min(b[1], e[1], e[3]); b[2] = Math.max(b[2], e[0], e[2]); b[3] = Math.max(b[3], e[1], e[3]); } out.boxes.push(b); continue; }
    const parent = new Map(), find = v => { let r = v; while (parent.get(r) !== r) r = parent.get(r); return r; };
    const vertex = (x, y) => { const id = x + "," + y; if (!parent.has(id)) parent.set(id, id); return id; };
    const list = [...edges.values()].map(({e}) => { const a = vertex(e[0], e[1]), b = vertex(e[2], e[3]), ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); return {e, a}; });
    const boxes = new Map();
    for (const {e, a} of list) { const r = find(a), b = boxes.get(r) || [Infinity, Infinity, -Infinity, -Infinity]; b[0] = Math.min(b[0], e[0], e[2]); b[1] = Math.min(b[1], e[1], e[3]); b[2] = Math.max(b[2], e[0], e[2]); b[3] = Math.max(b[3], e[1], e[3]); boxes.set(r, b); }
    out.boxes.push(...boxes.values());
  }
  return {changes, same: !changes.length};
}
const canonBoxes = c => c && JSON.stringify(c.changes.map(x => ({polygon: x.polygon, layer: x.layer, net: x.net, boxes: x.boxes.map(b => b.join(",")).sort()})).sort((a, b) => (a.polygon + a.layer + a.net).localeCompare(b.polygon + b.layer + b.net)));
const sameRings = (a, b) => a.length === b.length && a.every((x, i) => x.length === b[i].length && x.every((v, j) => v === b[i][j]));
const regionJSON = r => JSON.stringify(Object.keys(r).sort().map(k => [k, r[k]]));

const stats = {steps: 0, regions: 0, kept: 0, keptChecked: 0, lod: 0, changes: 0, tables: 0, transfers: 0, sentRuns: 0, allRuns: 0, undoGrowth: [], digests: []};
function checkStep(label, ed, before, step, kind) {
  const doc = ed.project.documents[0], defs = defsOf(ed.project), pours = doc.pcbDrawing?.pours || [];
  stats.steps++;
  if (digestFile) stats.digests.push([label, step, kind, crypto.createHash("sha256").update(JSON.stringify({pours, sigs: doc.pcbDrawing?.pourSignatures ?? null, v: doc.pcbDrawing?.pourSignatureVersion ?? null, stamp: doc.sourcePourSignature ?? null})).digest("hex")]);
  // (a) and (b): a from-scratch pour of the same board.
  const current = PP.inspectCopper(doc, defs, {project: ed.project});
  if (current.state === "current") {
    const view = {...doc, pcbDrawing: {...doc.pcbDrawing, pours: []}};
    const cold = PP.repourAll(view, defs, {project: ed.project}).regions;
    assert.equal(cold.length, pours.length, label + " step " + step + " (" + kind + "): region count");
    const was = new Set(before);
    pours.forEach((r, i) => {
      assert.equal(regionJSON(r), regionJSON(cold[i]), label + " step " + step + " (" + kind + "): region " + i + " differs from a from-scratch pour");
      if (was.has(r)) stats.keptChecked++;
    });
    stats.regions += pours.length; stats.kept += pours.filter(r => was.has(r)).length;
  }
  if (!engine) return;
  // (c) caches against cold answers. The pour signatures (items the undo journal vouches for skip
  // their field check) equal those of a copy of the board nothing has been computed for.
  const copy = JSON.parse(JSON.stringify(doc)), coldProject = {...ed.project, documents: [copy]};
  assert.deepEqual(PP.polygonSignatures(doc, defs, {project: ed.project}), PP.polygonSignatures(copy, defs, {project: coldProject}), label + " step " + step + " (" + kind + "): signatures differ from a cold pass");
  stats.signatures = (stats.signatures || 0) + 1;
  for (const r of pours) {
    const cold = coldRings(r);
    assert.ok(sameRings(C.contours(r), cold), "contours");
    const boxes = C.ringBoxes(r);
    cold.forEach((xy, k) => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let i = 0; i < xy.length; i += 2) { x0 = Math.min(x0, xy[i]); x1 = Math.max(x1, xy[i]); y0 = Math.min(y0, xy[i + 1]); y1 = Math.max(y1, xy[i + 1]); }
      assert.deepEqual([boxes[4 * k], boxes[4 * k + 1], boxes[4 * k + 2], boxes[4 * k + 3]], [x0, y0, x1, y1], "ring box"); });
    const clone = {...r}, t = C.table(r), t2 = C.table(clone);
    assert.deepEqual([...t.h1], [...t2.h1]); assert.deepEqual([...t.h2], [...t2.h2]); assert.deepEqual([...t.at], [...t2.at]);
    assert.deepEqual(t.runs.map(x => x.key), t2.runs.map(x => x.key), "run keys");
    // As the live worker sends a region held as runs: its fields, its run keys, and (cloned) only the
    // runs the regions held before the step do not have.
    const copper = C.copperOf(r);
    if (copper) {
      const lookup = C.runLookup(before), keys = copper.runs.map(x => x.id);
      const sent = new Map(copper.runs.filter(x => !lookup(x.id)).map(x => [x.id, cloned(C.runRecord(x))]));
      const back = C.fromRuns(cloned(C.fieldsOf(r)), keys, sent, C.runLookup(before));
      assert.ok(back && regionJSON(back) === regionJSON(r) && C.sameData(back, r), "a region rebuilt from runs");
      assert.ok(sameRings(C.contours(back), cold), "contours of a region rebuilt from runs");
      assert.equal(C.dataLength(r), r.data.length, "data length without the text");
      stats.transfers++; stats.sentRuns += sent.size; stats.allRuns += keys.length;
      // The same from regions held as text (a worker mirror just after open): their runs are named alike.
      const texts = before.map(x => ({...x})), textLookup = C.runLookup(texts);
      const viaText = C.fromRuns(cloned(C.fieldsOf(r)), keys, new Map(copper.runs.filter(x => !textLookup(x.id)).map(x => [x.id, cloned(C.runRecord(x))])), C.runLookup(texts));
      assert.ok(viaText && regionJSON(viaText) === regionJSON(r), "a region rebuilt from runs of regions held as text");
      assert.deepEqual([...C.runIds(texts)].sort(), [...C.runIds(before)].sort(), "runs of text and of copper are named alike");
    }
    for (const k of [3, 12]) {
      const lod = D.lodRingsAt(r, k);
      if (!lod) continue;
      const tol = .002 * 2 ** lod.level;
      assert.ok(sameRings(lod.rings, cold.map(xy => D.simplify(xy, tol))), "LOD level " + lod.level);
      stats.lod++;
    }
    stats.tables++;
  }
  const c = C.copperChange(before, pours), o = changeOracle(before, pours);
  assert.equal(canonBoxes(c), canonBoxes(o), label + " step " + step + " (" + kind + "): copperChange differs from the ring-by-ring oracle");
  assert.equal(C.copperChange(before, pours), c, "copperChange is kept for the same lists");
  const copies = before.map(r => ({...r})), now = pours.map(r => ({...r}));
  assert.equal(canonBoxes(C.copperChange(copies, now)), canonBoxes(o), "copperChange of cold copies");
  if (!c.same) stats.changes++;
}
async function run(label, project, {seed, steps}) {
  const ed = editor(project), docOf = e => e.project.documents[0], list = ops(docOf), r = rng(seed);
  refill(ed, docOf(ed));
  // The display LOD of a region that shares no run with one shown is built in idle time: let it be,
  // so the later versions of each island build theirs from it at once (and are compared below).
  if (engine) {
    for (const reg of docOf(ed).pcbDrawing.pours) for (const k of [3, 12]) D.lodRingsAt(reg, k);
    for (let n = 0; n < 2000 && D.lod.stats().queued; n++) await new Promise(f => setTimeout(f, 1));
  }
  checkStep(label + " seed " + seed, ed, [], 0, "open");
  // (g) Undo and Redo give back each state as it was after its refill: the same regions, every field
  // (true arcs included), and the same current or stale verdict, before anything is refilled again.
  // states: history position -> that state's regions and stale pours; a peer's edit (not undone by
  // Undo) ends the comparison of the states recorded before it.
  const states = new Map(), snapshot = () => {
    const doc = docOf(ed);
    const copy = JSON.parse(JSON.stringify(doc)), cold = PP.inspectCopper(copy, defsOf(ed.project), {project: {...ed.project, documents: [copy]}}).stale.slice().sort();
    const stale = PP.inspectCopper(doc, defsOf(ed.project), {project: ed.project}).stale.slice().sort();
    // The verdict equals one of a copy nothing has been computed for.
    assert.deepEqual(stale, cold, label + " seed " + seed + ": the current or stale verdict differs from a cold copy's");
    return {pours: (doc.pcbDrawing?.pours || []).map(regionJSON), stale};
  };
  states.set(ed.position, snapshot());
  for (let s = 1; s <= steps; s++) {
    const before = (docOf(ed).pcbDrawing?.pours || []).slice(), u0 = U.stats().bytes;
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](ed, r) && ++guard < 20);
    if (/^peer/.test(kind[0])) states.clear();
    const restored = what => {
      const was = states.get(ed.position);
      if (!was) return;
      const now = snapshot(), tag = label + " seed " + seed + " step " + s + " (" + what + ")";
      assert.equal(now.pours.length, was.pours.length, tag + ": region count");
      now.pours.forEach((x, i) => {
        if (x === was.pours[i]) return;
        const a = new Map(JSON.parse(x)), b = new Map(JSON.parse(was.pours[i]));
        const keys = [...new Set([...a.keys(), ...b.keys()])].filter(k => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k)));
        assert.fail(tag + ": region " + i + " differs from the state's in " + keys.join(", "));
      });
      assert.deepEqual(now.stale, was.stale, tag + ": the restored copper's current or stale verdict");
      stats.restored = (stats.restored || 0) + 1;
    };
    if (/^(undo|redo)$/.test(kind[0])) restored(kind[0]);
    refill(ed, docOf(ed)); J.sync(ed.project);
    states.set(ed.position, snapshot());
    // Undo and Redo of this very edit, half the time, so every kind of edit is taken back and redone.
    if (!/^(undo|redo|peer)/.test(kind[0]) && r() < .5 && ed.go(-1)) {
      // A refill after Undo or Redo is part of the state it reached (history records it with that state).
      restored("undo " + kind[0]); refill(ed, docOf(ed)); J.sync(ed.project); states.set(ed.position, snapshot());
      if (ed.go(1)) { restored("redo " + kind[0]); refill(ed, docOf(ed)); J.sync(ed.project); states.set(ed.position, snapshot()); }
    }
    // What the Undo store holds for a refilled island follows its changed runs, not the island.
    if (engine && /move part \(inside|bend track|add track/.test(kind[0])) {
      const island = Math.max(...docOf(ed).pcbDrawing.pours.map(x => C.copperBytes(C.copperOf(x)) || 0));
      stats.undoGrowth.push((U.stats().bytes - u0) / island);
    }
    checkStep(label + " seed " + seed, ed, before, s, kind[0]);
  }
}
const steps = quick ? 8 : 24;
const more = (from, n = +(process.env.SEEDS || 0)) => Array.from({length: n}, (_, i) => from + i);
require("../support/async-suite.cjs")(async () => { await test("kept copper and every cache equal a cold start after random edits and refills", async () => {
  for (const seed of process.env.ONLY_SEED ? [+process.env.ONLY_SEED] : [1, 2, 3, 4, ...more(100)]) await run("board 40", board(40), {seed, steps});
  assert.ok(stats.kept > 0, "some islands were kept by a refill");
  if (engine) assert.ok(stats.changes > 0 && stats.lod > 0, "changed copper and LOD were compared " + JSON.stringify({...stats, digests: 0}));
  if (engine) { const g = stats.undoGrowth.sort((a, b) => a - b), med = g[g.length >> 1]; stats.undoGrowth = {n: g.length, median: +med.toFixed(3), max: +g.at(-1).toFixed(3)}; assert.ok(med < .5, "Undo holds about the changed runs of an island, not the island: " + JSON.stringify(stats.undoGrowth)); }
});
if (digestFile) fs.writeFileSync(digestFile, JSON.stringify(stats.digests, null, 0));   // (d), before the checks a base build cannot run
// (h) The undo journal vouches for a board's items (the pour signatures skip their field check) only
// for a board of the project it records, as committed: not for a board it does not cover (a detached
// copy), and not while an edit is in progress (a drag preview moving objects in place). A via moved in
// each of those ways must give the signatures of a cold copy, so a pour it reaches is stale.
await test("the journal certifies only committed boards it covers", async () => {
  const p = board(40), ed = editor(p), doc = p.documents[0], defs = defsOf(p);
  refill(ed, doc); J.sync(ed.project);
  const cold = d => PP.polygonSignatures(JSON.parse(JSON.stringify(d)), defs, {project: {...ed.project, documents: [JSON.parse(JSON.stringify(d))]}});
  const sigs = d => PP.polygonSignatures(d, defs, {project: ed.project});
  const viaIn = d => d.items.find(i => i.kind === "via" && i.x > 5 && i.x < 20 && i.y > 5 && i.y < 20);
  // The committed path: an edit the journal records.
  sigs(doc);
  const v = viaIn(doc);
  ed.edit(() => { v.x += .8; }, {doc, items: [v]}); J.sync(ed.project);
  assert.deepEqual(sigs(doc), cold(doc), "a committed edit: the signatures equal a cold pass");
  // A detached copy of the board: the journal records nothing of it.
  const det = JSON.parse(JSON.stringify(doc));
  sigs(det);
  viaIn(det).x += .8;
  assert.deepEqual(sigs(det), cold(det), "a detached board: an in-place move is seen");
  // A drag preview on the live board: objects move in place before the edit is committed.
  sigs(doc);
  const host = globalThis.WaffleNavHost, mark = U.mark(ed.project);
  const dragHost = {doc: () => doc, project: () => ed.project, drag: () => ({before: mark})};
  globalThis.WaffleNavHost = dragHost;
  const prevEditor = WaffleKernelHost.provide("editor", dragHost);
  try {
    const w = viaIn(doc); w.x += .8;
    assert.deepEqual(sigs(doc), cold(doc), "a drag preview: the moved via is seen");
    assert.ok(PP.inspectCopper(doc, defs, {project: ed.project}).stale.length > 0, "a drag preview: a pour the via reaches is not reported current");
  } finally { globalThis.WaffleNavHost = host; WaffleKernelHost.provide("editor", prevEditor); }
});
// (i) The Undo budget counts the copper every retained record holds (Undo, Redo, alternate branches),
// each run once, whether or not the live board still holds it: a 6 MB island an Undo took off the
// board, kept by Redo and then by an alternate branch, is over a 4 MB budget, so the branch is dropped
// at the next edit (as when the data was text).
await test("the Undo budget counts copper held by redo and alternate branches", async () => {
  if (!engine) return;
  const pref = globalThis.WafflePref;
  const budgetPref = {get: (k, d) => k === "history.undoBudgetMB" ? 4 : d, set() {}};
  globalThis.WafflePref = budgetPref;
  const prevPrefs = WaffleKernelHost.provide("prefs", budgetPref);
  try {
    const p = A.project("Budget"), d = {id: "budget-board", kind: "pcb", items: [], outline: [[0, 0], [100, 0], [100, 100], [0, 100]], pcbDrawing: {pours: [], annotations: {}}};
    p.documents = [d];
    const ed = editor(p), doc = () => ed.project.documents[0];
    // About 6 MB of rings: 1,500 rings of 250 vertices.
    const rings = Array.from({length: 1500}, (_, k) => Array.from({length: 250}, (_, n) => { const t = 2 * Math.PI * n / 250; return [k % 40 * 2.4 + 1 + Math.cos(t), Math.floor(k / 40) * 2.4 + 1 + Math.sin(t)]; }));
    const big = C.regionLike(null, rings, "Top", "GND", {polygon: "budget", links: []}), size = C.copperBytes(C.copperOf(big));
    assert.ok(size > 5.5e6, "a large island: " + size);
    ed.edit(() => { doc().pcbDrawing.pours.push(big); });
    J.sync(ed.project);
    assert.ok(ed.go(-1), "Undo takes the island off the board");
    J.sync(ed.project);
    assert.equal(doc().pcbDrawing.pours.length, 0);
    assert.ok(U.stats().bytes >= size, "Redo still holds the island's copper: " + U.stats().bytes + " of " + size);
    // A new edit turns the Redo into an alternate branch; the budget drops it.
    ed.edit(() => { doc().items.push({id: "budget-t", kind: "track", layer: "Top", net: "A", width: .2, points: [[1, 1], [2, 2]]}); }, {doc: doc(), items: []});
    J.sync(ed.project);
    assert.equal(U.stats().branches, 0, "the alternate branch holding the island is dropped over the budget: " + JSON.stringify(U.stats()));
  } finally { globalThis.WafflePref = pref; WaffleKernelHost.provide("prefs", prevPrefs); U.reset(); }
});
// The copper of a board, or a drawing, that a step took away counts while the history alone holds it; a replaced
// drawing that kept its regions holds none of its own.
await test("the Undo budget counts the copper of a deleted board", async () => {
  if (!engine) return;
  try {
    const rings = Array.from({length: 200}, (_, k) => [[k, 0], [k + .5, 0], [k + .5, .5], [k, .5]]);
    const board = (id, layer) => ({id, kind: "pcb", items: [], pcbDrawing: {annotations: {}, pours: [C.regionLike(null, rings, layer, "GND", {polygon: id, links: []})]}});
    const p = A.project("Boards"); p.documents = [board("kept", "Top"), board("gone", "Bottom")];
    const size = C.copperBytes(C.copperOf(p.documents[1].pcbDrawing.pours[0])), ed = editor(p);
    const counts = (n, what) => { J.sync(ed.project); assert.equal(U.copperBytes(), n, what); assert.equal(U.copperBytes(true), n, what + ", counted again"); };
    ed.edit(() => { const d = ed.project.documents[0]; d.pcbDrawing = {...d.pcbDrawing, note: 1}; }); counts(0, "a drawing replaced that kept its copper");
    ed.edit(() => { ed.project.documents.pop(); }); counts(size, "a board deleted");
    ed.go(-1); counts(0, "the board back"); ed.go(1); counts(size, "deleted again");
  } finally { U.reset(); }
});
// (i2) The copper account the store keeps for its log (an edit adds its own records' runs, an Undo or a
// trim takes the leaving records' out) equals a count from every retained record, over seeded random
// edits, Undo, Redo, alternate branches and budget trims, with islands that share runs between records.
await test("the kept Undo copper account equals a count from every retained record", async () => {
  if (!engine) return;
  const pref = globalThis.WafflePref;
  let budget = 64;
  const budgetPref = {get: (k, d) => k === "history.undoBudgetMB" ? budget : d, set() {}};
  globalThis.WafflePref = budgetPref;
  const prevPrefs = WaffleKernelHost.provide("prefs", budgetPref);
  try {
    for (const seed of [3, 17, 29]) {
      const r = rng(seed), p = A.project("Account"), d = {id: "account-board", kind: "pcb", items: [], outline: [[0, 0], [100, 0], [100, 100], [0, 100]], pcbDrawing: {pours: [], annotations: {}}};
      p.documents = [d];
      const ed = editor(p), doc = () => ed.project.documents[0];
      // A pool of islands, one large enough that a 4 MB budget trims; every record of an island shares its runs.
      const pool = Array.from({length: 6}, (_, j) => {
        const n = j === 5 ? 1500 : 20 + j * 30;
        const rings = Array.from({length: n}, (_, k) => Array.from({length: 250}, (_, m) => { const t = 2 * Math.PI * m / 250; return [k % 40 * 2.4 + 1 + j * .1 + Math.cos(t), Math.floor(k / 40) * 2.4 + 1 + Math.sin(t)]; }));
        return C.regionLike(null, rings, j % 2 ? "Top" : "Bottom", "N" + j, {polygon: "pool" + j, links: []});
      });
      for (let step = 0; step < 120; step++) {
        const x = r();
        if (x < .1) budget = budget === 64 ? 4 : 64;
        if (x < .35) ed.edit(() => { doc().pcbDrawing.pours.push(pick(r, pool)); });
        else if (x < .5 && doc().pcbDrawing.pours.length) ed.edit(() => { doc().pcbDrawing.pours.splice(Math.floor(r() * doc().pcbDrawing.pours.length), 1); });
        else if (x < .6 && doc().pcbDrawing.pours.length) ed.edit(() => { const l = doc().pcbDrawing.pours; l[Math.floor(r() * l.length)] = pick(r, pool); });
        else if (x < .65) ed.edit(() => { doc().items.push({id: fresh("t"), kind: "track", layer: "Top", net: "A", width: .2, points: [[1, 1], [2, 2]]}); }, {doc: doc(), items: []});
        else if (x < .72) {
          // A failed edit: recorded, then rolled back to the mark before it.
          const m = U.mark(ed.project);
          doc().pcbDrawing.pours.push(pick(r, pool)); J.touch(ed.project); J.sync(ed.project);
          if (r() < .5) U.copperBytes();   // the failed edit's records counted before they go
          U.rollback(m);
          // A change made after it and recorded before anything reads the account.
          if (r() < .5) { ed.derive(() => { doc().pcbDrawing.pours.push(pick(r, pool)); }); J.sync(ed.project); }
        }
        else if (x < .86) ed.go(-1 - Math.floor(r() * 3));
        else ed.go(1 + Math.floor(r() * 2));
        J.sync(ed.project);
        // Not read after every step: records an edit added are then still uncounted when an Undo cuts them.
        if (r() < .4 || step === 119) assert.equal(U.copperBytes(), U.copperBytes(true), "seed " + seed + " step " + step + ": the kept account equals a fresh count " + JSON.stringify(U.stats()));
      }
      assert.ok(U.copperBytes(true) > 0, "the sequence leaves copper held");
    }
  } finally { globalThis.WafflePref = pref; WaffleKernelHost.provide("prefs", prevPrefs); U.reset(); }
});
// (j) A region the editor holds as text (opened from a file) is the source of the runs the live worker
// names without sending (runLookup). Rebuilding a version that moved one hole reads each reused run
// from the text alone: the work grows with the region, not with the region times its runs. Two sizes,
// four times apart, must take about four times as long (sixteen would be quadratic).
await test("runs reused from a region held as text cost what the region does, not its runs times its rings", async () => {
  if (!engine) return;
  const build = n => {
    const side = Math.ceil(Math.sqrt(n)), sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
    const holes = Array.from({length: n}, (_, k) => sq(1 + (k % side) * 1.5, 1 + Math.floor(k / side) * 1.5, .5));
    const outer = sq(0, 0, side * 1.5 + 2), moved = holes.map((h, k) => k === n >> 1 ? h.map(([x, y]) => [x + .2, y]) : h);
    const text = C.region([outer, ...holes], "Top", "GND", {polygon: "big", links: []});
    const after = C.regionLike(null, [outer, ...moved], "Top", "GND", {polygon: "big", links: []});
    return {text, after};
  };
  const cost = n => {
    const {text, after} = build(n), ids = C.copperRuns(C.copperOf(after)).map(x => x.id);
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const lookup = C.runLookup([text]), sent = new Map(C.copperRuns(C.copperOf(after)).filter(x => !lookup(x.id)).map(x => [x.id, C.runRecord(x)]));
      const fresh = C.runLookup([{...text}]), t0 = performance.now();
      const back = C.fromRuns(C.fieldsOf(after), ids, sent, fresh);
      best = Math.min(best, performance.now() - t0);
      assert.ok(back && C.sameData(back, after), "rebuilt from the text's runs");
    }
    return best;
  };
  cost(2000);   // warm up
  const small = cost(7500), large = cost(30000);
  console.log("  rebuilt from text runs after one hole moved: 7,500 holes " + small.toFixed(1) + " ms, 30,000 holes " + large.toFixed(1) + " ms");
  assert.ok(large < 8 * Math.max(small, .5), "30,000 holes cost " + large.toFixed(1) + " ms against " + small.toFixed(1) + " ms for 7,500 (quadratic would be about 16 times)");
});
// (f) One copper per content: a region made again from the same rings, or rebuilt from its runs as the
// live worker sends it, holds the copper object the first one holds, so what is cached by copper (the
// copper digest, tables, paths) is found again; other rings give another copper.
await test("regions with the same runs share one copper", async () => {
  if (!engine) return;
  const sq = (x, y) => [[x, y], [x + 4, y], [x + 4, y + 3], [x, y + 3]];
  const a = C.regionLike(null, [sq(0, 0), sq(1, 1)], "Top", "GND", {polygon: "cu", links: []});
  const b = C.regionLike(null, [sq(0, 0), sq(1, 1)], "Top", "GND", {polygon: "cu", links: []});
  const c = C.regionLike(null, [sq(0, 0), sq(1, 1.5)], "Top", "GND", {polygon: "cu", links: []});
  assert.notEqual(a, b, "two region objects");
  assert.equal(C.copperOf(a), C.copperOf(b), "the same rings: the same copper");
  assert.notEqual(C.copperOf(a), C.copperOf(c), "other rings: another copper");
  const sent = C.fromRuns(C.fieldsOf(a), C.copperRuns(C.copperOf(a)).map(r => r.id), null, C.runLookup([a]));
  assert.equal(C.copperOf(sent), C.copperOf(a), "rebuilt from its runs: the same copper");
  assert.equal(C.dataKey(sent), C.dataKey(a));
});
// (e) A frame drawn at a display LOD level shows each ring simplified over its whole length, so one
// changed vertex can move the simplified outline far from the changed edges (a dependent pour's long
// border ring after a refill). viewDamage(a, b, k) at such a scale must cover every moved segment; the
// boxes of the changed edges alone do not (what browser-pour-damage's pour outline edit showed).
await test("damage at a display LOD level covers where a changed ring's simplified outline moved", async () => {
  if (!engine) return;
  const N = 4000, ring = s => Array.from({length: N}, (_, n) => { const t = 2 * Math.PI * n / N, r = 30 + .004 * Math.sin(37 * t) + (n === s ? .5 : 0); return [r * Math.cos(t), r * Math.sin(t)]; });
  const a = C.regionLike(null, [ring(-1)], "Top", "GND", {polygon: "lod", links: []}), b = C.regionLike(null, [ring(1000)], "Top", "GND", {polygon: "lod", links: []});
  const k = 2, key = D.lod.keyAt(k);
  assert.notEqual(key, "stored", "this scale draws at a LOD level");
  const tol = .002 * 2 ** +key.split(":")[0], simple = r => D.simplify(C.contours(r)[0], tol);
  const segs = r => { const s = new Set(); for (let i = 0; i < r.length; i += 2) { const j = (i + 2) % r.length; s.add([r[i], r[i + 1], r[j], r[j + 1]].join(",")); } return s; };
  const sa = segs(simple(a)), sb = segs(simple(b));
  const moved = [...[...sa].filter(x => !sb.has(x)), ...[...sb].filter(x => !sa.has(x))].map(x => x.split(",").map(Number));
  const inside = (boxes, e) => boxes.some(q => Math.min(e[0], e[2]) >= q[0] - 1e-9 && Math.max(e[0], e[2]) <= q[2] + 1e-9 && Math.min(e[1], e[3]) >= q[1] - 1e-9 && Math.max(e[1], e[3]) <= q[3] + 1e-9);
  const edges = D.viewDamage(D.view([a]), D.view([b]), 1e9), lod = D.viewDamage(D.view([a]), D.view([b]), k);
  assert.ok(moved.length > 0, "the simplified outlines differ");
  assert.ok(moved.some(e => !inside(edges, e)), "the simplified outline moved outside the changed edges' boxes (the case is exercised)");
  assert.ok(moved.every(e => inside(lod, e)), "damage at the LOD level covers every moved segment");
});
// (f) A view token keeps the region objects, not their contents. A region edited in place after the
// token was taken (its data reassigned, or its net: a net rename writes region.net) is no longer the
// copper that frame showed, and the engine cannot say where it changed: viewDamage must answer null
// (repaint everything), never [] (nothing changed). A replaced region is still compared, and a
// token taken after the edit compares clean with itself.
await test("a region edited in place after a view was taken leaves its damage unknown", async () => {
  if (!engine) return;
  const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const region = x => C.region([rect(x, 0, 6, 4), rect(x + 1, 1, 1, 1)], "Top", "GND"), other = C.region([rect(20, 0, 3, 3)], "Bottom", "SIG");
  const a = region(0), list = [a, other], before = D.view(list);
  assert.deepEqual([...D.viewDamage(before, D.view(list), 10)], [], "nothing edited: nowhere differs");
  const replaced = D.viewDamage(before, D.view([region(2), other]), 10);
  assert.ok(replaced?.length > 0 && replaced.layers.has("Top"), "a replaced region is compared: boxes on its layer");
  Object.assign(a, region(2));
  assert.equal(D.viewDamage(before, D.view(list), 10), null, "new data in the same object: unknown, not unchanged");
  const edited = D.view(list);
  assert.deepEqual([...D.viewDamage(edited, D.view(list), 10)], [], "a token taken after the edit is current");
  other.net = "RENAMED";
  assert.equal(D.viewDamage(edited, D.view(list), 10), null, "a net written in place: unknown");
  const renamed = D.view(list);
  assert.equal(C.copperChange([a], [a]).same, true);
  assert.deepEqual([...D.viewDamage(renamed, D.view(list), 10)], []);
});
await test("copperChange and its oracle agree when only true arcs change", async () => {
  if (!engine) return;
  const ring = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const plain = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: []});
  const withArc = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  const got = C.copperChange([plain], [withArc]), exp = changeOracle([plain], [withArc]);
  assert.equal(got.same, false);
  assert.equal(canonBoxes(got), canonBoxes(exp));
  assert.equal(canonBoxes(C.copperChange([{...plain}], [{...withArc}])), canonBoxes(exp));
  assert.equal(C.copperChange([withArc], [C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]})]).same, true);
  // Clearing, nulling, editing, or deleting .arcs in place on a run-held region strips dead run
  // arcs and keeps copperChange, sameData, runIds, and worker run transfers (fieldsOf/fromRuns)
  // consistent; writing/deleting .data or rebinding withCopper preserves held .arcs cleanly.
  const cleared = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  cleared.arcs = [];
  const nulled = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  nulled.arcs = null;
  const deleted = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  delete deleted.arcs;
  const edited = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  edited.arcs = [0, 1, 2, 4, 2];
  const nullArcs = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: null});
  for (const variant of [cleared, nulled, deleted, edited]) {
    assert.equal(canonBoxes(C.copperChange([withArc], [variant])), canonBoxes(changeOracle([withArc], [variant])));
    assert.equal(C.copperChange([withArc], [variant]).same, false);
    assert.equal(C.copperOf(variant).arcs, false, "detached .arcs strips dead arcs from copper runs");
  }
  for (const variant of [cleared, nulled, deleted]) {
    assert.equal(C.copperChange([plain], [variant]).same, true);
    assert.deepEqual([...C.runIds([variant])].sort(), [...C.runIds([{...variant}])].sort(), "detached runIds match plain copy");
  }
  assert.equal(C.sameData(plain, withArc), true, "sameData compares ring bytes, independent of arcs");
  assert.equal(C.sameData(plain, cleared), true);
  assert.equal(C.sameData(plain, deleted), true);
  assert.equal(C.sameData(plain, {...withArc}), true);
  for (const variant of [withArc, cleared, nulled, deleted, edited, nullArcs]) {
    const ids = C.copperRuns(C.copperOf(variant)).map(r => r.id);
    const back = C.fromRuns(cloned(C.fieldsOf(variant)), ids, null, C.runLookup([variant]));
    assert.equal(regionJSON(back), regionJSON(variant), "fieldsOf/fromRuns preserves arcs edits");
    assert.equal(!!C.heldField(back, "arcs"), !!C.heldField(variant, "arcs"), "heldField('arcs') preserved across fromRuns");
  }
  const other = C.regionLike(null, [[[0, 0], [5, 0], [5, 5], [0, 5]]], "Top", "GND", {polygon: "arc", links: []});
  const otherArc = C.regionLike(null, [[[0, 0], [5, 0], [5, 5], [0, 5]]], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 1, 2, 5, 2.5]});
  const swapped = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  swapped.data = other.data;
  assert.equal(C.copperOf(swapped), null);
  assert.deepEqual(swapped.arcs, [0, 0, 1, 2, 0], "writing .data in place preserves held .arcs");
  swapped.arcs.push(99);
  assert.deepEqual(withArc.arcs, [0, 0, 1, 2, 0], "mutating materialized .arcs does not corrupt shared copper arcs");
  const delData = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  delete delData.data;
  assert.equal(C.copperOf(delData), null);
  assert.deepEqual(delData.arcs, [0, 0, 1, 2, 0], "deleting .data preserves held .arcs");
  delData.arcs.push(88);
  assert.deepEqual(withArc.arcs, [0, 0, 1, 2, 0], "mutating .arcs after deleting .data does not corrupt shared cache");
  const rebound = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  C.withCopper(rebound, C.copperOf(otherArc), "data");
  assert.equal(C.heldField(rebound, "arcs"), null, "rebinding data detaches previous held arcs");
  assert.deepEqual(rebound.arcs, [0, 0, 1, 2, 0], "rebinding data preserves previous arcs value");
  assert.equal(rebound.data, otherArc.data);
  const reboundArc = C.regionLike(null, [ring], "Top", "GND", {polygon: "arc", links: [], arcs: [0, 0, 1, 2, 0]});
  C.withCopper(reboundArc, C.copperOf(otherArc), "arcs");
  assert.equal(reboundArc.data, withArc.data, "rebinding arcs preserves previous data value");
  assert.deepEqual(reboundArc.arcs, [0, 1, 2, 5, 2.5]);
});
console.log("  " + JSON.stringify({...stats, digests: stats.digests.length}));
console.log(passed + " pour copper tests passed" + (engine ? "" : " (no runs on this build: (c) skipped)"));
});
