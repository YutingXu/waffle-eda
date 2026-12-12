"use strict";
// Central canvas cursor ownership (#361): ensures editor.js owns all workspace canvas.style.cursor
// writes through layered per-canvas slots (gesture > mode > hover > tool) and feature modules
// (pcb-draw, panel-ui, lasso, review-annotate) use host.setCursor / host.clearCursor exclusively.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.resolve(__dirname, "../..");

// 1. Static single-owner guarantee: only editor.js applyCanvasCursor writes canvas.style.cursor.
for (const rel of [
  "app/packages/pcb-editing/pcb-draw.js",
  "app/packages/panelize/panel-ui.js",
  "app/packages/editor-tools/lasso.js",
  "app/packages/review/review-annotate.js"
]) {
  const src = fs.readFileSync(path.join(root, rel), "utf8");
  assert.equal(/\.style\.cursor\b/.test(src), false, rel + " must route cursors through host.setCursor/clearCursor");
}
{
  const editorSrc = fs.readFileSync(path.join(root, "app/shell/workbench/editor.js"), "utf8");
  const matches = editorSrc.match(/\.style\.cursor\b/g) || [];
  assert.ok(matches.length >= 1 && matches.length <= 2, "editor.js only checks and writes c.style.cursor inside applyCanvasCursor");
}

// 2. Runtime verification of Lasso using host.setCursor / host.clearCursor with layered cursor slots.
require("../../app/kernel/model/model.js");
require("../../app/shared/geometry-graphics/geometry.js");
require("../../app/packages/editor-tools/lasso.js");

function makeCursorHost() {
  const panes = [{canvas: {style: {cursor: ""}}, active: true}, {canvas: {style: {cursor: ""}}, active: false}];
  let tool = "select", space = false, seq = 0;
  const slotsMap = new WeakMap(), RANK = {tool: 1, hover: 2, mode: 3, gesture: 4};
  const base = () => (tool === "pan" || space) ? "var(--ui-cursor-pan)" : tool === "select" ? "default" : "crosshair";
  const apply = c => {
    let best = null, rank = 0;
    const slots = slotsMap.get(c), panOverride = tool === "pan" || space;
    if (slots) for (const s of slots.values()) {
      if (panOverride && s.layer !== "gesture") continue;
      const r = RANK[s.layer] || 0;
      if (r > rank || (r === rank && s.seq > (best?.seq || 0))) { rank = r; best = s; }
    }
    c.style.cursor = best ? best.value : base();
  };
  const sync = () => panes.forEach(p => apply(p.canvas));
  const setCursor = (owner, value, {canvas = panes[0].canvas, layer = "hover"} = {}) => {
    for (const p of panes) if (p.canvas !== canvas) {
      const o = slotsMap.get(p.canvas);
      if (o?.delete(owner)) { if (!o.size) slotsMap.delete(p.canvas); apply(p.canvas); }
    }
    let slots = slotsMap.get(canvas);
    if (value) { if (!slots) slotsMap.set(canvas, slots = new Map()); slots.set(owner, {layer, value, seq: ++seq}); }
    else if (slots) { slots.delete(owner); if (!slots.size) slotsMap.delete(canvas); }
    apply(canvas);
  };
  const clearCursor = (owner, c = null) => {
    if (c) { setCursor(owner, "", {canvas: c}); return; }
    for (const p of panes) {
      const o = slotsMap.get(p.canvas);
      if (o?.delete(owner)) { if (!o.size) slotsMap.delete(p.canvas); apply(p.canvas); }
    }
  };
  sync();
  return {
    panes: () => panes,
    canvas: () => panes.find(p => p.active).canvas,
    setTool: t => { tool = t; sync(); },
    setSpace: s => { space = s; sync(); },
    setCursor, clearCursor,
    currentId: () => "d1", doc: () => ({kind: "pcb", items: []}), defs: () => new Map(),
    view: () => ({scale: () => 1}), selectable: () => true, selection: () => [],
    select() {}, info() {}, redraw() {}, registerAction() {}, addRenderer() {}, on() {}
  };
}

const H = makeCursorHost();
const [c0, c1] = H.panes().map(p => p.canvas);
assert.equal(c0.style.cursor, "default");
assert.equal(c1.style.cursor, "default");

// Select-mode hover from pcb-draw survives editor-hover clearing, yields to meander grip and Pan.
H.setCursor("pcb-draw", "move", {canvas: c0, layer: "hover"});
assert.equal(c0.style.cursor, "move");
H.setCursor("editor-hover", "", {canvas: c0, layer: "hover"});
assert.equal(c0.style.cursor, "move", "clearing editor-hover does not clobber pcb-draw");
H.setCursor("editor-hover", "ew-resize", {canvas: c0, layer: "hover"});
assert.equal(c0.style.cursor, "ew-resize", "later hover grip takes precedence");
H.setCursor("editor-hover", "", {canvas: c0, layer: "hover"});
assert.equal(c0.style.cursor, "move", "clearing editor-hover restores pcb-draw handle");

// Pan tool and Space-pan override hover and mode slots while gestures still win.
H.setTool("pan");
assert.equal(c0.style.cursor, "var(--ui-cursor-pan)");
H.setCursor("editor-gesture", "var(--ui-cursor-panning)", {canvas: c0, layer: "gesture"});
assert.equal(c0.style.cursor, "var(--ui-cursor-panning)");
H.clearCursor("editor-gesture");
assert.equal(c0.style.cursor, "var(--ui-cursor-pan)");
H.setTool("select");
assert.equal(c0.style.cursor, "move");
H.setSpace(true);
assert.equal(c0.style.cursor, "var(--ui-cursor-pan)");
H.setSpace(false);
assert.equal(c0.style.cursor, "move");

// Split-view safety: moving an owner to another pane automatically clears the previous pane.
H.setCursor("pcb-draw", "copy", {canvas: c1, layer: "hover"});
assert.equal(c0.style.cursor, "default");
assert.equal(c1.style.cursor, "copy");
H.clearCursor("pcb-draw");
assert.equal(c1.style.cursor, "default");

// Lasso start/stop restores underlying tool cursor across all panes without wiping them to "".
const oldAdd = globalThis.addEventListener;
globalThis.addEventListener = () => {};
try {
  WaffleLasso.attach(H);
  H.setTool("pan");
  assert.equal(c0.style.cursor, "var(--ui-cursor-pan)");
  assert.equal(c1.style.cursor, "var(--ui-cursor-pan)");
  H.setTool("select");
  WaffleLasso.start();
  assert.equal(c0.style.cursor, "crosshair");
  assert.equal(c1.style.cursor, "default");
  H.setTool("pan");
  WaffleLasso.cancel();
  assert.equal(c0.style.cursor, "var(--ui-cursor-pan)", "lasso stop restores active pan cursor");
  assert.equal(c1.style.cursor, "var(--ui-cursor-pan)", "lasso stop does not wipe sibling pane");
} finally {
  globalThis.addEventListener = oldAdd;
}

console.log("PASS central canvas cursor ownership (#361)");
