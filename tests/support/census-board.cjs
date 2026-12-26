"use strict";
// A board with every kind of row the model can hold and, of each kind, every optional group of fields that
// changes how a reader treats it, for the tests of the workers that hold a board packed: a reader that takes a
// packed row whole is found when it is given one of the rows it does so for. Small on purpose: every request of
// a worker is asked of it, under the guard (packed-mirror.cjs), with an edit of each row between them.
//   census() -> {project, board, partial}   partial: ids of rows that no saved file has (Waffle.validate refuses
//               them) and a reader still meets: a part without its definition, a path of one point
//               or with a coordinate that is no number
//   groups   -> name: a test that at least one row passes, for each group that a reader treats in its own way
//   kinds()  -> the model's own list of kinds (model.js allowedItems); offBoard: those only a sheet can hold
// tests/core/census-board.cjs keeps it complete.
const fs = require("node:fs"), {appFile} = require("./app-source-paths.cjs");
for (const m of ["model", "parts", "board-shape-core", "board-shape", "sch-objects", "pcb-text"]) require(appFile(m + ".js"));

const kinds = () => { const m = /const allowedItems=new Set\((\[[^\]]*\])\)/.exec(fs.readFileSync(appFile("model.js"), "utf8")); if (!m) throw Error("model.js lists its kinds differently."); return JSON.parse(m[1].replace(/\s+/g, " ")); };
const offBoard = ["imageMarkup"];

const square = (x, y, r) => [[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r]];
const LANDS = {tmb: {Top: {w: .9, h: .9}, Mid: {w: 2, h: 2}, Bottom: {w: 2, h: 1.6, shape: "rect", x: .1, y: .1, angle: 30}}, full: {Top: {w: 2, h: 2, shape: "roundrect", roundrectRadiusRatio: .4}, "Inner 1": {w: 1.4, h: 1.4}, Bottom: {w: 2.4, h: 2.4}}};
const VIAS = {tmb: {Top: {diameter: .8}, Mid: {diameter: .5, shape: "rect"}, Bottom: {diameter: .9}}, full: {Top: {diameter: .8}, "Inner 1": {diameter: .2}, "Inner 2": {diameter: .6}, Bottom: {diameter: .7, shape: "octagon"}}};

// Of each kind: what every row of it has, then what each row adds.
function rows() {
  const S = WaffleBoardShape, outline = square(0, 0, 2), hole = square(0, 0, .5), region = {version: 1, contour: S.fromPolygon(outline).contour, cutouts: [S.fromPolygon(hole).contour], sig: S.signature(outline)};
  const arc = {kind: "arc", c: [0, 0], r: 2, start: 0, end: 90, ccw: true}, turn = Array.from({length: 10}, (_, k) => [2 * Math.cos(k * Math.PI / 18), -2 * Math.sin(k * Math.PI / 18)]);
  return {
    part: [{def: "std-r", value: "10k", angle: 0, pinNets: {"1": "SIG", "2": "N2"}},
      {}, {locked: true, value: "4.7k", parameters: {Power: "0.1W", MPN: "RC0402", Height: 1.2}, paramShow: {Power: true}}, {mirror: true, layer: "Bottom", angle: 45}, {dnp: true}, {fitted: false, parameters: {Fitted: "no"}},
      {def: "std-c", value: "100n", link: "s-1", channel: "A", sourceLink: "s-2", channelGroup: "g1"}, {def: "std-opamp", value: "amp", pinNets: {"1": "SIG", "2": "GND", "3": "N3"}, displayMode: 1, footprintName: "alt"},
      {padFabTestpoints: {"1": "Top"}, padAssyTestpoints: {"2": "Bottom"}, partChoices: [{mpn: "RC0402", manufacturer: "Y"}]}, {def: "std-r", value: "", pinNets: undefined, comment: "=Value", description: "A part"},
      {boardLabels: [{field: "ref", at: [0, 1], angle: 0, size: 1, layer: "Silk", mirrored: false}], hiddenBoardLabels: [{field: "value", at: [0, 2], angle: 90, size: 1, layer: "Silk", mirrored: false}]},
      {bodies3d: [{type: "extruded", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "r", identifier: "b", modelId: "", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 1.5, rotation: [0, 0, 0], rings: [square(0, 0, .5)]}], model3d: null},
      {pinDelays: {"1": 5}, packageLengths: {"2": 1.5}, delay: 2}, {def: "no such definition", value: "?"}],
    track: [{layer: "Top", width: .2, net: "SIG", points: [[-1.5, 0], [1.5, 0]]},
      {}, {layer: "Inner 1", net: "GND"}, {layer: "Bottom", width: .1, points: Array.from({length: 40}, (_, k) => [k / 10 - 2, k % 2 ? .3 : -.3])}, {locked: true, points: [[0, 0], [1 / 3, 1], [1, 1]]}, {arc, points: turn}, {arc: {...arc, end: 450}, points: [...turn, turn[0]]},
      {keepout: true, keepoutRestrictions: 5, net: ""}, {keepout: true, layer: "Keepout"}, {closed: true, layer: "Bottom", points: [[-1, -1], [1, -1], [0, 1]]}, {planeVoid: true, layer: "Inner 1"}, {net: undefined, note: null}, {net: null, note: undefined}, {implicitNet: true}, {width: 0}, {width: null},
      {sourcePour: "polygon-1"}, {teardrop: false}, {teardrop: true, teardropStyle: {style: "curved", length: 1, width: .5, clearance: true}}, {groupId: "g"}, {points: [[0, 0]]}, {points: []}, {points: [[-1.5, 0], [NaN, 0], [1.5, 0]]}, {points: [[NaN, 0], [1.5, 0]]}, {layer: "Mechanical 1", net: ""}, {maskExpansion: .1, pasteExpansion: -.05}],
    via: [{layer: "Multi", net: "SIG", diameter: .6, drill: .3},
      {}, {net: "GND", fromLayer: "Top", toLayer: "Inner 1"}, {fromLayer: "Inner 1", toLayer: "Bottom", microvia: true, drill: .1}, {stackMode: "tmb", padStack: VIAS.tmb}, {stackMode: "full", padStack: VIAS.full}, {stackMode: "simple", padStack: VIAS.tmb, shape: "rect"}, {shape: "octagon"},
      {tent: {top: true, bottom: true}}, {tent: {top: false, bottom: null}}, {ipc4761: "VII", ipcSides: "both", viaInPad: true, template: "t1"}, {backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .2, diameter: .5}},
      {maskExpansion: .2, fabTestpoint: "Top", assyTestpoint: "Both", sourceDrillTool: 2}, {locked: true, teardrop: true}, {net: undefined}, {diameter: .3, drill: .3}, {plated: false, angle: 30}, {groupId: "g", delay: 3}],
    pad: [{number: "1", layer: "Multi", net: "SIG", w: 2, h: 2, drill: 1, shape: "round", angle: 0},
      {}, {stackMode: "tmb", padStack: LANDS.tmb}, {stackMode: "full", padStack: LANDS.full}, {stackMode: "simple", padStack: LANDS.tmb}, {stackMode: "tmb", padStack: LANDS.tmb, holeOnly: false, slotLength: 1.4, slotAngle: 30, plated: true},
      {layer: "Top", drill: undefined, shape: "rect", w: 1, h: 2, angle: 30}, {layer: "Bottom", drill: 0, shape: "roundrect", roundrectRadiusRatio: .25}, {layer: "Top", drill: null, shape: "octagon"}, {layer: "Top", drill: 0, shape: "custom", poly: [[-1, -1], [1, -1], [1, 1], [0, 0], [-1, 1]]},
      {layer: "Top", drill: 0, shape: "ellipse", w: 2, h: 1}, {slotLength: 1.6, slotAngle: 90, w: 3}, {holeOnly: true, net: ""}, {holeOnly: true, plated: false, drill: 2}, {plated: false}, {tent: {top: true, bottom: false}, maskExpansion: .1, pasteExpansion: -.1, connectStyle: "direct"},
      {fabTestpoint: "Both", assyTestpoint: "Top", sourceDrillTool: 1}, {locked: true, dieLength: 1.5}, {dieDelay: 20, number: "A1"}, {net: undefined, number: ""}, {teardrop: true, groupId: "g"}, {teardrop: false, delay: 5}, {pinDelay: 4, packageLength: 1.5}],
    polygon: [{net: "GND", layer: "Top", points: outline},
      {}, {name: "Power", pourIndex: 2, clearance: .3, connectStyle: "none", viaConnectStyle: "relief", reliefConductorWidth: .3, reliefEntries: 2, reliefAirGap: .2, reliefAngle: 45}, {removeDeadCopper: false, pourOverSameNet: false, islandAreaThreshold: 1, minPrimLength: .1, arcApproximation: .02},
      {fillMode: "hatched", hatchPitch: 1, hatchWidth: .2, hatchAngle: 0}, {fillMode: "none"}, {cutout: true, net: ""}, {shelved: true}, {keepout: true, keepoutRestrictions: 31, net: ""}, {regionShape: region, points: outline}, {net: "", boardClearance: .5}, {locked: true, layer: "Bottom", islandSettings: null},
      {layer: "Inner 1", powerPlane: {sourceLayer: "PLANE1", pad: {expansion: .5, airGap: .25, width: .25, entries: 4}, via: null}}],
    graphic: [{layer: "Mechanical 1", width: .1, points: [[-1, 0], [1, 1]]},
      {}, {layer: "Silk", closed: true, fill: true, points: outline}, {layer: "Top", fill: true, closed: true, net: "SIG", points: outline}, {layer: "Top", fill: true, closed: true, regionShape: region, points: outline, net: "GND"}, {layer: "Top", fill: true, closed: true, fillRect: {w: 4, h: 4, angle: 0}, points: outline},
      {layer: "Bottom", net: "GND"}, {arc, points: turn}, {layer: "Keepout", keepout: true, closed: true, points: outline}, {layer: "Top", keepout: true, keepoutRestrictions: 3, fill: true, closed: true, points: outline}, {cutout: true, closed: true, fill: true, points: outline}, {planeVoid: true, layer: "Inner 1"},
      {dimension: {type: "linear", dir: "h", offset: -3, textHeight: 1, units: "mm", export: true}}, {dimension: {type: "aligned", offset: 2, refs: [{id: "part-1", local: [0, 0], at: [0, 0]}, null]}}, {dimension: {type: "angular", offset: 1}, points: [[0, 0], [1, 0], [0, 1]]}, {locked: true, layer: "Mask", fill: true, closed: true, points: outline}, {layer: undefined, width: undefined}, {layer: "Top", fill: true, closed: true, net: "SIG", points: outline, teardrop: true, groupId: "g"}, {layer: "Bottom", maskExpansion: .1}],
    label: [{layer: "Silk", text: "Rev A", size: 1, angle: 0},
      {}, {text: ".Designator", field: "ref"}, {text: "=Net", net: "SIG", layer: "Top"}, {text: ".Layer_Name", layer: "Bottom silk", mirrored: true, justify: "center"}, {font: "truetype", family: "DejaVu Sans", bold: true, italic: true}, {strokeFont: "serif", fontWidth: .15, lineSpacing: 1.2, text: "two\nlines"},
      {inverted: true, margin: .2, frame: true, width: 5}, {font: "barcode", barcode: {type: "qr", ecc: "M", text: true}, text: "WAFFLE"}, {sourceTextBox: {letterSet: 1, writingOffset: [0, 1], sourceJustify: "center"}, locked: true}, {text: "", layer: "Mechanical 1", angle: 33.3}],
    // A sheet's kinds, which a board can hold in a file: readers meet them and pass them by.
    wire: [{points: [[0, 0], [2, 0]]}, {}, {net: "SIG"}], netlabel: [{text: "SIG"}, {}], junction: [{}, {}, {auto: true}],
    power: [{text: "GND", style: "gnd", direction: 3}, {}, {showName: false}], port: [{text: "OUT", io: "output"}, {}, {width: 10, harnessType: "H"}], offsheet: [{text: "NEXT"}, {}, {io: "input"}],
    sheetsymbol: [{w: 20, h: 10, name: "Sub", sheet: "none", entries: [{id: "e1", name: "IN", side: "left", offset: 5, io: "input"}]}, {}, {repeat: {from: 1, to: 2}, file: "sub.sch"}],
    bus: [{points: [[0, 0], [2, 0]]}, {}, {width: .5}], busentry: [{}, {}, {size: 2}], harnessconnector: [{w: 20, h: 10, harnessType: "H", side: "left", entries: [{id: "h1", name: "A", offset: 5}]}, {}], signalharness: [{points: [[0, 0], [2, 0]]}, {}],
    noerc: [{}, {}, {checks: ["unconnected"], color: "#ff0000", symbol: "cross"}], directive: [{}, {directiveKind: "netClass", netClass: "Power", net: "SIG", text: "d"}, {signal: "CLK", polarity: 1, tags: ["fast"], params: {a: "1"}, rules: [{type: "width", name: "w"}]}],
    textframe: [{w: 20, h: 10, text: "note"}, {}, {fill: "#ffffff", note: true}], image: [{w: 10, h: 10, src: "data:image/png;base64,"}, {}], compilemask: [{w: 10, h: 10}, {}], blanket: [{w: 6, h: 6}, {}]
  };
}

function census() {
  const project = Waffle.project("Census"), board = Waffle.sheet("pcb", "Board"), sheet = Waffle.sheet("schematic", "Sheet"), all = [], partial = new Set();
  for (const [kind, [base, ...more]] of Object.entries(rows())) more.forEach((extra, k) => {
    const n = all.length, x = 6 + n % 14 * 6, y = 6 + Math.floor(n / 14) * 6, id = kind + "-" + (k + 1), row = {id, kind, ...base, ...extra};
    if (kind === "part") row.ref = (row.def === "std-opamp" ? "U" : "R") + (k + 1);
    if (row.points) row.points = row.points.map(([a, b]) => [a + x, b + y]); else { row.x = x; row.y = y; }
    if (row.arc) row.arc = {...row.arc, c: [x, y]};
    if (row.regionShape) row.regionShape = WaffleBoardShape.mapCutoutRegions(row.regionShape, {...row.regionShape, contour: move(row.regionShape.contour, x, y), cutouts: row.regionShape.cutouts.map(c => move(c, x, y)), sig: WaffleBoardShape.signature(row.points)}, c => move(c, x, y));
    if (row.def === "no such definition" || row.points && (row.points.length < 2 || row.points.flat().some(Number.isNaN))) partial.add(id);
    all.push(row);
  });
  // Paths that join the pads and vias of one net, so it has a length.
  const at = id => { const {x, y} = all.find(i => i.id === id); return [x, y]; };
  all.push({id: "join-1", kind: "track", layer: "Top", width: .2, net: "SIG", points: [at("pad-1"), at("pad-2")]}, {id: "join-2", kind: "track", layer: "Bottom", width: .2, net: "SIG", points: [at("pad-2"), at("via-1")]},
    // Stacked pads, each with a track that ends .7 mm from its middle. STACK's land on Top is no wider than its hole, so the track ends beside its copper.
    ...[["STACK", LANDS.tmb, 5], ["WIDE", {...LANDS.tmb, Top: {w: 3, h: 3}}, 25]].flatMap(([net, padStack, x]) => [
      {id: net + "-pad", kind: "pad", number: "1", layer: "Multi", net, x, y: 120, w: 2, h: 2, drill: 1, shape: "round", angle: 0, stackMode: "tmb", padStack},
      {id: net + "-far", kind: "pad", number: "2", layer: "Top", net, x: x + 10, y: 120, w: 1, h: 1, shape: "round", angle: 0},
      {id: net + "-track", kind: "track", layer: "Top", width: .2, net, points: [[x + .7, 120], [x + 5, 125], [x + 10, 120]]}]));
  board.outline = [[0, 0], [95, 0], [95, 130], [0, 130]]; board.items = all;
  board.rooms = [{id: "room-a", name: "A", points: [[0, 0], [30, 0], [30, 20], [0, 20]], layer: "Top"}];
  board.componentClasses = {Supplies: ["R1", "R2"]};
  sheet.items = [{id: "s-1", kind: "part", def: "std-c", ref: "C1", value: "100n", x: 50, y: 50, angle: 0}, {id: "s-2", kind: "part", def: "std-r", ref: "R1", value: "10k", x: 90, y: 50, angle: 0}];
  project.documents = [sheet, board]; project.library = structuredClone(WaffleParts.catalogue);
  return {project, board, partial};
}
const move = (contour, x, y) => contour.map(g => g.kind === "line" ? {...g, a: [g.a[0] + x, g.a[1] + y], b: [g.b[0] + x, g.b[1] + y]} : {...g, c: [g.c[0] + x, g.c[1] + y]});
const of = (kind, test) => row => row.kind === kind && !!test(row), any = test => row => !!test(row), own = (...keys) => row => keys.every(k => row[k] != null);
const groups = {
  "a stacked pad": of("pad", p => p.padStack && p.stackMode === "full"), "a pad of three lands": of("pad", p => p.padStack && p.stackMode === "tmb"), "a pad whose stack is not in use": of("pad", p => p.padStack && p.stackMode === "simple"),
  "a stacked via": of("via", v => v.padStack && v.stackMode === "full"), "a via of three lands": of("via", v => v.padStack && v.stackMode === "tmb"), "a via whose stack is not in use": of("via", v => v.padStack && v.stackMode === "simple"),
  "a stacked pad with a track of its own": of("pad", p => p.net === "WIDE" && p.padStack), "a custom pad": of("pad", p => p.poly), "a slot": of("pad", own("slotLength")), "a hole": of("pad", own("holeOnly")), "an unplated pad": of("pad", p => p.plated === false),
  "a null field": any(r => Object.values(r).includes(null)), "an undefined field": any(r => Object.hasOwn(r, "net") && r.net === undefined), "the two in one row, either way round": of("track", t => t.net === null && Object.hasOwn(t, "note") && t.note === undefined),
  "a part's parameters": of("part", p => p.parameters?.Power && p.paramShow), "a part not fitted": of("part", p => p.fitted === false), "a part not to be placed": of("part", own("dnp")), "a mirrored part": of("part", own("mirror")), "a linked part": of("part", own("link", "channel", "channelGroup")),
  "a part's test points": of("part", own("padFabTestpoints", "padAssyTestpoints")), "a part's choices": of("part", own("partChoices")), "a part's labels": of("part", own("boardLabels", "hiddenBoardLabels")), "a part's bodies": of("part", own("bodies3d")), "a part without a definition": of("part", p => p.def === "no such definition"),
  "a part's delays and lengths": of("part", own("pinDelays", "packageLengths", "delay")), "a pad's delay and length": of("pad", own("pinDelay", "packageLength")), "a die length": of("pad", own("dieLength")), "a die delay": of("pad", own("dieDelay")), "a pad's own delay": of("pad", own("delay")), "a via's delay": of("via", own("delay")),
  "a pour with regions": of("polygon", own("regionShape")), "a drawing with regions": of("graphic", own("regionShape")), "a cutout": of("polygon", own("cutout")), "a plane": of("polygon", own("powerPlane")), "a hatched pour": of("polygon", p => p.fillMode === "hatched"), "a shelved pour": of("polygon", own("shelved")), "a pour's settings": of("polygon", own("clearance", "reliefEntries")),
  "a closed track": of("track", own("closed")), "a track's arc": of("track", own("arc")), "a keepout track": of("track", own("keepout")), "a void in a plane": any(own("planeVoid")), "a track of a pour": of("track", own("sourcePour")), "a track of no net it names": of("track", own("implicitNet")), "a path of one point": any(r => r.points?.length === 1), "a coordinate that is no number": any(r => r.points?.flat().some(Number.isNaN)), "a path of none": any(r => r.points?.length === 0),
  "a teardrop with its style": of("track", own("teardrop", "teardropStyle")), "a pad's teardrop": of("pad", own("teardrop")), "a pad without one": of("pad", p => p.teardrop === false), "a via's teardrop": of("via", own("teardrop")), "a drawing's teardrop": of("graphic", own("teardrop")),
  "a track's own openings": of("track", own("maskExpansion", "pasteExpansion")), "a drawing's own opening": of("graphic", own("maskExpansion")),
  "a grouped track": of("track", own("groupId")), "a grouped via": of("via", own("groupId")), "a grouped pad": of("pad", own("groupId")), "a grouped drawing": of("graphic", own("groupId")),
  "a buried or blind via": of("via", own("fromLayer", "toLayer")), "a microvia": of("via", own("microvia")), "tenting": any(own("tent")), "a filled via": of("via", own("ipc4761")), "a back drill": of("via", own("backdrill")), "a test point": any(own("fabTestpoint", "assyTestpoint")),
  "a filled rectangle": of("graphic", own("fillRect")), "a dimension": of("graphic", own("dimension")), "a dimension that follows rows": of("graphic", g => g.dimension?.refs), "a drawing that keeps out": of("graphic", own("keepout")), "copper text": of("label", l => l.net), "a label of a field": of("label", own("field")), "a barcode": of("label", own("barcode")), "a text box": of("label", own("sourceTextBox"))
};
module.exports = {census, kinds, groups, offBoard};
