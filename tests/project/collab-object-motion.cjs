"use strict";
const assert = require("node:assert/strict");
require("../../app/packages/collab-ui/collab-object-motion.js");

// Deterministic display frames, with the same base-render → frame-notification
// order as editor.js. Record the actual items passed to the pane's shape painter.
let now = 0, sequence = 0, level = "full", editorFrames = 0;
const frames = new Map(), dirty = new Set(), events = new Map(), renderers = new Set();
globalThis.WaffleMotion = {level: () => level};
let saveEnergy = false, onPower;
globalThis.WafflePower = {idle: () => saveEnergy, onChange(fn) { onPower = fn; return () => { onPower = null; }; }};
Object.defineProperty(globalThis, "performance", {value: {now: () => now}, configurable: true});
globalThis.requestAnimationFrame = fn => { frames.set(++sequence, fn); return sequence; };
globalThis.cancelAnimationFrame = id => frames.delete(id);
globalThis.document = {createElement() {
  const ctx = {ink: [], clearRect() { this.ink = []; }, save() {}, restore() {}, setTransform(a, b, c, d, e, f) { this.matrix = [a, b, c, d, e, f]; this.at = [e, f]; }};
  return {ctx, setAttribute() {}, getContext: () => ctx, remove() { this.removed = true; }};
}};
const docs = new Map([["board", {id: "board", kind: "pcb", items: []}], ["sheet", {id: "sheet", kind: "schematic", items: []}]]);
// The pane's canvas internals: the last frame's options, an identity camera and the shape painters.
function pane(docId) {
  const paint = (g, item, defs, opts) => {
    assert.equal(opts.hide, null, "a detached appearance is never itself hidden");
    g.ink.push({id: item.id, x: (item.points?.[0][0] ?? item.x) + g.at[0], y: (item.points?.[0][1] ?? item.y) + g.at[1], matrix: g.matrix, alpha: g.globalAlpha, defs});
  };
  const internals = {frame: () => [docs.get(docId), defs, {}], cam: () => [0, 0, 1, false, 800, 600, 1], worldToScreen: p => p,
    drawBoard: (g, [item], doc, defs, scale, opts) => paint(g, item, defs, opts), drawItem: (g, item, doc, defs, scale, opts) => paint(g, item, defs, opts)};
  return {docId, canvas: {width: 800, height: 600, after(el) { this.surface = el; }}, view: {internals: () => internals}};
}
const board = pane("board"), sheet = pane("sheet"), panes = [board, sheet], defs = new Map(), oldDefs = new Map();
let selected = [];
const host = {
  panes: () => panes, docById: id => docs.get(id), currentId: () => "board", defs: () => defs, selection: () => selected,
  invalidateDocument: id => dirty.add(id), addRenderer(f) { renderers.add(f); return () => renderers.delete(f); },
  on(k, f) { if (!events.has(k)) events.set(k, new Set()); events.get(k).add(f); return () => events.get(k).delete(f); }
};
const emit = type => { for (const fn of events.get(type) || []) fn(); };
function frame(time) {
  now = time;
  const display = [...frames.keys()];
  if (dirty.size) {
    for (const p of panes) if (dirty.has(p.docId)) {
      p.hidden = new Set();
      for (const f of renderers) {
        const o = f(docs.get(p.docId));
        for (const i of o?.hide || []) { assert.ok(docs.get(p.docId).items.includes(i), "hidden items are the live objects"); p.hidden.add(i.id); }
        if (o) p.noReuse = o.noReuse;
      }
      editorFrames++;
    }
    dirty.clear(); emit("frame");
  }
  for (const id of display) { const fn = frames.get(id); if (fn) { frames.delete(id); fn(now); } }
}
const live = WaffleCollabObjectMotion.create(host);
const item = (x, y = 5) => ({id: "V1", kind: "via", x, y, diameter: 1});
const ink = p => p.canvas.surface.ctx.ink[0];
function update(docId, a, b) {
  live.change(docId, a, b, oldDefs);
  docs.get(docId).items = b ? [b] : [];
}

update("board", null, item(10)); frame(0);
assert.ok(board.hidden.has("V1")); assert.deepEqual(board.canvas.surface.ctx.ink, []);
assert.equal(sheet.canvas.surface, undefined);
frame(70); assert.ok(ink(board).alpha > 0 && ink(board).alpha < 1);
const opacity = ink(board).alpha;
update("board", item(10), item(30)); frame(70);
assert.equal(ink(board).x, 10); assert.equal(ink(board).alpha, opacity);
frame(140); const halfway = ink(board).x;
assert.ok(halfway > 10 && halfway < 30);
update("board", item(30), item(50)); frame(140);
assert.equal(ink(board).x, halfway, "a new move starts at the visible geometry");
const bases = editorFrames;
frame(170); frame(200); frame(230); assert.equal(editorFrames, bases, "object motion does not redraw the board each frame");
const last = {...ink(board)};
update("board", item(50), null); frame(230);
assert.equal(ink(board).x, last.x); assert.equal(ink(board).alpha, last.alpha);
assert.equal(ink(board).defs, oldDefs);
frame(300); assert.equal(ink(board).x, last.x); assert.ok(ink(board).alpha < last.alpha);
frame(450); frame(470); assert.ok(board.canvas.surface.removed); assert.equal(frames.size, 0);

const line = n => ({id: "L", kind: "wire", points: [[n, 2], [n + 8, 2]]});
update("sheet", line(0), line(8)); frame(500); assert.equal(ink(sheet).x, 0);
frame(600); assert.ok(ink(sheet).x > 0 && ink(sheet).x < 8);
update("sheet", line(8), {...line(8), points: [[8, 2], [23, 7]]}); frame(620);
assert.ok(sheet.canvas.surface.removed, "a stretch releases the committed shape");
update("sheet", line(8), line(12)); frame(621);
const large = {...line(12), points: Array.from({length: WaffleCollabObjectMotion.limits.points + 1}, (_, i) => [i, 3])};
// The capture path skips copying this geometry and releases its earlier moving shape.
live.cancel("sheet", large.id); docs.get("sheet").items = [large]; frame(622);
assert.ok(sheet.canvas.surface.removed); assert.equal(sheet.hidden.size, 0);
update("sheet", null, large); assert.equal(dirty.size, 0);
update("board", item(2), item(8)); frame(630); selected = ["V1"]; emit("selection"); frame(640);
assert.ok(board.canvas.surface.removed); assert.equal(board.hidden.size, 0);
update("board", item(8), item(9)); assert.equal(dirty.size, 0, "an existing local selection stays at its committed position");
selected = [];
update("board", item(8), item(16)); frame(650); docs.get("board").items = [item(90)]; live.localChange(); frame(660);
assert.ok(board.canvas.surface.removed, "a local edit owns the committed geometry immediately");

level = "reduced";
update("board", item(8), item(36)); assert.equal(dirty.size, 0, "reduced motion skips travel");
update("board", null, item(36)); frame(700); frame(760);
assert.equal(ink(board).x, 36); assert.ok(ink(board).alpha > 0 && ink(board).alpha < 1);
level = "off"; frame(770); frame(780); assert.ok(board.canvas.surface.removed);
update("board", null, item(16)); assert.equal(dirty.size, 0, "off bypasses fade as well as travel");
level = "full";
update("board", item(8), item(20)); frame(800);
assert.ok(frames.size);
saveEnergy = true; onPower(); frame(810);
assert.equal(frames.size, 0); assert.equal(board.hidden.size, 0);
update("board", item(20), item(48)); assert.equal(dirty.size, 0, "a hidden or efficient editor schedules no decorative motion");
saveEnergy = false; onPower();
update("board", item(48), item(31)); frame(815); live.stop(); frame(820);
assert.equal(onPower, null);
assert.equal(frames.size, 0); assert.ok(board.canvas.surface.removed);
assert.equal(renderers.size, 0); assert.ok([...events.values()].every(set => !set.size));

// Rotated camera transform (normal and flipped) & split-pane same-document hide consistency.
{
  let rotAngle = Math.PI / 2, isFlipped = false;
  function rotPane(docId, active) {
    const paint = (g, it, d, opts) => {
      assert.equal(opts.hide, null);
      g.ink.push({id: it.id, matrix: [...g.matrix], alpha: g.globalAlpha});
    };
    const internals = {
      frame: () => [docs.get(docId), defs, {}],
      cam: () => [0, 0, 2, isFlipped, 800, 600, 1],
      worldToScreen: ([dx, dy]) => [dx, dy],
      drawBoard: (g, [it], d, df, sc, opts) => paint(g, it, df, opts),
      drawItem: (g, it, d, df, sc, opts) => paint(g, it, df, opts)
    };
    return {
      docId, active,
      canvas: {width: 800, height: 600, after(el) { this.surface = el; }},
      view: {camera: () => ({cx: 0, cy: 0, scale: 2, flipped: isFlipped, rotation: rotAngle}), internals: () => internals}
    };
  }
  const p1 = rotPane("board", true), p2 = rotPane("board", false);
  const splitPanes = [p1, p2];
  const splitRenderers = new Set(), splitEvents = new Map(), splitDirty = new Set();
  const splitHost = {
    panes: () => splitPanes, docById: id => docs.get(id), currentId: () => "board", defs: () => defs, selection: () => [],
    invalidateDocument: id => splitDirty.add(id),
    addRenderer(f) { splitRenderers.add(f); return () => splitRenderers.delete(f); },
    on(k, f) { if (!splitEvents.has(k)) splitEvents.set(k, new Set()); splitEvents.get(k).add(f); return () => splitEvents.get(k).delete(f); }
  };
  const emitSplit = type => { for (const fn of splitEvents.get(type) || []) fn(); };
  function stepSplit(time) {
    now = time;
    const display = [...frames.keys()];
    if (splitDirty.size) {
      for (const p of splitPanes) if (splitDirty.has(p.docId)) {
        p.hidden = new Set(); p.noReuse = false;
        for (const f of splitRenderers) {
          const o = f(docs.get(p.docId), {active: p.active});
          for (const i of o?.hide || []) p.hidden.add(i.id);
          if (o) p.noReuse = o.noReuse;
        }
      }
      splitDirty.clear(); emitSplit("frame");
    }
    for (const id of display) { const fn = frames.get(id); if (fn) { frames.delete(id); fn(now); } }
  }
  const rotLive = WaffleCollabObjectMotion.create(splitHost);
  const vMoved = item(20);
  docs.get("board").items = [vMoved];
  rotLive.change("board", item(10), vMoved, oldDefs);
  stepSplit(1000);
  assert.ok(p1.hidden.has("V1") && p2.hidden.has("V1"), "both split panes hide the moving item on the same frame");
  assert.ok(p1.noReuse && p2.noReuse, "both split panes get noReuse=true when hide set changes");
  stepSplit(1050);
  const m1 = p1.canvas.surface.ctx.ink[0].matrix;
  assert.ok(Math.abs(m1[0] - 0) < 1e-6 && Math.abs(m1[1] - 2) < 1e-6 && Math.abs(m1[2] - (-2)) < 1e-6 && Math.abs(m1[3] - 0) < 1e-6,
    "rotated canvas transform applies cos/sin rotation matrix: " + JSON.stringify(m1));
  isFlipped = true;
  stepSplit(1100);
  const m2 = p1.canvas.surface.ctx.ink[0].matrix;
  assert.ok(Math.abs(m2[0] - 0) < 1e-6 && Math.abs(m2[1] - (-2)) < 1e-6 && Math.abs(m2[2] - (-2)) < 1e-6 && Math.abs(m2[3] - 0) < 1e-6,
    "flipped + rotated canvas transform applies both flip and rotation: " + JSON.stringify(m2));
  stepSplit(1300); stepSplit(1320);
  assert.equal(p1.hidden.size, 0); assert.equal(p2.hidden.size, 0);
  assert.ok(p1.noReuse && p2.noReuse, "both split panes receive noReuse=true on finish");
  rotLive.stop();
}

// lookupItems() with WaffleJournal.documentItems Map fast path: localChange() iterates Map keys, not [id, entry] tuples.
{
  const prevJournal = globalThis.WaffleJournal;
  globalThis.WaffleJournal = {
    documentItems(doc) { return {byId: new Map((doc?.items || []).map(it => [it.id, it]))}; }
  };
  try {
    const jLive = WaffleCollabObjectMotion.create(host);
    const v1Start = item(10), v1End = item(30), v2 = {id: "V2", kind: "via", x: 50, y: 50, diameter: 1};
    // 1. Unrelated local edit on V2 must NOT cancel V1's active animation.
    docs.get("board").items = [v1End, v2];
    jLive.change("board", v1Start, v1End, oldDefs);
    frame(2000);
    assert.ok(board.hidden.has("V1"), "V1 is animating");
    v2.x = 75;
    jLive.localChange();
    frame(2050);
    assert.ok(board.hidden.has("V1") && !board.canvas.surface.removed, "unrelated local edit keeps V1 animation alive via byId lookup");

    // 2. Local edit on V1 itself cancels V1 immediately.
    docs.get("board").items = [item(99), v2];
    jLive.localChange();
    frame(2060);
    assert.ok(board.canvas.surface.removed && board.hidden.size === 0, "local edit on moving V1 cancels animation");

    // 3. Re-adding a fading-out deleted item cancels its fade-out immediately.
    docs.get("board").items = [v2];
    jLive.change("board", v1End, null, oldDefs);
    frame(2100); frame(2130);
    assert.ok(!board.canvas.surface.removed, "deleted V1 is fading out");
    docs.get("board").items = [v2, item(30)];
    jLive.localChange();
    frame(2140);
    assert.ok(board.canvas.surface.removed, "locally re-adding a fading-out deleted item cancels fade immediately");
    jLive.stop();
  } finally { globalThis.WaffleJournal = prevJournal; }
}
console.log("collab-object-motion: fades, retargeting, split panes, rotation, authoritative edits, preferences and cleanup passed");
