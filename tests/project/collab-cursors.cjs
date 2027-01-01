"use strict";
// Drive the real cursor renderer and waypoint sender with a deterministic display clock and 2D canvas.
const assert = require("node:assert/strict"), {loadApp} = require("../support/project-test.cjs"); loadApp("collab-cursors"); let now = 0, frame = null, fullMotion = true;
Object.defineProperty(globalThis, "performance", {value: {now: () => now}, configurable: true});
Object.assign(globalThis, {
  requestAnimationFrame: fn => { assert.equal(frame, null); frame = fn; return 1; }, cancelAnimationFrame: () => { frame = null; },
  getComputedStyle: () => ({getPropertyValue: () => "black"}), WaffleMotion: {moves: () => fullMotion}, document: {documentElement: {}, createElement() {
    const ctx = {setTransform(...m) { this.matrix = m; }, clearRect() { this.labels = []; this.arrows = []; },
      measureText: s => ({width: Array.from(s).length * 6}), fillRect(x, y, w, h) { this.box = {x, y, w, h}; },
      fillText(text, x, y) { this.labels.push({text, x, y, box: this.box}); }, moveTo(x, y) { this.tip = [x, y]; },
      fill() { this.arrows.push(this.tip); }, setLineDash(d) { this.dash = d; }, strokeRect(x, y, w, h) { this.strokes = (this.strokes || 0) + 1; (this.rects ||= []).push({x, y, w, h, dash: this.dash}); }, beginPath() {}, lineTo() {}, closePath() {}, stroke() {}};
    return {ctx, getContext: () => ctx, setAttribute() {}, remove() { this.removed = true; }};
  }}
});
const tick = time => { now = time; const run = frame; assert.ok(run, "expected a scheduled frame"); frame = null; run(now); };
const pane = (docId, zoom = 1, {worldToScreen = at => at.map(n => n * zoom), camera = () => ({cx: 0, cy: 0, scale: zoom})} = {}) => ({
  docId, view: {worldToScreen, camera},
  canvas: {width: 800, height: 400, clientWidth: 400, clientHeight: 200, after(el) { this[el.className === "collab-selections" ? "highlights" : "surface"] = el; }}
});
const board = {id: "board", items: []}, sheet = {id: "sheet", items: []}, panels = [pane("board", 2), pane("sheet", 1)];
const host = {panes: () => panels, docById: id => id === "board" ? board : sheet, revision: () => 1, defs: () => new Map()};
const a = {name: "Alice", colour: 0}, b = {name: "Bob", colour: 0}; const overlay = WaffleCollabCursors.create(host, () => [a, b], ["--ink"]);
const paint = (p, doc, at, time, ...rest) => { now = time; overlay.sample(p, doc, at, ...rest); }; paint(a, "board", [50, 40], 0); tick(0); const ctx = panels[0].canvas.surface.ctx;
assert.deepEqual([ctx.matrix, ctx.arrows, frame], [[2, 0, 0, 2, 0, 0], [[100, 80]], null]); paint(a, "board", [100, 40], 50); tick(75); assert.deepEqual(ctx.arrows, [[150, 80]]);
paint(a, "board", [115, 40], 75); tick(75); assert.deepEqual(ctx.arrows, [[150, 80]]); tick(140); assert.deepEqual([ctx.arrows, frame], [[[230, 80]], null]);
fullMotion = false; paint(a, "board", [199, 99], 180); paint(b, "board", [199, 99], 180); tick(180);
assert.deepEqual([ctx.arrows, ctx.labels.length, ctx.textAlign, ctx.textBaseline, frame], [[[398, 198], [398, 198]], 2, "left", "middle", null]);
for (const {box, x, y, text} of ctx.labels)
  assert.ok(box.x >= 0 && box.x + box.w <= 400 && box.y >= 0 && box.y + box.h <= 200 && x >= box.x && x + ctx.measureText(text).width < box.x + box.w && y === box.y + box.h / 2);
const [one, two] = ctx.labels.map(l => l.box); assert.ok(one.x + one.w <= two.x || two.x + two.w <= one.x || one.y + one.h <= two.y || two.y + two.h <= one.y);
fullMotion = true; paint(a, "sheet", [12, 15], 190); tick(190); assert.deepEqual(panels[1].canvas.surface.ctx.arrows, [[12, 15]]);
paint(b, "board", null, 200); tick(200); assert.ok(panels[0].canvas.surface.removed); paint(a, "sheet", [111, 55], 1500); tick(1500);
const sheetCtx = panels[1].canvas.surface.ctx; assert.deepEqual(sheetCtx.arrows, [[111, 55]]);
for (const [arrival, x] of [[1660, 150], [1930, 202], [2330, 250], [2580, 90]]) {
  paint(a, "sheet", [x, 55], arrival); tick(arrival); const start = sheetCtx.arrows[0][0]; tick(arrival + 125);
  const mid = sheetCtx.arrows[0][0]; assert.ok(mid > Math.min(start, x) && mid < Math.max(start, x));
}
paint(a, "sheet", [82, 55], 2720, true); tick(2870); assert.deepEqual([sheetCtx.arrows, frame], [[[82, 55]], null]); paint(a, "sheet", [60, 30], 4150); tick(4150);
paint(a, "sheet", [150, 30], 4310, false, true); tick(4310); paint(a, "sheet", [150, 120], 4320, true); tick(now + a.glide.ms * a.glide.split);
assert.ok(Math.hypot(sheetCtx.arrows[0][0] - 150, sheetCtx.arrows[0][1] - 30) < .001); tick(4460); assert.deepEqual(sheetCtx.arrows, [[150, 120]]);
paint(a, "sheet", [-30, 45], 4550); tick(4550); paint(a, "sheet", [-55, 40], 4780); tick(4780); assert.equal(frame, null); paint(a, "sheet", [430, 40], 5010); tick(5010); assert.ok(frame);
sheet.items = [{id: "wire"}]; globalThis.Waffle = {itemPoints: () => [[5, 5], [10, 10]], bounds: () => [5, 5, 10, 10]}; b.sel = ["wire"]; paint(b, "sheet", [12, 12], 5300); tick(5300);
const highlights = panels[1].canvas.highlights; assert.equal(highlights.ctx.strokes, 1);
paint(a, "sheet", [250, 30], 5500); tick(5500); tick(5540); tick(5580); assert.equal(highlights.ctx.strokes, 1);
panels[1].view.worldToScreen = at => [at[0] + 50, at[1]]; panels[1].view.camera = () => ({cx: -50, cy: 0, scale: 1});
overlay.refresh(); assert.deepEqual([highlights.ctx.strokes, sheetCtx.arrows.at(-1)], [2, [62, 12]]);
overlay.stop(); assert.ok(panels[1].canvas.surface.removed && highlights.removed && frame === null);
const group = Array.from({length: 12}, (_, i) => ({name: "Peer " + (i + 1), colour: 0, doc: "board", at: [2, 2]})); const crowd = WaffleCollabCursors.create(host, () => group, ["--ink"]);
crowd.refresh(); const crowdCtx = panels[0].canvas.surface.ctx; assert.equal(crowdCtx.labels.length, 12);
group.splice(0, 11); crowd.refresh(); assert.ok(crowdCtx.labels[0].box.x < 20 && crowdCtx.labels[0].box.y < 25); crowd.stop();

// Replay 125 Hz pointer input against the production sender
const timers = new Map(); let id = 0; globalThis.setTimeout = (fn, ms) => (timers.set(++id, {fn, at: now + ms}), id); globalThis.clearTimeout = key => timers.delete(key);
const advance = time => {
  for (let next; (next = [...timers].sort((x, y) => x[1].at - y[1].at)[0]) && next[1].at <= time;) { timers.delete(next[0]); now = next[1].at; next[1].fn(); } now = time;
};
now = 0; const sent = [], sender = WaffleCollabCursors.waypoints((at, end, turn) => sent.push({at, end, turn, time: now}));
for (let i = 0; i <= 250; i++) { advance(i * 8); sender.move(i <= 125 ? [2 * i, 0] : [250, 2 * (i - 125)]); } advance(2300);
assert.ok(sent.length <= 10 && sent.some(p => Math.hypot(p.at[0] - 250, p.at[1]) < 18));
assert.deepEqual([sent[0].at, sent.at(-1), timers.size], [[0, 0], {at: [250, 250], time: 2100, end: true, turn: false}, 0]);
sender.move([251, 251]); sender.reset(); advance(3000); assert.deepEqual(sent.at(-1).at, [250, 250]);
for (const [t, at] of [[0, [0, 0]], [15, [45, 0]], [30, [90, 0]], [45, [90, 40]], [60, [90, 80]]]) { advance(3000 + t); sender.move(at); } advance(3200);
assert.deepEqual(sent.slice(-3).map(p => [p.at, p.turn, p.end]), [[[0, 0], false, false], [[90, 0], true, false], [[90, 80], false, true]]);

// Rotated camera selection boxes: project all 4 corners and invalidate cache on rotation change.
{
  const rotBoard = {id: "rot", items: [{id: "rect1"}]};
  let rotAngle = Math.PI / 4;
  const rotPane = pane("rot", 1, {
    camera: () => ({cx: 0, cy: 0, scale: 1, flipped: false, rotation: rotAngle}),
    worldToScreen: ([wx, wy]) => {
      const c = Math.cos(rotAngle), s = Math.sin(rotAngle);
      return [100 + wx * c - wy * s, 100 + wx * s + wy * c];
    }
  });
  const rotHost = {...host, panes: () => [rotPane], docById: () => rotBoard};
  globalThis.Waffle = {itemPoints: () => [[0, 0], [40, 0], [40, 20], [0, 20]], bounds: () => [0, 0, 40, 20]};
  const realDateNow = Date.now;
  let wallMs = 1_700_000_000_000;
  Date.now = () => wallMs;
  try {
    const peer = {name: "Rot", colour: 0, doc: "rot", sel: ["rect1"], lock: ["rect1"], lockAt: wallMs};
    const rotOverlay = WaffleCollabCursors.create(rotHost, () => [peer], ["--ink"]);
    rotOverlay.refresh();
    const hctx = rotPane.canvas.highlights.ctx;
    assert.equal(hctx.strokes, 1);
    const rect = hctx.rects.at(-1);
    const s2 = Math.SQRT1_2;
    const wantMinX = 100 - 20 * s2 - 4, wantMaxX = 100 + 40 * s2 + 4;
    const wantMinY = 100 - 4, wantMaxY = 100 + 60 * s2 + 4;
    assert.ok(Math.abs(rect.x - wantMinX) < 1e-6, "rotated minX encloses all 4 corners");
    assert.ok(Math.abs((rect.x + rect.w) - wantMaxX) < 1e-6, "rotated maxX encloses all 4 corners");
    assert.ok(Math.abs(rect.y - wantMinY) < 1e-6, "rotated minY encloses all 4 corners");
    assert.ok(Math.abs((rect.y + rect.h) - wantMaxY) < 1e-6, "rotated maxY encloses all 4 corners");
    assert.deepEqual(rect.dash, [], "fresh soft lock renders with solid stroke");
    rotAngle = Math.PI / 2;
    rotOverlay.refresh();
    assert.equal(hctx.strokes, 2, "rotation change redraws selection overlay");
    wallMs += 10000;
    rotOverlay.refresh();
    assert.equal(hctx.strokes, 3, "expired soft lock triggers redraw");
    assert.deepEqual(hctx.rects.at(-1).dash, [5, 3], "expired soft lock no longer draws solid lock stroke");
    rotOverlay.stop();
  } finally {
    Date.now = realDateNow;
  }
}

// M10: Power visibility vs idle — idle() === true with visible() === true still renders remote cursors;
// visible() === false pauses rendering until visible() === true again.
{
  const prevPower = globalThis.WafflePower;
  let isIdle = true, isVisible = true, onPowerChange = null;
  globalThis.WafflePower = {
    idle: () => isIdle,
    visible: () => isVisible,
    onChange(fn) { onPowerChange = fn; return () => { onPowerChange = null; }; }
  };
  try {
    const pPane = pane("board", 1), pHost = {...host, panes: () => [pPane]};
    const peer = {name: "Watch", colour: 0};
    const visOverlay = WaffleCollabCursors.create(pHost, () => [peer], ["--ink"]);
    now = 6000;
    visOverlay.sample(peer, "board", [30, 40]);
    assert.ok(frame, "idle() === true with visible() === true still schedules cursor frame");
    tick(6000);
    assert.deepEqual(pPane.canvas.surface.ctx.arrows, [[30, 40]], "idle viewer still renders remote cursors while visible");
    // Hide tab/window: pauses scheduling and cancels in-flight frame.
    now = 6050;
    visOverlay.sample(peer, "board", [60, 40]);
    assert.ok(frame);
    isVisible = false;
    onPowerChange?.({idle: isIdle, visible: isVisible});
    assert.equal(frame, null, "visible() === false cancels pending cursor frame");
    now = 6100;
    visOverlay.sample(peer, "board", [90, 40]);
    assert.equal(frame, null, "visible() === false does not schedule frames");
    // Visible again (still idle): resumes rendering remote cursors.
    isVisible = true;
    onPowerChange?.({idle: isIdle, visible: isVisible});
    assert.ok(frame, "returning to visible() === true while idle schedules cursor redraw");
    tick(6300);
    assert.deepEqual(pPane.canvas.surface.ctx.arrows, [[90, 40]], "cursor renders immediately once visible again");
    visOverlay.stop();
  } finally {
    globalThis.WafflePower = prevPower;
  }
}
console.log("collab-cursors: ok");
