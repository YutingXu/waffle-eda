"use strict";
// Small random boards that visit untidy states on purpose. A board is a recipe: plain items, stored copper without a
// pour, and steps (pour, edits by the MCP operations, scripts and the editor's undo store, save and reopen), so a
// variant or a smaller board is the same recipe with something changed, run again.
//
// The board is 36 x 24 mm in six cells of 12 mm. A scene fills one cell with one state and what tests it; its place,
// sizes, nets and gaps are random. Scenes share the net GND and the board, so every pair of scenes meets on some board
// (deal() picks the pairs not met yet, five or six scenes to a board, or two so that few hide much). say(state) names a state the scene reached.
// No scene makes an arc, a net tie, a Mid-Layer pad or a part turned to the bottom by the editor.
const H = require("./host.cjs");
const G = globalThis, A = G.Waffle, PP = G.WafflePolygonPour;
const CELL = 12, SIZE = [36, 24], RULE = {clearance: .2, edge: .3};

function random(seed) {
  let s = seed >>> 0 || 1;
  const r = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
  for (let i = 0; i < 8; i++) r();
  r.pick = list => list[Math.floor(r() * list.length)];
  r.mm = (lo, hi) => Math.round((lo + (hi - lo) * r()) * 20) / 20; // on a 0.05 mm grid
  return r;
}
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

const LIBRARY = [
  {id: "one", name: "One pad", prefix: "P", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, shape: "rect", angle: 0, drill: 0}]}},
  {id: "two", name: "Two pads", prefix: "R", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [],
    pads: [-1, 1].map((x, i) => ({number: String(i + 1), x: 1.5 * x, y: 0, w: 1, h: 1.2, shape: "rect", angle: 0, drill: 0}))}},
  {id: "tht", name: "Two holes", prefix: "J", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [],
    pads: [-1, 1].map((x, i) => ({number: String(i + 1), x: 1.5 * x, y: 0, w: 1.6, h: 1.6, shape: "round", angle: 0, drill: .8, layer: "Multi"}))}},
  // A pad with a stroke of copper on it, as an antenna or a net tie has.
  {id: "arm", name: "Pad with copper", prefix: "E", category: "Test", symbol: {pins: [], shapes: []}, footprint: {
    pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", angle: 0, drill: 0, layer: "Top"}],
    shapes: [{kind: "path", layer: "Top", width: .4, points: [[0, 0], [2.5, 0]]}]}},
  // A via of a footprint, of the net it names, with no land on one inner layer.
  {id: "bare", name: "Via with no inner land", prefix: "V", category: "Test", symbol: {pins: [], shapes: []}, footprint: {shapes: [],
    pads: [{kind: "via", number: "", net: "V", x: 0, y: 0, w: 1.6, h: 1.6, diameter: 1.6, shape: "round", angle: 0, drill: .8, layer: "Multi", stackMode: "full", padStack: {"Inner 2": {diameter: 0}}}]}}];

// ---------------------------------------------------------------- scenes
// c: {r, turn(choices, name) (the one used least so far; choices of one name share the count), x, y (cell corner), layers (the signal layers), id(name), net(name), add(item),
//     pour(points, fields), region(points, fields, holes), shape(points, fields) (a pour, not added), later(step), say(state)}
// A step's `stale` is the pour it leaves needing a fill.
const track = (c, net, points, layer = "Top", width = .3) => c.add({kind: "track", net, layer, width, points: points.map(([x, y]) => [c.x + x, c.y + y])});
const pad = (c, net, x, y, more = {}) => c.add({kind: "pad", net, x: c.x + x, y: c.y + y, w: 1.2, h: 1.2, angle: 0, drill: 0, shape: "rect", number: "1", layer: "Top", ...more});
// Something of `net` that a pour or a track has to keep away from.
const OBSTACLES = {
  track: (c, net, x, y, layer) => track(c, net, [[x - 1, y], [x + 1, y + 1]], layer),
  pad: (c, net, x, y, layer) => pad(c, net, x, y, {angle: c.r.pick([0, 30, 45]), layer}),
  via: (c, net, x, y) => c.add({kind: "via", net, layer: "Multi", x: c.x + x, y: c.y + y, diameter: .8, drill: .4}),
  "through pad": (c, net, x, y) => pad(c, net, x, y, {layer: "Multi", drill: .8, w: 1.6, h: 1.6, shape: "round"}),
  slot: (c, net, x, y) => pad(c, net, x, y, {layer: "Multi", drill: .6, slotLength: 1.4, slotAngle: 0, w: 2.2, h: 1.4}),
  drawing: (c, net, x, y, layer) => c.add({kind: "graphic", net: c.turn([net, ""]), layer, closed: true, fill: true, width: 0, points: rect(c.x + x - .7, c.y + y - .7, c.x + x + .7, c.y + y + .7)}),
  text: (c, net, x, y, layer) => c.add({kind: "label", layer, x: c.x + x - .8, y: c.y + y + .6, angle: 0, text: "T1", size: 1.2, width: .2}),
  "unplated hole": (c, net, x, y) => pad(c, "", x, y, {layer: "Multi", drill: 1.2, w: 1.2, h: 1.2, shape: "round", plated: false, number: ""}),
  part: (c, net, x, y) => c.add({kind: "part", def: c.turn(["two", "tht"]), ref: "R" + c.next(), value: "", x: c.x + x, y: c.y + y, angle: c.r.pick([0, 45, 90]), layer: "Top", pinNets: {1: net, 2: net}}),
  "footprint copper": (c, net, x, y) => c.add({kind: "part", def: "arm", ref: "E" + c.next(), value: "", x: c.x + x, y: c.y + y, angle: 0, layer: "Top", pinNets: {1: net}}),
};
// Two parts of one pad each on a net, a source and a load for the drop analysis.
const joined = (c, net, layer = "Top") => { for (const x of [3, 9]) c.add({kind: "part", def: "one", ref: "P" + c.next(), value: "", x: c.x + x, y: c.y + 6, angle: 0, layer, pinNets: {1: net}}); };
const SCENES = {
  // Two tracks at a gap below the rule, above it, or crossing, or joined by a track or a filled drawing of no net.
  "tracks"(c) {
    const g = c.turn([.1, .3, "cross", "bridge", "drawing"]); c.say("track gap " + g);
    if (g === "bridge") track(c, "", [[5, 2], [5, 8]]);
    if (g === "drawing") c.add({kind: "graphic", net: "", layer: "Top", closed: true, fill: true, width: 0, points: rect(c.x + 4, c.y + 3, c.x + 6, c.y + 7)});
    track(c, c.net("A"), [[2, 4], [9, 4]]);
    track(c, c.net("B"), g === "cross" ? [[5, 2], [5, 8]] : typeof g === "string" ? [[2, 6], [9, 6]] : [[2, 4.3 + g], [9, 4.3 + g]]);
    pad(c, c.net("A"), 9, 4); pad(c, c.net("A"), 9, 9);
  },
  // A pour whose own clearance is below or above the rule, around four things of another net.
  "pour beside"(c) {
    const net = c.turn(["", c.net("A"), "GND"]), own = c.turn([.06, .06, .3]), layer = c.turn(["Top", "Bottom", "Inner"]);
    c.say(net ? "pour with a net" : "pour of no net"); c.say(own < RULE.clearance ? "own clearance below the rule" : "own clearance above the rule"); c.say("pour on " + layer);
    c.pour(rect(1, 1, 11, 11), {net, clearance: own, layer: c.on(layer), connectStyle: "direct"});
    for (const [x, y] of [[3.5, 3], [8.5, 3], [3.5, 9], [8.5, 9]]) { const what = c.turn(Object.keys(OBSTACLES), "beside"); c.say("beside " + what); OBSTACLES[what](c, c.net("B"), c.r.mm(x - .2, x + .2), c.r.mm(y - .2, y + .2), c.on(layer)); }
  },
  // Copper of another net laid across the fill afterwards, and not repoured.
  "crossed after the fill"(c) {
    const net = c.turn(["", c.net("A")]), y = c.r.mm(3, 9); c.say(net ? "stale pour" : "stale pour of no net");
    const id = c.pour(rect(2, 2, 10, 10), {net, clearance: .3});
    c.later({do: "add", stale: id, item: {id: c.id("late"), kind: "track", net: c.net("B"), layer: "Top", width: .3, points: [[c.x + 1, c.y + y], [c.x + 11, c.y + y]]}});
  },
  // A pour that joins two pads, then an edit of it or of what it goes round, filled again or left.
  "edited after the fill"(c) {
    const what = c.turn(["its net cleared", "its net changed", "an object moved"]), left = c.turn([true, false]); c.say("pour with " + what); c.say(left ? "edit left unfilled" : "edit filled again");
    joined(c, c.net("A")); const pour = c.pour(rect(1, 3, 11, 9), {net: c.net("A"), clearance: .3}), via = OBSTACLES.via(c, c.net("B"), 6, 4.5);
    c.later({do: "set", stale: pour, set: what === "an object moved" ? {x: c.x + 6, y: c.y + 7.5} : {net: what === "its net cleared" ? "" : c.net("C")}, id: what === "an object moved" ? via : pour});
    if (!left) c.later({do: "fill", ids: [pour]});
  },
  // Stored copper that no pour owns, as an import leaves it.
  "imported region"(c) {
    const net = c.turn(["", c.net("A")]), beside = c.turn(["crossed", "near", "keep-out", "second", "bridge"]), side = c.turn(["Top", "Inner", "Bottom"]), layer = c.on(side);
    c.say(net ? "region without a pour" : "region of no net"); c.say("region " + beside); c.say("region on " + side);
    c.region(rect(2, 2, 8, 9), {net, layer});
    if (beside === "crossed" || beside === "bridge") track(c, c.net("B"), [[1, 5], [10, 5]], layer);
    if (beside === "bridge") track(c, c.net("C"), [[1, 7], [10, 7]], layer);
    if (beside === "near") track(c, c.net("B"), [[8.25, 2], [8.25, 9]], layer); // 0.1 mm away
    if (beside === "keep-out") c.add({kind: "graphic", layer: "Keepout", closed: true, fill: true, width: 0, points: rect(c.x + 4, c.y + 4, c.x + 6, c.y + 6)});
    if (beside === "second") { c.region(rect(8.5, 2, 11, 9), {net: c.net("C"), layer}); track(c, c.net("B"), [[6, 5], [10, 5]], layer); }
  },
  // Stored copper without a pour that joins two parts round an opening, a track over it on the other side, a sliver of it, and a pour as thin.
  "joined by a region"(c) {
    c.say("joined by a region"); c.say("region with an opening"); c.say("sliver of copper"); joined(c, "GND"); track(c, c.net("S"), [[2, 4], [10, 4]], "Bottom");
    c.region(rect(1, 3, 11, 9), {net: "GND"}, [rect(5, 3.4, 7, 8.6)]); c.region(rect(1, 10.5, 11, 10.55), {net: c.net("T")});
    c.pour(rect(1, 11, 11, 11.05), {net: c.net("U"), layer: "Bottom"});
  },
  // Copper of no net round the pads of two parts, which takes their heat.
  "round warm parts"(c) {
    const what = c.turn(["pour", "region"]); c.say(what + " of no net round parts"); joined(c, c.net("A"));
    if (what === "pour") c.pour(rect(1, 3, 11, 9), {net: "", clearance: .2}); else c.region(rect(1, 3, 11, 9), {}, [3, 9].map(x => rect(x - .8, 5.2, x + .8, 6.8)));
  },
  // Stored copper without a pour, and a pour of the same net and layer elsewhere that needs a fill.
  "region and unpoured pour"(c) {
    c.say("region without a pour"); c.say("never poured"); c.region(rect(1, 1, 5, 11), {net: "GND"});
    const pour = c.shape(rect(7, 1, 11, 11), {net: "GND", clearance: .3}); c.later({do: "add", stale: pour.id, item: pour});
  },
  // A pour over stored copper of another net that no pour owns.
  "pour over a region"(c) {
    c.say("region without a pour"); c.say("pour over a region"); c.region(rect(4, 4, 8, 8), {net: c.net("B")});
    c.pour(rect(1, 1, 11, 11), {net: c.net("A"), clearance: .3});
  },
  // Two pours of one net on top of each other that join its pads differently, or one of them hatched.
  "same net twice"(c) {
    const hatched = c.turn([true, false]), tie = c.turn([true, false]); c.say("same-net pours overlap"); c.say(hatched ? "hatched pour" : "connect styles differ"); c.say(tie ? "equal pour order" : "pour order");
    pad(c, "GND", 6, 6); pad(c, "GND", 10, 10);
    c.pour(rect(1, 1, 11, 11), {net: "GND", clearance: .3, connectStyle: "direct", pourIndex: 0});
    c.pour(rect(3, 3, 9, 9), {net: "GND", clearance: .3, pourIndex: tie ? 0 : 1, ...(hatched ? {fillMode: "hatched", hatchWidth: .4, hatchPitch: 2, connectStyle: "direct"} : {connectStyle: "none"})});
  },
  // Two pours of two nets (or none) on top of each other.
  "two nets overlap"(c) {
    const tie = c.turn([true, false]), net = c.turn(["", c.net("B")]), own = c.turn([.06, .3]); c.say("other-net pours overlap"); c.say(tie ? "equal pour order" : "pour order");
    if (!net) c.say("pour of no net");
    c.pour(rect(1, 1, 7, 11), {net: c.net("A"), clearance: own, pourIndex: 0});
    c.pour(rect(5, 1, 11, 11), {net, clearance: own, pourIndex: tie ? 0 : 1});
  },
  // A pour of no net inside one of a net, and a track that runs over it.
  "patch of no net"(c) {
    c.say("pour of no net"); c.say("track over copper of no net"); track(c, c.net("S"), [[4, 6], [8, 6]]);
    c.pour(rect(3, 3, 9, 9), {net: "", layer: "Bottom", clearance: .3, pourIndex: 0}); c.pour(rect(1, 1, 11, 11), {net: "GND", layer: "Bottom", clearance: .3, pourIndex: 1});
  },
  // Two pads joined by nothing but a pour, on an inner layer through a via in each pad that ends there. A second pour of
  // the net joins two vias, one with a track on the other side of the board.
  "joined by a pour"(c) {
    const side = c.turn(["Top", "Bottom", "Inner"]), layer = c.on(side), how = c.turn(["direct", "relief", "hatched"]); c.say("joined by a pour on " + side); if (how === "hatched") c.say("hatched pour on its own");
    joined(c, c.net("A"), side === "Inner" ? "Top" : layer); if (side === "Inner") for (const x of [3, 9]) c.add({kind: "via", net: c.net("A"), layer: "Multi", fromLayer: "Top", toLayer: layer, x: c.x + x, y: c.y + 6, diameter: .8, drill: .4});
    c.pour(rect(1, 3, 11, 9), {net: c.net("A"), layer, clearance: .3, ...(how === "hatched" ? {fillMode: "hatched", hatchWidth: .3, hatchPitch: 1, connectStyle: "direct"} : {connectStyle: how})});
    for (const x of [3, 9]) OBSTACLES.via(c, c.net("A"), x, 10.25);
    c.pour(rect(1, 9.5, 11, 11), {net: c.net("A"), layer, clearance: .3}); track(c, c.net("A"), [[3, 10.25], [6, 10.25]], side === "Bottom" ? "Top" : "Bottom");
  },
  // Two pads joined by a filled drawing, and perhaps a track of another net over it.
  "joined by a drawing"(c) {
    const crossed = c.turn([true, false]); c.say(crossed ? "drawing crossed" : "joined by a drawing"); pad(c, c.net("A"), 3, 6); pad(c, c.net("A"), 9, 6);
    c.add({kind: "graphic", net: c.net("A"), layer: "Top", closed: true, fill: true, width: 0, points: rect(c.x + 2.5, c.y + 5, c.x + 9.5, c.y + 7)});
    if (crossed) track(c, c.net("B"), [[6, 2], [6, 10]]);
  },
  // Two parts joined by a pour that is shelved: its copper is taken off, and another pour of its net keeps its own.
  "shelved"(c) {
    const other = c.turn([true, false]), net = other ? "GND" : c.net("A"); c.say(other ? "one of two pours of a net shelved" : "shelved pour"); joined(c, net); track(c, c.net("S"), [[2, 10], [10, 10]], other ? "Top" : "Bottom");
    const id = c.pour(rect(1, 3, 11, 9), {net, clearance: .3}); if (other) c.pour(rect(1, 1, 11, 11), {net, layer: "Bottom", clearance: .3});
    c.later({do: "shelve", ids: [id]});
  },
  // The same, deleted, by a tool or in the editor, and perhaps brought back.
  "deleted"(c) {
    joined(c, c.net("A")); const id = c.pour(rect(1, 3, 11, 9), {net: c.net("A"), clearance: .3}), how = c.turn(["mcp", "editor", "editor and undo", "editor, undo and redo"]);
    c.say(how === "editor and undo" ? "delete undone" : "deleted pour"); c.say("deleted by " + how); c.later({do: "delete", ids: [id], how});
  },
  // A pour whose whole area an earlier pour of another net takes.
  "emptied"(c) {
    c.say("emptied pour"); joined(c, c.net("A")); c.add({kind: "via", net: c.net("A"), layer: "Multi", x: c.x + 6, y: c.y + 6, diameter: .8, drill: .4});
    track(c, c.net("A"), [[6, 6], [6, 9]], "Bottom");
    c.pour(rect(1, 1, 11, 11), {net: c.net("B"), clearance: .3, pourIndex: 0});
    c.pour(rect(2, 3, 10, 9), {net: c.net("A"), clearance: .3, pourIndex: 1, islandAreaThreshold: 30});
  },
  // An internal plane, live or shelved, that joins two vias, one with no land on its layer, with a via and a track of
  // another net on its layer.
  "plane"(c) {
    const shelved = c.turn([true, false]); c.say(shelved ? "shelved plane" : "plane layer");
    c.add({kind: "via", net: c.net("S"), layer: "Multi", x: c.x + 4, y: c.y + 4, diameter: .9, drill: .4});
    for (const [x, y, more] of [[8, 8], [3, 9, {stackMode: "full", padStack: {"Inner 1": {diameter: 0}}}]]) c.add({kind: "via", net: "GND", layer: "Multi", x: c.x + x, y: c.y + y, diameter: .9, drill: .4, ...more});
    if (shelved) track(c, c.net("S"), [[4, 4], [9, 4]], "Inner 1");
    c.pour(rect(1, 1, 11, 11), {net: "GND", layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1"}, ...(shelved ? {shelved: true} : {})});
  },
  // Copper at the edge of the board: a pour by its default board clearance, or a track.
  "board edge"(c) {
    const top = c.y === 0, y = d => top ? d : CELL - d; c.say("copper at the board edge");
    if (c.turn([true, true, false])) c.pour([[1, y(0)], [5, y(0)], [5, y(5)], [1, y(5)]], {net: c.turn(["GND", c.net("A")]), clearance: .3});
    track(c, c.net("B"), [[7, y(c.turn([.25, 1]))], [10, y(c.turn([.25, 1]))]]);
  },
  // A drilled pad that names one copper layer, and copper of another net where its hole comes out.
  "drilled pad on one layer"(c) {
    const pour = c.turn([true, false]); c.say("drilled pad on one layer"); pad(c, c.net("A"), 6, 6, {drill: .8, w: 1.6, h: 1.6, shape: "round"});
    if (pour) c.pour(rect(2, 2, 10, 10), {net: c.net("B"), layer: "Bottom", clearance: .3}); else track(c, c.net("B"), [[2, 6], [10, 6]], "Bottom");
  },
  // A plated hole with no land wider than itself on an inner layer, or with one that its slot runs out of, and copper
  // that meets its wall there or runs near it.
  "bare barrel"(c) {
    const layer = "Inner 2", what = c.turn(["via", "narrow via", "pad", "hole-size pad", "part's via", "slot across its land"]), at = {x: c.x + 6, y: c.y + 6, net: what === "part's via" ? "V" : c.net("A")};
    const hole = {...at, layer: "Multi", drill: .8}, round = {kind: "pad", number: "1", angle: 0, shape: "round", w: 1.6, h: 1.6}, over = c.turn(["other pour", "own pour", "own pour with spokes", "own pour kept away", "other track", "own track", "near track"]);
    c.say("bare barrel of a " + what); c.say(over + " on a bare barrel");
    c.add(what === "part's via" ? {kind: "part", def: "bare", ref: "V" + c.next(), value: "", x: at.x, y: at.y, angle: 0, layer: "Top", pinNets: {}}
      : what === "slot across its land" ? {...round, ...hole, shape: "rect", w: 2.8, stackMode: "full", padStack: {[layer]: {w: 1.2, h: 1.6}}, slotLength: 2}
      : what === "pad" ? {...round, ...hole, stackMode: "full", padStack: {[layer]: {w: 0, h: 0}}} : what === "hole-size pad" ? {...round, ...hole, w: .8, h: .8}
      : {kind: "via", ...hole, diameter: 1.6, stackMode: "full", padStack: {[layer]: {diameter: what === "via" ? 0 : .6}}});
    const own = over.startsWith("own"), net = own ? at.net : c.net("B"), style = over.endsWith("spokes") ? "relief" : over.endsWith("away") ? "none" : "direct";
    if (over.includes("pour")) c.pour(rect(2, 2, 10, 10), {net, layer, clearance: .3, connectStyle: style, viaConnectStyle: style}); else if (over === "near track") { const x = what === "slot across its land" ? 7.25 : 6.65; track(c, net, [[x, 2], [x, 10]], layer); }
    else track(c, net, [[own ? 6.2 : 2, 6], [own ? 9.5 : 10, 6]], layer);
    if (own) pad(c, net, 9.5, 6, {layer, w: .8, h: .8});
  },
  // Openings in a pour: a cutout on its layer or on all, or a keep-out.
  "opening"(c) {
    const kind = c.turn(["Top", "Multi", "Keepout"]); c.say(kind === "Keepout" ? "keep-out in a pour" : "cutout on " + kind);
    c.pour(rect(1, 1, 11, 11), {net: c.net("A"), clearance: .3});
    if (kind === "Keepout") c.add({kind: "graphic", layer: "Keepout", closed: true, fill: true, width: 0, points: rect(c.x + 4, c.y + 4, c.x + 8, c.y + 8)});
    else c.add({kind: "polygon", cutout: true, layer: kind, points: rect(c.x + 4, c.y + 4, c.x + 8, c.y + 8), closed: true, width: 0});
  },
  // Ink and paste over a pad.
  "ink and paste"(c) {
    c.say("ink and paste"); pad(c, c.net("A"), 6, 6);
    c.add({kind: "graphic", layer: "Silk", width: .2, points: [[c.x + 3, c.y + 6], [c.x + 9, c.y + 6]]});
    c.add({kind: "label", layer: "Silk", x: c.x + 3, y: c.y + 9, angle: 0, text: "T1", size: 1.2, width: .15});
    c.add({kind: "graphic", layer: c.turn(["Mechanical", "Mechanical 2"]), width: .2, points: [[c.x + 3, c.y + 10.5], [c.x + 9, c.y + 10.5]]});
    c.add({kind: "graphic", layer: "Top paste", closed: true, fill: true, width: 0, points: rect(c.x + 2, c.y + 2, c.x + 4, c.y + 4)});
  },
  // A part on the bottom, wired there.
  "bottom part"(c) {
    c.say("bottom part"); c.add({kind: "part", def: "two", ref: "R" + c.next(), value: "", x: c.x + 5, y: c.y + 5, angle: 0, layer: "Bottom", pinNets: {1: c.net("A"), 2: c.net("B")}});
    track(c, c.net("B"), [[6.5, 5], [6.5, 9]], "Bottom"); pad(c, c.net("B"), 6.5, 9, {layer: "Bottom"});
    if (c.turn([true, false])) track(c, c.net("C"), [[2, 5], [5, 5]], "Bottom");
  },
  // A via that stops at an inner layer, and copper of another net below it.
  "blind via"(c) {
    c.say("blind via"); c.add({kind: "via", net: c.net("A"), layer: "Multi", fromLayer: "Top", toLayer: "Inner 1", x: c.x + 6, y: c.y + 6, diameter: .8, drill: .4});
    track(c, c.net("B"), [[2, 6], [10, 6]], "Bottom"); track(c, c.net("A"), [[6, 6], [6, 10]], "Inner 1");
  },
  // A flex part of the board with the inner layers alone, and a hole in it whose land reaches over the seam: beside a track
  // of another net in the rigid part, or at the end of one of its own. A pour lies over the seam, with vias on both sides.
  "two stacks"(c) {
    const what = c.turn(["via", "through pad", "part"]), side = c.turn(["Top", "Inner"]), beside = c.turn([true, false]), layer = c.on(side), low = c.y === 0 ? 0 : 1, land = what === "via" ? 5.9 : 5.7, net = c.net("A");
    c.say(what + " in a flex part"); c.say((beside ? "next to" : "under") + " the land over a seam on " + side); c.flex(rect(6, low, 11, low + 11));
    if (what === "via") c.add({kind: "via", net, layer: "Multi", x: c.x + 6.3, y: c.y + 4, diameter: .8, drill: .4});
    else if (what === "through pad") pad(c, net, 6.5, 4, {layer: "Multi", drill: .8, w: 1.6, h: 1.6, shape: "round"});
    else c.add({kind: "part", def: "tht", ref: "J" + c.next(), value: "", x: c.x + 8, y: c.y + 4, angle: 0, layer: "Top", pinNets: {1: net, 2: net}});
    track(c, net, [[6.5, 4], [9.5, 4]], "Inner 2"); pad(c, net, 2, 4);
    if (beside) track(c, c.net("B"), [[land - .2, 2], [land - .2, 5.5]], layer, .2); else track(c, net, [[2, 4], [land + .05, 4]], layer, .2);
    c.pour(rect(1, 6, 11, 11), {net, layer, clearance: .3}); for (const x of [3, 9]) OBSTACLES.via(c, net, x, 8.5);
  },
};
// Every state a scene can say. The suite fails when one was never reached, or when a scene says one that is not here.
const STATES = ["track gap 0.1", "track gap 0.3", "track gap cross", "track gap bridge", "track gap drawing", "pour on Top", "pour on Bottom", "pour on Inner", "pour with a net", "pour of no net", ...Object.keys(OBSTACLES).map(o => "beside " + o), "own clearance below the rule", "own clearance above the rule",
  "stale pour", "stale pour of no net", "pour with its net cleared", "pour with its net changed", "pour with an object moved", "edit left unfilled", "edit filled again", "set by script", "set by editor", "region without a pour", "region of no net", "region crossed", "region near", "region keep-out", "region second", "region bridge", "region on Top", "region on Bottom", "region on Inner", "joined by a region", "region with an opening", "sliver of copper", "pour of no net round parts", "region of no net round parts", "never poured", "pour over a region",
  "same-net pours overlap", "hatched pour", "connect styles differ", "equal pour order", "pour order", "other-net pours overlap", "track over copper of no net", "joined by a pour on Top", "joined by a pour on Bottom", "joined by a pour on Inner", "hatched pour on its own", "joined by a drawing", "drawing crossed", "shelved pour", "one of two pours of a net shelved", "delete undone", "deleted pour",
  "deleted by mcp", "deleted by editor", "deleted by editor and undo", "deleted by editor, undo and redo", "emptied pour", "shelved plane", "plane layer", "copper at the board edge", "drilled pad on one layer",
  ...["via", "narrow via", "pad", "hole-size pad", "part's via", "slot across its land"].map(o => "bare barrel of a " + o), ...["other pour", "own pour", "own pour with spokes", "own pour kept away", "other track", "own track", "near track"].map(o => o + " on a bare barrel"),
  "cutout on Top", "cutout on Multi", "keep-out in a pour", "ink and paste", "bottom part", "blind via", ...["via", "through pad", "part"].map(o => o + " in a flex part"), ...["next to", "under"].flatMap(o => ["Top", "Inner"].map(s => o + " the land over a seam on " + s)),
  "added by mcp", "added by script", "added by editor", "step reopen", "step undone", "step script"];

// Edits that leave every scene's copper as it is, by each way in: they end up between the steps of the scenes.
const NOISE = [{do: "reopen"}, {do: "undone"}, {do: "script"}];

// ---------------------------------------------------------------- recipes
// Scenes for board n: the pairs that have met least often first. `met` counts them.
const pairOf = (a, b) => a < b ? a + " + " + b : b + " + " + a;
function deal(r, met, count = r.pick([2, 5, 5, 6])) {
  const names = Object.keys(SCENES), times = (a, b) => met.get(pairOf(a, b)) || 0, hand = [];
  const unmet = names.flatMap((a, i) => names.slice(i + 1).map(b => [a, b])).sort((p, q) => times(...p) - times(...q));
  hand.push(...r.pick(unmet.filter(p => times(...p) === times(...unmet[0]))));
  while (hand.length < count) {
    const rest = names.filter(n => !hand.includes(n)).map(n => [n, hand.filter(h => !times(n, h)).length + r() * .9]).sort((a, b) => b[1] - a[1]);
    hand.push(rest[0][0]);
  }
  for (const [i, a] of hand.entries()) for (const b of hand.slice(i + 1)) met.set(pairOf(a, b), times(a, b) + 1);
  return hand;
}
// given: {scene: its choices, in the order it asks} in place of the least used ones; such a board gets no steps but its scenes'.
function recipe(seed, hand, turns = new Map(), given = null) {
  const r = random(seed), states = new Set(), items = [], regions = [], steps = [];
  let n = 0, split = null;
  // The least used of some choices, over all the boards that share `turns`.
  const least = (list, at) => {
    const used = turns.get(at) || list.map(() => 0), few = Math.min(...used), k = r.pick([...list.keys()].filter(j => used[j] === few));
    used[k]++; turns.set(at, used); return list[k];
  };
  hand.forEach((name, i) => {
    let choices = 0;
    const turn = (list, what = null) => {
      if (given) { const want = given[name][choices++], k = list.findIndex(x => x === want || x === want + (i + 1)); if (k < 0) throw Error(`${name} has no choice ${want} among ${list}`); return list[k]; }
      return least(list, what || `${name} ${choices++}/${list.length}`);
    };
    const c = {r, turn, x: CELL * (i % 3), y: CELL * Math.floor(i / 3), on: layer => layer === "Inner" ? "Inner 2" : layer, next: () => ++n, id: what => what + (++n), net: s => s + (i + 1), say: s => states.add(s), later: s => steps.push(s),
      // The board is in two parts: `points`, at its upper or lower edge, and what is left of it.
      flex: points => { const [[x, y], , [X, Y]] = points.map(([a, b]) => [a + CELL * (i % 3), b + CELL * Math.floor(i / 3)]), [w, h] = SIZE;
        split = {flex: rect(x, y, X, Y), rigid: y === 0 ? [[0, 0], [x, 0], [x, Y], [X, Y], [X, 0], [w, 0], [w, h], [0, h]] : [[0, 0], [w, 0], [w, h], [X, h], [X, y], [x, y], [x, h], [0, h]]}; },
      add(item) { const o = {id: item.kind + (++n), ...item}; items.push(o); return o.id; },
      shape: (points, fields) => PP.make(points.map(([x, y]) => [c.x + x, c.y + y]), {id: "pour" + (++n), layer: "Top", removeDeadCopper: false, ...fields}),
      pour: (points, fields) => c.add(c.shape(points, fields)),
      region(points, fields, holes = []) { regions.push({layer: "Top", net: "", rings: [points, ...holes].map(g => g.map(([x, y]) => [c.x + x, c.y + y])), ...fields}); }};
    SCENES[name](c);
  });
  const inner = /"Inner \d/.test(JSON.stringify([items, regions])) ? 2 : r.pick([0, 0, 2]);
  // Every pour of the recipe fills first, then the steps run.
  const noise = given ? [] : NOISE.filter(() => r() < .4), after = steps.slice();
  for (const s of noise) after.splice(Math.floor(r() * (after.length + 1)), 0, s);
  for (const s of after) if (s.do === "set") { s.how = least(["script", "editor"], "set"); states.add("set by " + s.how); }
    else if (s.do === "add") { s.how = s.item.kind === "polygon" ? least(["mcp", "editor"], "add a pour") : least(["mcp", "script", "editor"], "add"); states.add("added by " + s.how); } else if (["reopen", "undone", "script"].includes(s.do)) states.add("step " + s.do);
  for (const s of states) if (!STATES.includes(s)) throw Error("A scene says a state that is not listed: " + s);
  return {seed, hand, states, inner, plane: hand.includes("plane"), outline: rect(0, 0, ...SIZE), library: LIBRARY, items, regions, split, steps: after};
}

// ---------------------------------------------------------------- running one
// Only the rules the reference can judge: copper to copper, shorts, unrouted nets and the board edge; and Silk to Mask,
// for whether a layer's name changes what it finds.
const rules = () => {
  const all = G.WaffleDesignQueryRecord.selector("all"), list = G.WaffleRules.create().list.filter(r => ["clearance", "short", "unrouted", "silkToMask"].includes(r.type));
  list.find(r => r.type === "clearance").gap = RULE.clearance;
  list.push({id: "edge", type: "boardOutlineClearance", name: "Board edge", comment: "", enabled: true, priority: 1, scope: all, gap: RULE.edge});
  return {format: "atrium-rules", version: G.WaffleProjectRules.VERSION, units: "mm", list};
};
// The project of a recipe after its steps. rewrite: changes to the stored records (host.cjs reopen), as the board is first opened.
async function run(b, {rewrite = null} = {}) {
  let p = A.project("Copper", JSON.parse(JSON.stringify(b.library)));
  const start = H.boardOf(p);
  Object.assign(start, {name: "Board", outline: b.outline.map(q => q.slice()), items: JSON.parse(JSON.stringify(b.items))});
  p.rules = rules();
  if (b.inner) start.stackup = G.WaffleStackup.build(["Signal", b.plane ? "Plane" : "Signal", ...Array(b.inner - 1).fill("Signal"), "Signal"]);
  if (b.split) {
    const S = G.WaffleStackup, at = (id, stack, points) => ({id, name: id, stack, points: points.map(q => q.slice())});
    start.stackup.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], start.stackup.layers.filter(S.isCopper))}];
    start.stackup.regions = [at("rigid", "main", b.split.rigid), at("bent", "flex", b.split.flex)];
  }
  if (b.regions.length) start.pcbDrawing = {annotations: {}, pours: b.regions.map(r => G.WafflePCBPours.region(r.rings, r.layer, r.net, {}))};
  p = H.reopen(p, rewrite);
  if (b.regions.length) {
    // The stamp an import leaves, from before anyone drew a pour on the board.
    const d = H.boardOf(p), items = d.items; d.items = items.filter(i => i.kind !== "polygon"); G.WafflePCBPours.storeSignature(d, H.defsOf(p), p); d.items = items;
  }
  for (const s of b.before || []) p = await step(p, s);
  if (H.boardOf(p).items.some(i => i.kind === "polygon" && !i.cutout && !i.shelved)) p = H.mcp(p, "pour", {action: "repour"}).project;
  for (const s of b.steps) p = await step(p, s);
  return p;
}
// What the recipe's items are after its steps, by the plain meaning of each: {id: item}.
function expected(b) {
  const items = new Map([...b.items, ...(b.before || []).map(s => s.item)].map(i => [i.id, {...i}]));
  for (const s of b.steps) {
    if (s.do === "add") items.set(s.item.id, {...s.item});
    if (s.do === "set" && items.has(s.id)) Object.assign(items.get(s.id), s.set);
    if (s.do === "shelve") for (const id of s.ids) if (items.has(id)) items.get(id).shelved = true;
    if (s.do === "delete" && s.how !== "editor and undo") for (const id of s.ids) items.delete(id);
  }
  return items;
}
// The pours the steps leave needing a fill.
function staleOf(b) {
  const out = new Set();
  for (const s of b.steps) if (s.do === "fill") s.ids.forEach(id => out.delete(id)); else if (s.stale) out.add(s.stale);
  return out;
}
async function step(p, s) {
  const doc = () => H.boardOf(p), remove = ids => G.WaffleEditSelection.remove(p, doc(), H.defsOf(p), doc().items.filter(i => ids.includes(i.id)));
  const add = item => ({touched: [{doc: doc(), items: [item]}], done: doc().items.push(item)}).touched;
  if (s.do === "add") {
    if (s.how === "mcp") return H.mcp(p, "command", {command: "add_items", args: {document_id: doc().id, items: [s.item]}}).project;
    if (s.how === "script") return H.script(p, "await api.transaction('Add', tx => tx.add(args));", s.item);
    H.editor(p).edit(() => add(JSON.parse(JSON.stringify(s.item)))); return p;
  }
  if (s.do === "set") {
    const item = doc().items.find(i => i.id === s.id); if (!item) return p;
    if (s.how === "script") return H.script(p, "await api.transaction('Set', tx => tx.update(args.id, args.set));", {id: s.id, set: s.set});
    H.editor(p).edit(() => { Object.assign(item, s.set); return [{doc: doc(), items: [item]}]; }); return p;
  }
  if (s.do === "fill") return s.ids.every(id => doc().items.some(i => i.id === id)) ? H.mcp(p, "pour", {action: "repour", polygon_ids: s.ids}).project : p;
  if (s.do === "shelve") return H.mcp(p, "pour", {action: "shelve", polygon_ids: s.ids}).project;
  if (s.do === "delete") {
    if (!doc().items.some(i => s.ids.includes(i.id))) return p;
    if (s.how === "mcp") return H.mcp(p, "delete_items", {document_id: doc().id, ids: s.ids}).project;
    const e = H.editor(p); e.edit(() => remove(s.ids).touched);
    if (s.how !== "editor") e.undo();
    if (s.how === "editor, undo and redo") e.redo();
    return p;
  }
  if (s.do === "reopen") return H.reopen(p);
  if (s.do === "undone") { const e = H.editor(p); e.edit(() => { const i = doc().items[0]; return i ? remove([i.id]).touched : null; }); e.undo(); return p; }
  if (s.do === "script") return H.script(p, "return api.items.list({kind: 'track'}).length;");
  throw Error("Unknown step " + s.do);
}

module.exports = {SCENES, STATES, RULE, random, deal, pairOf, recipe, expected, staleOf, run};
