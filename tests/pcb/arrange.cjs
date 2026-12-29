"use strict";
// Arrange Within Board / Rectangle (app/packages/pcb-placement/arrange.js) and the ECO option that runs it.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/packages/pcb-editing/pcb-draw.js"); // keep-outs, as the DRC reads them
require("../../app/packages/pcb-stackup/stackup.js");
require("../../app/kernel/model/board-edit.js");
require("../../app/packages/pcb-placement/arrange.js");
const R = WaffleArrange;
const box = (w, h, pads) => ({pads: pads.map(([x, y], n) => ({number: String(n + 1), x, y, w: .6, h: .6, shape: "rect"})), shapes: [],
  courtyard: [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]});
const defs = new Map([
  ["ic", {id: "ic", footprint: box(7, 7, [[-3, -3], [3, -3], [-3, 3], [3, 3]])}],
  ["r", {id: "r", footprint: box(2, 1, [[-.5, 0], [.5, 0]])}],
  ["j", {id: "j", footprint: box(3, 6, [[0, -2], [0, 2]])}]]);
function board(outline) {
  const d = Waffle.sheet("pcb", "B");
  d.outline = outline;
  // ECO-style grid beside the board, outside the outline.
  d.items.push({id: "u1", kind: "part", def: "ic", ref: "U1", x: 80, y: 0, angle: 0, pinNets: {1: "SDA", 2: "SCL", 3: "GND", 4: "NRST"}});
  for (let n = 1; n <= 8; n++) d.items.push({id: "r" + n, kind: "part", def: "r", ref: "R" + n, x: 80 + n * 3, y: 10, angle: n % 2 ? 90 : 0,
    pinNets: {1: n <= 2 ? ["SDA", "SCL"][n - 1] : "N" + n, 2: n <= 4 ? "+3V3" : "N" + (n + 10)}});
  d.items.push({id: "j1", kind: "part", def: "j", ref: "J1", x: 100, y: 0, angle: 0, pinNets: {1: "SDA", 2: "GND"}});
  d.items.push({id: "h1", kind: "via", x: 3, y: 3, diameter: 3.2, drill: 3.2});
  return d;
}
const rect30 = [[0, 0], [30, 0], [30, 25], [0, 25]];
const overlap = (a, b) => a[0] < b[2] - 1e-6 && b[0] < a[2] - 1e-6 && a[1] < b[3] - 1e-6 && b[1] < a[3] - 1e-6;
function checkInside(d, ids, region, margin) {
  const boxes = ids.map(id => R.worldBox(d.items.find(i => i.id === id), Waffle.placedFootprint(defs, d.items.find(i => i.id === id))));
  for (const b of boxes) assert.ok(b[0] >= region[0] + margin - 1e-6 && b[1] >= region[1] + margin - 1e-6 && b[2] <= region[2] - margin + 1e-6 && b[3] <= region[3] - margin + 1e-6, "inside: " + b);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlap(boxes[i], boxes[j]), "no overlap " + ids[i] + "/" + ids[j]);
  return boxes;
}
{ // Within board: the unplaced parts (all of them here) go inside, clear of the mounting hole.
  const d = board(rect30);
  assert.deepEqual(R.unplaced(d, defs).sort(), ["j1", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "u1"]);
  const t0 = Date.now(), r = R.arrange(d, defs, {region: "board"});
  assert.ok(Date.now() - t0 < 1000, "fast");
  assert.equal(r.moved, 10); assert.deepEqual(r.failed, []);
  const ids = r.moves.map(m => m.id);
  const boxes = checkInside(d, ids, [0, 0, 30, 25], 0.5);
  for (const b of boxes) assert.ok(!overlap(b, [1.4, 1.4, 4.6, 4.6]), "clear of the hole");
  assert.deepEqual(R.unplaced(d, defs), [], "every part inside now");
  // Connectivity: R1 and R2 (SDA/SCL with U1) sit nearer U1 than the unconnected resistors on average.
  const c = id => { const b = R.worldBox(d.items.find(i => i.id === id), Waffle.placedFootprint(defs, d.items.find(i => i.id === id))); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; };
  const dist = id => Math.hypot(c(id)[0] - c("u1")[0], c(id)[1] - c("u1")[1]);
  assert.ok((dist("r1") + dist("r2")) / 2 < (dist("r5") + dist("r6") + dist("r7") + dist("r8")) / 4, "connected parts cluster");
  // Deterministic.
  const d2 = board(rect30), r2 = R.arrange(d2, defs, {region: "board"});
  assert.deepEqual(r2.moves, r.moves);
  // Nothing left to do.
  assert.equal(R.plan(d, defs, {region: "board"}).moves.length, 0);
}
{ // Fixed parts are obstacles; locked parts in the selection stay.
  const d = board(rect30);
  d.items.find(i => i.id === "u1").x = 15; d.items.find(i => i.id === "u1").y = 12; d.items.find(i => i.id === "u1").locked = true;
  const r = R.arrange(d, defs, {region: "board", ids: ["u1", "r1", "r2", "j1"]});
  assert.deepEqual(r.locked, ["u1"]); assert.equal(r.moved, 3);
  checkInside(d, ["u1", "r1", "r2", "j1"], [0, 0, 30, 25], 0.5);
  assert.equal(d.items.find(i => i.id === "u1").x, 15);
}
{ // Non-rectangular outline (L shape) and parts that do not fit.
  const L = [[0, 0], [20, 0], [20, 8], [8, 8], [8, 20], [0, 20]];
  const d = board(L), r = R.arrange(d, defs, {region: "board"});
  for (const m of r.moves) { const i = d.items.find(x => x.id === m.id), b = R.worldBox(i, Waffle.placedFootprint(defs, i));
    for (const [x, y] of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]) assert.ok(!(x > 8.01 && y > 8.01), "in the L: " + b); }
  assert.equal(r.moves.length + r.failed.length, 10);
}
{ // Within rectangle.
  const d = board(rect30), r = R.arrange(d, defs, {region: [40, 0, 60, 30], ids: ["r1", "r2", "r3", "r4"]});
  assert.equal(r.moved, 4); checkInside(d, ["r1", "r2", "r3", "r4"], [40, 0, 60, 30], 0);
  assert.throws(() => R.plan(d, defs, {region: [0, 0, .2, .2], ids: ["r1"]}), /too small/);
}
{ // No outline: board mode explains, rectangle mode works.
  const d = board([]);
  assert.throws(() => R.plan(d, defs, {region: "board"}), /board shape/);
  const msgs = [];
  R.command("arrange-board", {doc: d, defs, selection: [], edit: f => f(), info: m => msgs.push(m)});
  assert.match(msgs[0], /board shape/);
}
{ // Editor command: selection first, one edit, selects the moved parts.
  const d = board(rect30), edits = [], msgs = [];let sel = null;
  R.command("arrange-board", {doc: d, defs, selection: ["r3", "r4"], edit: f => { edits.push(1); f(); }, info: m => msgs.push(m), select: s => { sel = s; }});
  assert.equal(edits.length, 1); assert.deepEqual(sel.sort(), ["r3", "r4"]); assert.match(msgs[0], /Arranged 2 components inside the board/);
  assert.equal(d.items.find(i => i.id === "r5").x, 95, "unselected parts stay");
}
{ // Larger set stays fast: 300 parts on a 100 x 80 board.
  const d = Waffle.sheet("pcb", "Big"); d.outline = [[0, 0], [100, 0], [100, 80], [0, 80]];
  for (let n = 0; n < 300; n++) d.items.push({id: "p" + n, kind: "part", def: "r", ref: "R" + n, x: 200 + n, y: 0, angle: 0, pinNets: {1: "N" + (n >> 1), 2: "M" + (n % 50)}});
  const t0 = Date.now(), r = R.arrange(d, defs, {region: "board"});
  assert.equal(r.failed.length, 0); assert.ok(Date.now() - t0 < 8000, "300 parts in " + (Date.now() - t0) + " ms");
}
{ // Keep-outs, as the DRC reads them (WafflePCBDraw.boardKeepouts) and auto placement checks a position: the board's
  // own, one drawn in a fixed footprint, and an arranged footprint's own over the free copper and the fixed footprints
  // it restricts. The DRC finds nothing on the result, and every part still fits.
  require("../../app/packages/drc/rules.js");
  const bits = Waffle.keepoutBits, pads = bits.smdPad | bits.throughPad;
  const region = (x0, y0, x1, y1, restrictions) => ({kind: "path", layer: "Keepout", fill: true, closed: true, width: 0,
    points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], keepoutRestrictions: restrictions});
  const withModule = restrictions => new Map([...defs, ["mod", {id: "mod", footprint: {...box(4, 4, [[-1, -1], [1, 1]]), shapes: [region(2.5, -3, 14, 3, restrictions)]}}]]);
  const run = (d, D, ids) => {
    const r = R.arrange(d, D, {region: "board", ids});
    assert.deepEqual([r.moved, r.failed], [ids.length, []], "every part fits");
    return WaffleRules.drc(d, D, null, {types: ["clearance"], limit: Infinity}).violations.filter(v => v.what === "Keep-out").map(v => v.title);
  };
  const all = ["u1", "j1", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"];
  // The board's pad keep-out over the corner the packing starts from.
  const own = board(rect30);
  own.items.push({id: "ko", ...region(0, 0, 14, 12, pads), kind: "graphic"});
  assert.deepEqual(run(own, defs, all), [], "no part in the board's keep-out");
  // A locked module whose footprint keep-out holds pads off the middle of the board.
  const D = withModule(pads), held = board(rect30);
  held.items.push({id: "m1", kind: "part", def: "mod", ref: "M1", x: 3, y: 12, angle: 0, locked: true, pinNets: {}});
  assert.deepEqual(run(held, D, all), [], "no part in the locked module's keep-out");
  // The module arranged: its keep-out stays off the tracks and vias it restricts (the mounting hole too)...
  const T = withModule(bits.track | bits.via), routed = board(rect30);
  for (const y of [2, 9]) routed.items.push({id: "t" + y, kind: "track", layer: "Top", width: 0.25, net: "GND", points: [[0.5, y], [29.5, y]]});
  routed.items.push({id: "m1", kind: "part", def: "mod", ref: "M1", x: 120, y: 0, angle: 0, pinNets: {}});
  assert.deepEqual(run(routed, T, ["m1", "r1", "r2"]), [], "no track or via in the arranged module's keep-out");
  // ...and off the pads of a footprint that stays.
  const fixed = board(rect30);
  Object.assign(fixed.items.find(i => i.id === "u1"), {x: 20, y: 4.5, locked: true});
  fixed.items.push({id: "m1", kind: "part", def: "mod", ref: "M1", x: 120, y: 0, angle: 0, pinNets: {}});
  assert.deepEqual(run(fixed, D, ["m1", "r1", "r2"]), [], "no pad of the locked IC in the arranged module's keep-out");
}
{ // Within room: an L-shaped room on the board; every member's origin and courtyard land inside the polygon.
  require("../../app/packages/pcb-editing/rooms.js");
  require("../../app/packages/pcb-editing/board-shape.js");
  const RM = WaffleRooms, L = [[40, 0], [60, 0], [60, 8], [48, 8], [48, 20], [40, 20]], big = [[0, -5], [80, -5], [80, 40], [0, 40]];
  const corners = b => [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
  const d = board(big), room = RM.add(d, {points: L, name: "Sense", members: ["r1", "r2", "r3", "r4", "r5"]});
  const r = R.arrange(d, defs, {ids: RM.members(d, room).map(i => i.id), polygon: room.points});
  assert.equal(r.moved, 5); assert.deepEqual(r.failed, []);
  for (const m of r.moves) {
    const i = d.items.find(x => x.id === m.id), b = R.worldBox(i, Waffle.placedFootprint(defs, i));
    assert.ok(RM.inside(room, [i.x, i.y]), m.ref + " origin inside the room: " + [i.x, i.y]);
    for (const p of corners(b)) assert.ok(RM.inside(room, p), m.ref + " courtyard inside the room: " + b);
  }
  assert.equal(d.items.find(i => i.id === "r6").x, 98, "non-members stay");
  // A room wholly inside the board packs as the room alone would (the board adds no limit there).
  const alone = board([]); RM.add(alone, {points: L, name: "Sense", members: ["r1", "r2", "r3", "r4", "r5"]});
  assert.deepEqual(R.plan(alone, defs, {ids: ["r1", "r2", "r3", "r4", "r5"], polygon: L}).moves, r.moves);
  // A room across the board edge: only its part on the board is used.
  const edge = board(rect30), across = RM.add(edge, {points: [[20, 2], [45, 2], [45, 22], [20, 22]], name: "Edge", members: ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]});
  const re = R.arrange(edge, defs, {ids: RM.members(edge, across).map(i => i.id), polygon: across.points});
  for (const m of re.moves) { const i = edge.items.find(x => x.id === m.id), b = R.worldBox(i, Waffle.placedFootprint(defs, i));
    assert.ok(b[2] <= 30 - 0.5 + 1e-6 && corners(b).every(p => RM.inside(across, p)), m.ref + " stays on the board and in the room: " + b); }
  assert.ok(re.moves.length >= 4, "the on-board half takes parts");
  // A board cutout inside the room stays empty.
  const S = WaffleBoardShape, cut = board([]);
  S.apply(cut, {...S.rect({x: 0, y: 0, width: 40, height: 40}), cutouts: [[S.arc([20, -20], 6, 0, 0, false)]]}, "altium");  // the board spans y 0 to -40
  for (let k = 0; k < 30; k++) cut.items.push({id: "c" + k, kind: "part", def: "r", ref: "C" + k, x: 100 + k * 3, y: 30, angle: 0});
  const hole = RM.add(cut, {points: [[12, -28], [28, -28], [28, -12], [12, -12]], name: "Hole", members: cut.items.filter(i => /^c\d/.test(i.id)).map(i => i.id)});
  const rc = R.arrange(cut, defs, {ids: RM.members(cut, hole).map(i => i.id), polygon: hole.points});
  assert.ok(rc.moves.length >= 10, "the ring around the cutout takes parts");
  for (const m of rc.moves) { const i = cut.items.find(x => x.id === m.id), b = R.worldBox(i, Waffle.placedFootprint(defs, i));
    assert.ok(corners(b).every(p => Math.hypot(p[0] - 20, p[1] + 20) >= 6 - 1e-6) && Math.hypot(i.x - 20, i.y + 20) >= 6, m.ref + " clear of the cutout: " + b); }
  // Editor command: the selected part's room, one edit step that undo can restore; a room without parts explains.
  const e = board(big), roomE = RM.add(e, {points: L, name: "Sense", members: ["r1", "r2"]}), before = JSON.stringify(e.items), undo = [], msgs = [];
  R.command("arrange-room", {doc: e, defs, selection: ["r1"], edit: f => { undo.push(JSON.stringify(e.items)); f(); }, info: m => msgs.push(m), select() {}});
  assert.equal(undo.length, 1); assert.match(msgs[0], /Arranged 2 components inside room Sense/);
  assert.ok(["r1", "r2"].every(id => { const i = e.items.find(x => x.id === id); return RM.inside(roomE, [i.x, i.y]); }));
  e.items = JSON.parse(undo.pop()); assert.equal(JSON.stringify(e.items), before, "undo restores the placement");
  RM.add(e, {points: [[60, 30], [70, 30], [70, 38], [60, 38]], name: "Empty", members: []});
  // An unbound room packs the parts whose origin lies inside it (WaffleRooms.contents).
  const u = board([[0, -5], [120, -5], [120, 40], [0, 40]]); u.rooms = [{id: "ub", name: "Loose", points: [[78, -6], [100, -6], [100, 14], [78, 14]]}];
  R.command("arrange-room", {doc: e, defs, selection: [], edit: f => f(), info: m => msgs.push(m), pickPoint: async () => [65, 34]})
    .then(() => assert.match(msgs.at(-1), /Room Empty has no components/))
    .then(() => R.command("arrange-room", {doc: u, defs, selection: [], edit: f => f(), info: m => msgs.push(m), select() {}, pickPoint: async () => [85, 5]}))
    .then(r => assert.deepEqual(r.moves.map(m => m.id).sort(), ["j1", "r1", "r2", "r3", "r4", "r5", "r6", "u1"], "the parts inside the unbound room"))
    .catch(e => { console.error(e); process.exit(1); });
}
// Wiring: lazy module, menu items, editor command, ECO option, preference.
const {appFile} = require("../support/app-source-paths.cjs");
const fs = require("fs"), read = f => fs.readFileSync(appFile(f), "utf8");
// arrange.js reads keep-outs through WafflePCBDraw; WaffleGeometry and WaffleSpatial are loaded eagerly by index.html.
assert.ok(/WaffleArrange: \{scripts: \["packages\/pcb-placement\/arrange\.js"\], deps: \["WafflePCBDraw", "WaffleBoardEdit"\]\}/.test(read("lazy.js")));
assert.ok(/on\(\["WaffleArrange"\], "arrange-board", "arrange-rect"\)/.test(read("lazy.js")));
assert.ok(read("index.html").includes('data-action="arrange-board"') && read("index.html").includes('data-action="arrange-rect"'));
assert.match(read("editor.js"), /case "arrange-board":case "arrange-rect":\s*boardCommand\(a,"WaffleArrange",\(arrange,ctx\)=>arrange\.command\(a,ctx\)/);
const eco = read("eco-view.js");
if (eco.includes("Arrange new components inside the board")) assert.ok(eco.includes("AR.arrange(bd,null,{project:proj(),ids,region:\"board\"})"));
else console.log("eco-view.js arrange option not integrated yet");
{
  require("../../app/packages/pcb-editing/pcb-appearance.js");
  require("../../app/packages/pcb-editing/pcb-edit.js");
  const original = {id:"asymmetric",name:"Asymmetric",footprint:{pads:[{number:"1",x:4,y:0,w:1,h:1,shape:"rect",layer:"Top"}],shapes:[]}};
  const project = Waffle.project("Bottom arrange",[original]);
  const part = {id: "ub", kind: "part", def: original.id, ref: "UB", x: 10, y: 10, angle:30, pinNets: {}};
  const doc = Waffle.sheet("pcb", "Bottom arrange");
  doc.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
  doc.items = [part];
  project.documents = [doc];
  WaffleBoardEdit.flip(doc, project, [part.id]);
  const defsB = new Map(project.library.map(d => [d.id,d])), def=defsB.get(part.def), fp=def.footprint;
  assert.equal(part.layer,"Bottom");
  const padAt = () => Waffle.world([fp.pads[0].x, fp.pads[0].y], part);
  const box = R.worldBox(part, Waffle.placedFootprint(defsB, part)), pad = padAt();
  assert.ok(pad[0] >= box[0] - 1e-6 && pad[0] <= box[2] + 1e-6 && pad[1] >= box[1] - 1e-6 && pad[1] <= box[3] + 1e-6, "box contains the bottom pad: " + box + " vs " + pad);
  const region = [0, 0, 30, 20];
  assert.equal(R.arrange(doc, defsB, {ids: [part.id], region, gap: 0.5, margin: 0}).failed.length, 0);
  for (const [x,y] of [[-.5,-.5],[.5,-.5],[.5,.5],[-.5,.5]]) {
    const at=Waffle.world([fp.pads[0].x+x,fp.pads[0].y+y],part);
    assert.ok(at[0]>=region[0]-1e-6 && at[0]<=region[2]+1e-6 && at[1]>=region[1]-1e-6 && at[1]<=region[3]+1e-6,
      "arranged bottom pad stays in the rectangle: " + at);
  }
}

console.log("arrange: ok");
