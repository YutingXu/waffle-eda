"use strict";
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/transactions/undo-store.js");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal;
const makeWire = (id, points) => ({id, kind: "wire", points});
const apply = (wire, start, end, anchors, options) => A.wireStretch(wire, anchors, options).apply(start, end);

{
  const original = [[0, 0], [0, 5], [2, 5], [4, 5], [4, 9]];
  const wire = makeWire("bent", A.clone(original));
  const view = A.wireStretch(wire, [[0, 3]]);
  assert.deepEqual(view.apply([3, -1]), [[3, -1], [3, 3], [0, 3], ...original.slice(1)], "the stationary tap and every authored vertex survive stretching");
  assert.deepEqual(view.apply(), original, "return in the same gesture resets the whole path");
  view.apply([3, -1]);
  assert.deepEqual(apply(wire, [0, 0], null, [[0, 3]]), original, "return in a new gesture removes only generated lead geometry");
  apply(wire, [3, -1]);
  apply(wire, [-2, 2], [7, 9]);
  assert.deepEqual(apply(wire, [0, 0], [4, 9]), original, "moving either end keeps the same authored route as a reference");
}

{
  const original = [[0, 0], [10, 0]], wire = makeWire("straight", A.clone(original));
  assert.deepEqual(apply(wire, [0, 2], [10, 2]), [[0, 2], [10, 2]], "an unconstrained span follows its endpoints together");
  assert.deepEqual(apply(wire, [0, 0], [10, 0]), original);
  assert.deepEqual(apply(wire, [0, 2], [10, -2], [[3, 0], [7, 0]]), [[0, 2], [3, 2], [3, 0], [7, 0], [7, -2], [10, -2]], "stationary taps hold both sides of a stretched span");
  assert.deepEqual(apply(wire, [0, 0], [10, 0], [[3, 0], [7, 0]]), original);
}

{
  const wire = makeWire("manual", [[0, 0], [0, 4]]);
  apply(wire, [3, 0]);
  wire.points[1][1] = 5;
  assert.deepEqual(apply(wire, [0, 0]), [[0, 0], [0, 5], [3, 5], [0, 4]], "editing a vertex in place sets a new authored path");
  const equalShape = makeWire("redrawn", [[0, 0], [0, 4]]);
  apply(equalShape, [3, 0]);
  equalShape.points = A.clone(equalShape.points);
  assert.deepEqual(apply(equalShape, [0, 0]), [[0, 0], [0, 4], [3, 4], [0, 4]], "a manually redrawn bend with the same coordinates is authored");
  const tapped = makeWire("new-tap", [[0, 0], [0, 4]]);
  apply(tapped, [3, 0]);
  assert.deepEqual(apply(tapped, [0, 0], null, [[3, 2]]), [[0, 0], [0, 2], [3, 2], [3, 4], [0, 4]], "a new tap on a stretched lead becomes a stationary anchor");
}

{
  const p = A.project("Transient routes"), doc = p.documents[0];
  const original = [[0, 0], [0, 5], [4, 5]], wire = makeWire("moving", A.clone(original));
  const other = makeWire("unrelated", [[5, 8], [8, 8]]);
  doc.items = [wire, other];
  const history = [], future = [], commit = (fn, affected) => {
    const before = U.mark(p);
    fn();
    J.record(p, {doc, items: affected});
    U.checkpoint(history, future, before);
  };
  const jump = delta => U.jump(history, future, U.mark(p), delta);
  commit(() => apply(wire, [3, 0]), [wire]);
  const away = A.clone(wire.points);
  assert.equal(A.wireStretchState(A.clone(wire)), undefined, "save/reopen or copy does not carry transient provenance");
  assert.equal(A.wireStretchState({...wire}), undefined, "an item copy sharing the original array also starts fresh");
  jump(-1);
  assert.deepEqual(wire.points, original);
  jump(1);
  assert.deepEqual(wire.points, away);
  commit(() => { other.points[1][1] = 9; }, [other]);
  commit(() => apply(wire, [0, 0]), [wire]);
  assert.deepEqual(wire.points, original, "undo/redo and an unrelated edit leave this wire's automatic lead reversible");
  assert.deepEqual(other.points.at(-1), [8, 9]);
  jump(-1);
  commit(() => { wire.points[1][1] = 6; }, [wire]);
  jump(-1);
  assert.deepEqual(wire.points, away);
  const tip = U.branches().at(-1)?.trees.at(-1);
  assert.ok(tip);
  U.adopt(history, future, U.mark(p), tip);
  assert.deepEqual(wire.points, original, "switching branches replays the same authored geometry");
  jump(-1);
  assert.deepEqual(wire.points, away);
  commit(() => { doc.items.shift(); }, [wire]);
  jump(-1);
  assert.equal(doc.items[0], wire);
  assert.deepEqual(apply(wire, [0, 0]), original, "undoing deletion restores the automatic lead state alongside its wire");
  U.reset();
}

{
  const origin = [0, 0], wire = makeWire("spur", [origin, origin]);
  assert.deepEqual(apply(wire, null, [3, 4], [origin], {spur:true}), [[0, 0], [0, 4], [3, 4]]);
  assert.equal(A.wireStretch(wire, [origin]).spur, true);
  assert.deepEqual(apply(wire, null, origin, [origin]), [origin, origin]);
  assert.equal(A.wireStretch(A.clone(wire)).spur, false);
}

{
  // Stretching a wire across a stationary net label that sits on a stationary bridging wire
  // (e.g. moving R40 right past ACC_INT2, committing, then dragging back left) must return cleanly.
  const horiz = makeWire("horiz", [[0, 0], [7, 0]]);
  const vert = makeWire("vert", [[4, 0], [4, 4]]);
  const netLabel = {id: "acc-int2", kind: "netlabel", text: "ACC_INT2", x: 7, y: 0};
  const part = {id: "r40", kind: "part", def: "R", x: 4, y: 6};
  const defs = new Map([["R", {symbol: {pins: [{x: 0, y: -2, name: "1"}]}}]]);
  const doc = {kind: "schematic", items: [horiz, vert, netLabel, part]};
  const selected = new Set([part.id]);
  const movePart = dx => {
    const startPins = A.pins(part, defs.get(part.def), "schematic").map(p => p.at);
    const att = A.schematicAttachments(doc, defs, startPins, selected);
    part.x += dx;
    att.apply(at => [at[0] + dx, at[1]]);
    att.finish();
  };
  movePart(5);
  assert.deepEqual(vert.points, [[4, 0], [9, 0], [9, 4]]);
  movePart(-3);
  assert.deepEqual(vert.points, [[4, 0], [6, 0], [6, 4]], "moving partway back left leaves no stub past ACC_INT2");
  movePart(-2);
  assert.deepEqual(vert.points, [[4, 0], [4, 4]], "returning across a bridged net label collapses the temporary lead");
  movePart(5);
  movePart(-7);
  assert.deepEqual(vert.points, [[4, 0], [2, 0], [2, 4]], "moving left past origin leaves no stub to the right");
  movePart(2);
  assert.deepEqual(vert.points, [[4, 0], [4, 4]]);

  // Moving (routed) wires in the same drag must not act as stationary bridges and orphan a new tap.
  const wA = makeWire("wA", [[0, 0], [0, 4]]), wB = makeWire("wB", [[8, 0], [8, -4]]);
  const tap = {id: "tap", kind: "netlabel", text: "TAP", x: 4, y: 0};
  const p1 = {id: "p1", kind: "part", def: "P", x: 0, y: 4};
  const p2 = {id: "p2", kind: "part", def: "P", x: 8, y: -4};
  const pDefs = new Map([["P", {symbol: {pins: [{x: 0, y: 0, name: "1"}]}}]]);
  const pDoc = {kind: "schematic", items: [wA, wB, tap, p1, p2]};
  const dragBoth = (dx1, dx2) => {
    const sel = new Set([p1.id, p2.id]);
    const pins1 = A.pins(p1, pDefs.get("P"), "schematic").map(p => p.at);
    const pins2 = A.pins(p2, pDefs.get("P"), "schematic").map(p => p.at);
    const att = A.schematicAttachments(pDoc, pDefs, [...pins1, ...pins2], sel);
    p1.x += dx1; p2.x += dx2;
    att.apply(at => at[1] > 0 ? [at[0] + dx1, at[1]] : [at[0] + dx2, at[1]]);
    att.finish();
  };
  dragBoth(8, -8);
  dragBoth(-8, 8);
  assert.ok(wA.points.some((b, i) => i && Math.min(wA.points[i - 1][0], b[0]) <= 4 && Math.max(wA.points[i - 1][0], b[0]) >= 4 && b[1] === 0),
    "routed sibling wires must not bridge away an unbridged stationary tap");

  // Split collinear bridging wires, stationary L-bridge, spur collapse, and empty-points wire resilience.
  const h1 = makeWire("h1", [[0, 0], [5, 0]]), h2 = makeWire("h2", [[5, 0], [7, 0]]);
  const drop = makeWire("drop", [[4, 0], [4, 4]]), empty = makeWire("empty", []);
  const sPart = {id: "sp", kind: "part", def: "R", x: 4, y: 6};
  const sDoc = {kind: "schematic", items: [h1, h2, drop, empty, {id: "l2", kind: "netlabel", text: "N", x: 7, y: 0}, sPart]};
  const moveS = dx => {
    const pins = A.pins(sPart, defs.get("R"), "schematic").map(p => p.at);
    const att = A.schematicAttachments(sDoc, defs, pins, new Set([sPart.id]));
    sPart.x += dx; att.apply(at => [at[0] + dx, at[1]]); att.finish();
  };
  moveS(5); moveS(-5);
  assert.deepEqual(drop.points, [[4, 0], [4, 4]], "split collinear bridge wires and empty wires collapse cleanly");

  const lBridge = makeWire("lb", [[4, 0], [4, 2], [7, 2], [7, 0]]);
  const lDrop = makeWire("ld", [[4, 0], [4, 4]]), lPart = {id: "lp", kind: "part", def: "R", x: 4, y: 6};
  const lDoc = {kind: "schematic", items: [lBridge, lDrop, {id: "ll", kind: "netlabel", text: "N", x: 7, y: 0}, lPart]};
  const moveL = dx => {
    const pins = A.pins(lPart, defs.get("R"), "schematic").map(p => p.at);
    const att = A.schematicAttachments(lDoc, defs, pins, new Set([lPart.id]));
    lPart.x += dx; att.apply(at => [at[0] + dx, at[1]]); att.finish();
  };
  moveL(5); moveL(-5);
  assert.deepEqual(lDrop.points, [[4, 0], [4, 4]], "stationary L-bridge collapses cleanly");

  // Branch without a created spur wire must not crash in finish(); real authored wires are preserved on collapse.
  const bHoriz = makeWire("bh", [[0, 0], [10, 0]]), bPart = {id: "bp", kind: "part", def: "R", x: 4, y: 2};
  const bDoc = {kind: "schematic", items: [bHoriz, bPart]};
  const bAtt = A.schematicAttachments(bDoc, defs, A.pins(bPart, defs.get("R"), "schematic").map(p => p.at), new Set([bPart.id]));
  bPart.x += 2; bAtt.apply(at => [at[0] + 2, at[1]]);
  assert.equal(bAtt.finish(), false, "branch sliding along its bus creates no spur and does not throw");

  // transformPart with explicit wires (wireTaps path) shares bridged-stop filtering and keeps sibling T-taps.
  const tHoriz = makeWire("th", [[0, 0], [7, 0]]), tVert = makeWire("tv", [[4, 0], [4, 4]]);
  const tPart = {id: "tp", kind: "part", def: "R", x: 4, y: 6};
  const tDoc = {kind: "schematic", items: [tHoriz, tVert, {id: "tl", kind: "netlabel", text: "ACC", x: 7, y: 0}, tPart]};
  A.transformPart(tDoc, tPart, defs.get("R"), {x: 9}, [tVert], {defs});
  assert.deepEqual(tVert.points, [[4, 0], [9, 0], [9, 4]]);
  A.transformPart(tDoc, tPart, defs.get("R"), {x: 4}, [tVert], {defs});
  assert.deepEqual(tVert.points, [[4, 0], [4, 4]], "wireTaps path shares bridged-stop filtering");

  const s1 = makeWire("s1", [[0, 0], [10, 0]]), s2 = makeWire("s2", [[4, 0], [4, 4]]);
  const sDefs = new Map([["D2", {symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 4, y: 4}]}}]]);
  const sDual = {id: "sd", kind: "part", def: "D2", x: 0, y: 0};
  const sTdoc = {kind: "schematic", items: [s1, s2, sDual]};
  A.transformPart(sTdoc, sDual, sDefs.get("D2"), {y: 2}, [s1, s2], {defs: sDefs});
  const sByW = A.connectivity(sTdoc, sDefs).byWire;
  assert.equal(sByW.get("s1"), sByW.get("s2"), "transformPart with explicit sibling wires preserves their T-tap");

  // Altium 3-step schematic grid cycle (10, 50, 100 mil = 0.254, 1.27, 2.54 mm) in both mm and mil.
  assert.deepEqual(A.units.presets("mm", "schematic"), [0.254, 1.27, 2.54]);
  assert.deepEqual(A.units.presets("mil", "schematic"), [0.254, 1.27, 2.54]);
}

console.log("PASS reversible schematic wire stretching, authored vertices and taps, manual edits, and existing undo history");
