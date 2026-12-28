"use strict";
// A router world built from the last one built for its board (router.js buildWorld: the features of the
// objects the undo journal says are unchanged are copied, the others added anew) is the world a build from
// scratch makes: the same features in the same order, the same net ids, owners, indexes and grid. Seeded
// random edits of a board with parts (pads on several nets, a footprint's copper shape), vias, tracks,
// filled copper shapes that are not convex (triangulated), keep-outs with and without restrictions, a pad
// that comes to no feature (its net is still named), net changes, objects added in the middle and taken
// off, and an object given an id another bears; each edit recorded by the journal with its hint. After
// each, a world is made through the router as a drag takes it (takeDragWorld) and through worldFor, and
// compared with a world built from scratch from a copy of the board.
const assert = require("node:assert/strict");
for (const m of ["kernel/model/model.js", "packages/library/parts.js", "packages/connectivity/connectivity.js", "packages/drc/rules.js", "packages/drc/drc.js",
  "packages/pcb-routing/router.js", "kernel/transactions/undo-store.js"]) require("../../app/" + m);
globalThis.ATRIUM_UNDO_VERIFY = "throw";
const R = WaffleRouter, U = WaffleUndoStore, J = WaffleJournal, A = Waffle;
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));
// A footprint with a copper shape of its own (a routing obstacle).
defs.set("test-shield", {...defs.get("std-r"), id: "test-shield", footprint: {...defs.get("std-r").footprint,
  shapes: [{points: [[-2, -2], [2, -2], [2, 2]], layer: "Top", width: .2}]}});
let seed = 17;
const rnd = k => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * k); };
let serial = 0;
const id = () => "x" + serial++, net = () => "N" + rnd(12), at = () => [rnd(400) / 10, rnd(300) / 10];
const makers = [
  () => { const [x, y] = at(); return {id: id(), kind: "part", def: ["std-r", "std-c", "std-opamp", "std-j3", "test-shield"][rnd(5)], x, y, angle: rnd(4) * 90, ref: "U" + serial, pinNets: {1: net(), 2: net(), 3: rnd(2) ? net() : ""}}; },
  () => { const [x, y] = at(); return {id: id(), kind: "via", x, y, diameter: .6, drill: .3, net: rnd(5) ? net() : ""}; },
  () => { const [x, y] = at(); return {id: id(), kind: "track", layer: rnd(2) ? "Top" : "Bottom", width: .2, net: net(), points: [[x, y], [x + 2, y + rnd(3)], [x + 4, y]]}; },
  () => { const [x, y] = at(); return {id: id(), kind: "graphic", layer: "Top", fill: true, width: 0, net: net(), points: [[x, y], [x + 3, y], [x + 3, y + 3], [x + 1.5, y + 1], [x, y + 3]]}; },
  () => { const [x, y] = at(); return {id: id(), kind: "graphic", layer: "Keepout", width: .1, keepoutRestrictions: rnd(2) ? 3 : 31, points: [[x, y], [x + 2, y], [x + 2, y + 2]], closed: true}; },
  () => { const [x, y] = at(); return {id: id(), kind: "pad", x, y, w: 0, h: 0, layer: "Top", net: net()}; },
  () => { const [x, y] = at(); return {id: id(), kind: "pad", x, y, w: .9, h: .6, layer: "Top", shape: "rect", net: net()}; },
];
const board = {id: "b", kind: "pcb", name: "World", outline: [[-5, -5], [50, -5], [50, 40], [-5, 40]], items: Array.from({length: 160}, () => makers[rnd(makers.length)]())};
const project = {name: "Worlds", documents: [board], library: [...defs.values()]};
const history = [], future = [];
U.reset(); J.record(project);
const edit = (fn, hint) => { const before = U.mark(project); fn(); U.checkpoint(history, future, before, "Edit"); J.record(project, hint); };

const ARRAYS = ["kind", "ax", "ay", "bx", "by", "r", "x0", "y0", "x1", "y1", "lo", "hi", "net", "own", "plen"];
function face(W) {
  const out = {n: W.n, nBuilt: W.nBuilt, nPersist: W.nPersist, cap: W.cap, pn: W.pn, pcap: W.pcap, maxR: W.maxR, restricted: !!W.restrictedKeepouts, holes: W.holes, netNames: W.netNames.slice()};
  for (const k of ARRAYS) out[k] = Array.from(W[k].subarray(0, W.n));
  out.dead = Array.from(W.dead.subarray(0, W.n), d => d & 1);
  out.pv = []; for (let f = 0; f < W.n; f++) if (W.kind[f] === 1) out.pv.push(Array.from(W.pv.subarray(W.poff[f], W.poff[f] + 2 * W.plen[f])));
  out.owners = W.owners.map(r => JSON.stringify({kind: r.kind, first: r.first, count: r.count, movable: r.movable, net: r.net, id: r.id, slot: r.slot, item: r.item, parent: r.parent?.id ?? null, viaSpan: r.viaSpan, shoveRadius: r.shoveRadius, viaLands: r.viaLands}));
  out.ownerById = [...W.ownerById]; out.itemOwners = [...W.itemOwners];
  const G = W.grid; out.grid = [G.ox, G.oy, G.cs, G.nx, G.ny, Array.from(G.start), Array.from(G.refs)];
  out.outline = W.outline;
  return out;
}
function scratch() {
  const copy = JSON.parse(JSON.stringify(board));
  const W = R.world(copy, defs, {project: {...project, documents: [copy]}});
  assert.equal(W.copied, 0, "a board the journal does not hold is built from scratch");
  return W;
}
let copied = 0, builds = 0;
const opts = () => ({revision: serial, project});
for (let step = 0; step < 160; step++) {
  const items = board.items, op = rnd(12), pick = () => items[rnd(items.length)];
  if (op < 3) { const v = pick(), now = {...v}; if (now.points) now.points = now.points.map(p => [p[0] + .5, p[1]]); else { now.x = (now.x || 0) + .5; now.angle = ((now.angle || 0) + 90) % 360; } edit(() => { items[items.indexOf(v)] = now; }, [{doc: board, items: [v, now]}]); }
  else if (op < 5) { const v = pick(); if (v.kind === "part") edit(() => { v.pinNets = {...v.pinNets, 1: net()}; }, [{doc: board, items: [v]}]); else edit(() => { v.net = net(); }, [{doc: board, items: [v]}]); }
  else if (op < 7) { const add = Array.from({length: 1 + rnd(3)}, () => makers[rnd(makers.length)]()); edit(() => { if (rnd(2)) items.push(...add); else items.splice(rnd(items.length), 0, ...add); }, [{doc: board, items: add}]); }
  else if (op < 9 && items.length > 40) { const ids = new Set(Array.from({length: 1 + rnd(4)}, () => pick().id)); let out; edit(() => { out = A.takeItems(board, ids); }, () => [{doc: board, items: out}]); }
  else if (op < 10) { const v = pick(), twin = {...makers[rnd(makers.length)](), id: v.id}; edit(() => { items.splice(rnd(items.length), 0, twin); }, [{doc: board, items: [twin]}]); }
  else if (op < 11) { const v = items.find(i => i.fill); if (v) edit(() => { v.points = v.points.map((p, k) => k === 3 ? [p[0] + .2, p[1] + .3] : p); }, [{doc: board, items: [v]}]); }
  const fresh = face(scratch());
  // As a drag takes its world, and as worldFor builds one when it has none.
  const taken = R.takeDragWorld(board, defs, opts());
  if (taken) { builds++; copied += taken.copied; assert.deepEqual(face(taken), fresh, "step " + step + ": the world a drag takes is the one a build from scratch makes"); }
  if (rnd(3) === 0) {
    R.invalidate(board);
    const W = R.world(board, defs, opts());
    builds++; copied += W.copied;
    assert.deepEqual(face(W), fresh, "step " + step + ": the world worldFor builds is the one a build from scratch makes");
  }
}
assert.ok(builds > 100 && copied > builds * 100, "worlds built from the last one: " + builds + ", objects copied " + copied);
console.log("router-world-template: ok (" + builds + " worlds built from the one before, " + copied + " objects copied)");
