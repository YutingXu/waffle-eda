"use strict";
// The canvas's cache of a board after objects come and go (canvas.js sync and apply). Objects the
// journal names as new at the end of the list, and objects it names as gone, change the list of
// drawn objects and the spatial index in place; anything else compares the list as before. Seeded
// random edits run through the real undo journal (moves, objects that come at the end and in the
// middle, objects that go, an object replaced under its id, an object that comes while two others
// change places in the list, undo and redo), on
// a small board and on one of thousands of objects; after every step the kept cache must equal the
// cache of a view that never saw the board before: the drawn objects in order, their boxes, and
// what a query of any region returns, in order (the bounds may keep the extent of what left), and the
// net names placed on the tracks of a view (pcb-net-labels.js keeps its width groups across edits), and
// what it holds of the poured regions (it reads them again only when the journal counts a pour change).
// Run: node tests/canvas/canvas-cache-kept.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "undo-store", "canvas", "pcb-net-labels"]) require(appFile(m + ".js"));
require("../pcb/dense-board.js");
const U = WaffleUndoStore, J = WaffleJournal, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const ctx = new Proxy({}, {get: (target, key) => target[key] ?? (() => {})});
const view = () => { const v = WaffleCanvas.create({isConnected: true, getContext: () => ctx, getBoundingClientRect: () => ({width: 400, height: 300})}); v.onRepaint(() => {}); return v.internals(); };

function run(size, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const {d: doc, defs} = makeWaffleBenchmarkBoard(size), project = {documents: [doc], library: [...defs.values()]};
  // Nets and widths for the tracks. On Top two widths with many tracks and two with few (listed by the net
  // names' memo); on Bottom more widths than the memo groups, all too narrow for a name at the views' scale.
  const widths = [.22, .3, .22, .3, .22, .3, .9, .45];
  let t = 0;
  for (const i of doc.items) if (i.kind === "track") {
    i.net = t % 9 ? "N" + t % 11 : "";
    i.width = i.layer === "Bottom" ? .1 + t % 70 * .001 : t < 80 || r() < .02 ? widths[t % widths.length] : .22; t++;
  }
  const w = size * 2.3, h = size * 1.72, spare = [];
  // Poured regions, which the views read from the journal's count of pour changes while it can say.
  doc.pcbDrawing = {pours: Array.from({length: 4}, (_, k) => ({id: "pr" + k, layer: "Top", net: "N1", data: "d" + k, count: 1, polygon: "pg" + k, bounds: [0, 0, 1, 1]}))};
  globalThis.WaffleNavHost = {project: () => project};
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  let uid = 0, n = 0, tail = 0, inside = 0, named = 0, poured = 0;
  const via = () => ({id: "nv" + (++uid), kind: "via", x: r() * w, y: r() * h, diameter: .6, drill: .3, layer: "Multi"});
  const ops = [
    ["move", () => { const i = pick(doc.items); if (i.points) i.points = i.points.map(q => [q[0] + .3, q[1]]); else i.x += .3; return [i]; }],
    ["one comes at the end", () => { const v = via(); doc.items.push(v); return [v]; }],
    ["three come at the end", () => { const l = [via(), via(), {id: "nt" + (++uid), kind: "track", layer: "Top", width: .2, points: [[r() * w, r() * h], [r() * w, r() * h]]}]; doc.items.push(...l); return l; }],
    ["one with nothing to draw comes at the end", () => { const t = {id: "ne" + (++uid), kind: "track", layer: "Top", width: .2, points: []}; doc.items.push(t); return [t]; }],
    ["one comes in the middle", () => { if (r() < .5) return undefined; const v = via(); doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return [v]; }],
    ["one goes", () => { if (doc.items.length < 12) return undefined; const i = pick(doc.items); doc.items.splice(doc.items.indexOf(i), 1); spare.push(i); return [i]; }],
    ["one goes and one comes", () => { if (doc.items.length < 12) return undefined; const i = pick(doc.items), v = via(); doc.items.splice(doc.items.indexOf(i), 1); doc.items.push(v); return [i, v]; }],
    ["one comes back at the end", () => { const i = spare.pop(); if (!i || doc.items.some(x => x.id === i.id)) return undefined; doc.items.push(i); return [i]; }],
    ["one is replaced under its id", () => { if (r() < .5) return undefined; const k = Math.floor(r() * doc.items.length), was = doc.items[k]; if (was.kind === "part") return undefined; const now = {...was}; if (now.points) now.points = now.points.map(q => [q[0], q[1] + .2]); else now.y += .2; doc.items[k] = now; return [was, now]; }],
    ["one comes at the end while another moves in the list", () => { if (r() < .6) return undefined; const v = via(), k = Math.floor(r() * (doc.items.length - 1)); [doc.items[k], doc.items[k + 1]] = [doc.items[k + 1], doc.items[k]]; doc.items.push(v); return null; }],
    // Order alone: nothing of the objects changes.
    ["two change places in the list", () => { const k = Math.floor(r() * (doc.items.length - 1)), a = doc.items[k], b = doc.items[k + 1]; doc.items[k] = b; doc.items[k + 1] = a; return [a, b]; }],
    ["one moves elsewhere in the list", () => { const k = Math.floor(r() * doc.items.length), i = doc.items[k]; doc.items.splice(k, 1); doc.items.splice(Math.floor(r() * doc.items.length), 0, i); return [i]; }],
    ["one comes back in the middle", () => { const i = spare.pop(); if (!i || doc.items.some(x => x.id === i.id)) return undefined; doc.items.splice(Math.floor(r() * doc.items.length), 0, i); return [i]; }],
    ["three come in the middle", () => { const l = [via(), via(), via()]; for (const v of l) doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return l; }],
    ["one goes while another comes in the middle", () => { if (doc.items.length < 12) return undefined; const i = pick(doc.items), v = via(); doc.items.splice(doc.items.indexOf(i), 1); doc.items.splice(Math.floor(r() * doc.items.length), 0, v); spare.push(i); return [i, v]; }],
    // Gains or loses what it draws, in place, while another comes at the end.
    ["one loses its drawing while another comes at the end", () => { const t = doc.items.find(i => i.kind === "track" && i.points.length); if (!t) return undefined; t.points = r() < .5 ? [] : t.points; const v = via(); doc.items.push(v); return [t, v]; }],
    ["one gains its drawing while another comes in the middle", () => { const t = doc.items.find(i => i.kind === "track" && !i.points.length); if (!t) return undefined; t.points = [[r() * w, r() * h], [r() * w, r() * h]]; const v = via(); doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return [t, v]; }],
    ["one loses its drawing while another comes in the middle", () => { const t = doc.items.find(i => i.kind === "track" && i.points.length > 1); if (!t) return undefined; t.points = []; const v = via(); doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return [t, v]; }],
    ["a track changes width", () => { const i = pick(doc.items.filter(x => x.kind === "track")); if (!i) return undefined; i.width = pick(widths.concat([.6, .15, .1])); return [i]; }],
    ["a Bottom track widens", () => { const i = pick(doc.items.filter(x => x.kind === "track" && x.layer === "Bottom" && x.net)); if (!i) return undefined; i.width = .6; return [i]; }],
    ["a track changes layer", () => { const i = pick(doc.items.filter(x => x.kind === "track")); if (!i) return undefined; i.layer = i.layer === "Top" ? "Bottom" : "Top"; return [i]; }],
    ["a track loses or gains its net", () => { const i = pick(doc.items.filter(x => x.kind === "track")); if (!i) return undefined; i.net = i.net ? "" : "N" + uid++ % 11; return [i]; }],
    ["a wide track moves", () => { const i = pick(doc.items.filter(x => x.kind === "track" && x.width > .4)); if (!i) return undefined; i.points = i.points.map(q => [q[0] + (r() - .5) * 6, q[1] + (r() - .5) * 6]); return [i]; }],
    ["a poured region is made again", () => { const P = doc.pcbDrawing.pours, k = Math.floor(r() * P.length); if (!P.length) return undefined; P[k] = {...P[k], data: "d" + (++uid)}; return "pours"; }],
    ["a poured region comes", () => { doc.pcbDrawing.pours.push({id: "pr" + (++uid), layer: "Bottom", net: "", data: "d" + uid, count: 2, polygon: "pg", bounds: [1, 1, 2, 2]}); return "pours"; }],
    ["the pours are poured again", () => { doc.pcbDrawing.pours = doc.pcbDrawing.pours.slice(1).map(x => ({...x})); return "pours"; }],
    ["the pour signatures change", () => { doc.pcbDrawing.pourSignatures = {sig: ++uid}; return "pours"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  const kept = view();
  // The net names a view places on its layer's tracks, at a scale where the narrow tracks carry them too.
  const N = WafflePCBNetLabels, PCB = WafflePCBAppearance;
  // With the tracks the memo lists for the view (null: the view's query gives them).
  const names = (I, c, b, layer) => {
    const scale = 400 / (b[2] - b[0]), {maxWidth, tracks} = N.trackCandidates(c, layer, scale, b);
    const items = maxWidth ? tracks ?? I.query(doc, defs, b).filter(i => N.trackInput(i, layer, scale)) : [];
    // (In the order place() reads them: by width, widest first, each width in the order of the list.)
    return {listed: tracks && [...tracks].sort((x, y) => y.width - x.width).map(i => i.id), placed: N.place({items, pours: [], scale, width: 400, height: 300, toScreen: ([x, y]) => [(x - b[0]) * scale, (y - b[1]) * scale], view: b, PCB, opts: {layer},
      maxWidth, trackInk: () => "#ff0000", pourInk: () => "#00ff00"}, layer).map(l => [l.id, l.text, +l.x.toFixed(6), +l.y.toFixed(6), +l.angle.toFixed(6), l.size])};
  };
  const read = (I, boxes) => {
    const c = I.sync(doc, defs), ids = c.all.map(i => i.id);
    // (What the view holds of the pours: every value it reads of them, to compare with a new view's.)
    const pours = c.pourSig.map(v => v && typeof v === "object" && !Array.isArray(v) && "data" in v ? v.id : Array.isArray(v) ? v.length : v && typeof v === "object" ? "object" : v);
    return {ids, length: c.length, bounds: c.bounds, pours, boxes: c.all.map(i => c.boxes.get(i)), queries: boxes.map(b => I.query(doc, defs, b).map(i => i.id)),
      names: boxes.slice(1).map(b => ["Top", "Bottom"].map(layer => names(I, c, [b[0], b[1], b[0] + 7, b[1] + 5.25], layer)))};
  };
  function check(name, focus) {
    // Regions of every size, the whole board among them, and one where each object the edit named is.
    const boxes = [[-1e3, -1e3, 1e3, 1e3]];
    for (let k = 0; k < 6; k++) { const x = r() * w, y = r() * h, e = pick([.5, 3, 12, 40]); boxes.push([x, y, x + e, y + e]); }
    for (const i of Array.isArray(focus) ? focus : []) { const [x, y] = i.points?.[0] ?? [i.x, i.y]; if (Number.isFinite(x)) boxes.push([x - 3.5, y - 2.6, x + 3.5, y + 2.6]); }
    const before = kept.sync(doc, defs).all, mine = read(kept, boxes), theirs = read(view(), boxes);
    // The bounds only grow between rebuilds (an object that left, or moved inwards, leaves them as
    // they were): the kept ones hold a new view's.
    const a = mine.bounds, b = theirs.bounds;
    assert.ok(!b || a && a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3], label + ", " + name + ": the kept bounds hold a new view's");
    mine.bounds = theirs.bounds = null;
    // Where both list the view's tracks, the lists are the same; a kept group too large to list (or a
    // larger box) leaves them to the view's query, which places the same names.
    mine.names.flat().forEach((m, k) => { const o = theirs.names.flat()[k]; if (m.listed && o.listed) assert.deepEqual(m.listed, o.listed, label + ", " + name + ": the tracks the memo lists"); m.listed = o.listed = null; });
    assert.deepEqual(mine, theirs, label + ", " + name + ": the kept cache is a new view's");
    named += mine.names.flat().reduce((a, m) => a + m.placed.length, 0);
    assert.deepEqual(mine.ids, doc.items.filter(i => mine.ids.includes(i.id)).map(i => i.id), label + ", " + name + ": the drawn objects are in the order of the list");
    n++;
    return before;
  }
  let list = check("first");
  for (let k = 0; k < steps; k++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (told === "pours") poured++;
    if (Array.isArray(told) && r() < .6) J.record(project, {doc, items: told});
    else if (told === "pours" && r() < .6) J.record(project, {doc, items: [], fields: ["pcbDrawing"]});
    else J.record(project);
    WaffleCanvas.edited(false);   // as the editor says after every edit
    // Now and then the spatial index is made again from the list as it is (as when a view first asks a region).
    if (k % 7 === 3) kept.sync(doc, defs).index = null;
    const now = check(name + " (step " + k + ")", told);
    // The same list object, changed in place: the objects came at its end or went, and nothing else was read.
    if (now === list && /comes at the end|comes back|^one goes/.test(name)) tail++;
    if (now === list && /in the middle|places in the list|elsewhere in the list|replaced/.test(name)) inside++;
    list = now;
  }
  console.log("ok - " + label + ": " + doc.items.length + " objects, " + n + " caches equal a new view's, " + tail + " brought up to date at the end, " + inside + " with objects put inside the list, " + named + " net names placed");
  assert.ok(tail > 5, label + ": objects that came at the end or went were taken in place (" + tail + ")");
  assert.ok(inside > 5, label + ": objects that came inside the list or moved in it were put in their places (" + inside + ")");
  assert.ok(named > 20, label + ": the views placed net names to compare (" + named + ")");
  assert.ok(poured > 4, label + ": pours changed (" + poured + ")");
  delete globalThis.WaffleNavHost;
  U.reset();
}
run(6, quick ? 150 : 700, 3, "small board");
run(6, quick ? 150 : 700, 21, "small board, another seed");
run(60, quick ? 40 : 160, 5, "board of thousands");
console.log("PASS the canvas cache equals a new view's after objects come and go");
