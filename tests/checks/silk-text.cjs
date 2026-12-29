"use strict";

const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const module of ["model", "pcb-appearance", "pcb-text", "vectorize", "pcb-text-rich", "designator-place", "kernel/geometry/mask-openings", "rules", "query-exchange", "nav-common", "drc-view",
  "undo-store", "kernel/records/note-fields"])
  require(appFile(module + ".js"));

require("../support/drc-geometry.cjs");
const R = WaffleRules, scope = source => WaffleQueryExchange.fromAltium(source, {layer: name => name === "Top Overlay" ? "Silk" : name}).scope;
const ink = (id, text, fields = {}) => ({kind: "label", id, text, x: 0, y: 0, size: 6, width: .2, layer: "Silk", ...fields});
const pad = (id, x, y, fields = {}) => ({kind: "pad", id, x, y, w: .2, h: .2, drill: 0, shape: "circle", layer: "Top", maskExpansion: 0, ...fields});
const board = (items, fields = {}) => ({kind: "pcb", items, ...fields});
const rules = R.create();
const silk = rules.list.find(rule => rule.type === "silkToMask");
Object.assign(silk, {scope: scope("IsText"), gap: .2, exposedCopper: false});
const findings = (b, defs = new Map(), project) => R.drc(b, defs, rules, {types: ["silkToMask"], scopes: true, project});
const hits = result => result.violations.map(v => [v.id, v.otherId]).sort();
const close = (actual, want) => assert.ok(Math.abs(actual - want) < 1e-6, actual + " differs from " + want);

// An O touches the leg beside one pad. The hole, the gap between the two
// characters, and the opposite film do not contain ink. All strokes of O H
// represent one text primitive for the two-object rule.
const visibleInk = board([
  ink("legend", "O H"),
  pad("near", -.33, -3),
  pad("hole", 2, -3),
  pad("space", 6, -3),
  pad("back", -.33, -3, {layer: "Bottom"}),
  pad("tent", 4, -3, {tent: {top: true}}),
  ink("blank", "  ", {x: 20}),
  pad("under-blank", 20, 0)
]);
let result = findings(visibleInk);
assert.deepEqual(hits(result), [["legend", "near"]]);
close(result.violations[0].actual, .13);
assert.ok(!result.emptyScopes.some(entry => entry.id === silk.id));

// An imported outline rule asks for complete overlay ink. It does not cause
// the existing line-to-mask pass and the text-to-mask pass to count the same line.
{
  const combined = R.create();
  const mask = combined.list.find(rule => rule.type === "silkToMask");
  Object.assign(mask, {gap: .2, exposedCopper: false});
  combined.list.push({id:"imported-edge",type:"boardOutlineClearance",name:"Imported edge",enabled:true,priority:1,
    scope:WaffleDesignQueryRecord.selector("all"),includeOverlay:true,gap:.25});
  const track = {id:"overlay-track",kind:"graphic",layer:"Silk",width:.2,points:[[-.8,4],[-.8,6]]};
  const outline = [[-1,-10],[25,-10],[25,10],[-1,10]];
  const doc = board([...visibleInk.items, track, pad("track-pad", -.7, 5)], {outline});
  const both = R.drc(doc, new Map(), combined, {types:["silkToMask","boardOutlineClearance"]});
  assert.ok(both.violations.some(v => v.type === "boardOutlineClearance" && v.id === track.id));
  assert.deepEqual(hits({violations:both.violations.filter(v => v.type === "silkToMask")}),
    [["legend","near"],["overlay-track","track-pad"]]);
}

// Headless outline clearance uses the fine physical arc even without Board Shape.
{
  const outlineRules=R.create(), arc={kind:"arc",c:[4,4],r:3.81,start:48.65,end:139.1,ccw:true};
  const graphic={kind:"graphic",id:"close-arc",layer:"Silk",width:.2,arc,points:Waffle.arcProjection(arc)};
  outlineRules.list.push({id:"outline-arc",type:"boardOutlineClearance",name:"Outline arc",enabled:true,priority:1,
    scope:WaffleDesignQueryRecord.selector("all"),includeOverlay:true,gap:.091});
  const oldBoardShape=globalThis.WaffleBoardShape;
  try {
    globalThis.WaffleBoardShape=undefined;
    const {violations}=R.drc(board([graphic],{outline:[[0,0],[0,11],[12,11],[12,0]]}),new Map(),outlineRules,{types:["boardOutlineClearance"]});
    assert.deepEqual(violations.map(v=>v.id),["close-arc"]);
    assert.ok(Math.abs(violations[0].actual-.09)<1e-5,"the true arc is .09 mm from the edge");
  } finally { globalThis.WaffleBoardShape=oldBoardShape; }
}

// Ordinary traced and filled legend geometry shares its physical edges with
// the resolved film while the outline check keeps its established default pen.
{
  const outlineRules=R.create();
  outlineRules.list.push({id:"polygonal-ink",type:"boardOutlineClearance",name:"Polygonal overlay",enabled:true,priority:1,
    scope:WaffleDesignQueryRecord.selector("all"),includeOverlay:true,gap:.34});
  const shape=(id,points,extra={})=>({id,kind:"graphic",layer:"Silk",points,...extra});
  const polygon=(x,y)=>[[x,y],[x+.6,y],[x+.6,y+1],[x,y+1]];
  const items=[
    shape("trace",[[4,.38],[6,.38]],{width:.2}),
    shape("default-pen",[[8,.41],[9,.41]]),
    shape("filled",polygon(.29,2),{fill:true}),
    shape("outlined-fill",polygon(.41,4),{fill:true,strokeOutline:true,width:.22}),
    shape("keepout",polygon(.02,6),{fill:true,keepout:true}),
    {id:"rotated-overlay",kind:"part",def:"overlay",ref:"U1",x:1,y:8,angle:90,layer:"Bottom",showRef:false}
  ];
  const defs=new Map([["overlay",{id:"overlay",footprint:{pads:[],shapes:[
    {kind:"path",layer:"Bottom silk",width:.2,points:[[0,.65],[2,.65]]}
  ]}}]]);
  const doc=board(items,{outline:[[0,0],[20,0],[20,20],[0,20]]});
  const result=R.drc(doc,defs,outlineRules,{types:["boardOutlineClearance"]});
  assert.deepEqual(result.violations.map(v=>v.id).sort(),["default-pen","filled","outlined-fill","rotated-overlay","trace"]);
  for(const [id,gap] of [["trace",.28],["default-pen",.32],["filled",.29],["outlined-fill",.30],["rotated-overlay",.25]])
    close(result.violations.find(v=>v.id===id).actual,gap);
}

// The native contour owns the optional outline stroke even when its stored
// display polygon does not sample the extreme of the curve.
{
  require(appFile("board-shape.js"));
  const outlineRules=R.create(), arc={kind:"arc",c:[1.35,5],r:1,start:45,end:45,ccw:true};
  const points=Waffle.arcProjection(arc,90).slice(0,-1);
  const region={kind:"graphic",id:"curved-region",layer:"Silk",width:.4,fill:true,points,strokeOutline:true,
    regionShape:{version:1,contour:[arc],cutouts:[],sig:WaffleBoardShape.signature(points)}};
  outlineRules.list.push({id:"outline-region",type:"boardOutlineClearance",name:"Curved overlay region",enabled:true,priority:1,
    scope:WaffleDesignQueryRecord.selector("all"),includeOverlay:true,gap:.2});
  const outline=[[0,0],[0,10],[10,10],[10,0]], check=item=>
    R.drc(board([item],{outline}),new Map(),outlineRules,{types:["boardOutlineClearance"]}).violations;
  const violations=check(region);
  assert.deepEqual(violations.map(v=>v.id),[region.id]);
  assert.ok(Math.abs(violations[0].actual-.15)<1e-5,"the native outline's centreline is .35 mm from the edge");
  assert.deepEqual(check({...region,strokeOutline:false}),[],"the unoutlined region is .35 mm from the edge");
}

// The legacy graphical clearance pass still measures the 24-facet projection.
{
  const strokeRules=R.create(), mask=strokeRules.list.find(rule=>rule.type==="silkToMask");
  Object.assign(mask,{gap:.13,exposedCopper:false});
  const part={kind:"part",id:"ring",def:"ring",ref:"U1",x:5,y:5,showRef:false};
  const defs=new Map([["ring",{id:"ring",footprint:{pads:[],shapes:[{kind:"circle",x:0,y:0,r:1,width:.2,style:"silk"}]}}]]);
  const doc=board([part,pad("opening",6.25,5,{w:.1,h:.1})]);
  const result=R.drc(doc,defs,strokeRules,{types:["silkToMask"]});
  assert.equal(result.stats.silk,24);
  assert.deepEqual(hits(result),[["ring","opening"]]);
  close(result.violations[0].actual,.1);
}

// Zero stroke width uses the plotter's default width, including its round caps.
// A negative expansion changes the radius of a round mask aperture.
result = findings(board([ink("default-width", "L", {width: 0}), pad("opened", -.93, -3, {w: .8, h: .8, maskExpansion: -.1})]));
assert.deepEqual(hits(result), [["default-width", "opened"]]);
close(result.violations[0].actual, .13);

// On a square land, an expanded mask reaches a corner differently from a
// constant offset of the copper outline. Exposed copper still uses the land.
const surface = board([ink("corner", "I", {angle: 180}), pad("square", -3.8, 6.8, {shape: "rect", w: 1, h: 1, maskExpansion: .2})]);
result = findings(surface);
assert.deepEqual(hits(result), [["corner", "square"]]);
close(result.violations[0].actual, Math.SQRT2 * .1 - .1);
silk.exposedCopper = true;
assert.deepEqual(hits(findings(surface)), []);
delete silk.exposedCopper;
result = findings(surface);
close(result.violations[0].actual, Math.SQRT2 * .3 - .1 - .2);
silk.exposedCopper = false;

// Distinct pin apertures on the same component keep distinct identities.
const footprintPads = new Map([["two-pads", {id: "two-pads", footprint: {
  shapes: [], pads: [pad("local-a", 0, -3, {number: "1"}), pad("local-b", 4, -3, {number: "2"})]
}}]]);
const hiddenRef = {kind: "part", id: "both-pads", def: "two-pads", ref: "U1", showRef: false, x: 0, y: 0};
result = findings(board([ink("one-label", "O"), hiddenRef]), footprintPads);
assert.equal(result.violations.length, 2);
assert.deepEqual(new Set(result.violations.map(v => v.subject.legendPrimitive)), new Set(["label/pad:0", "label/pad:1"]));

// The component's own annotation rules and local frame determine printed ink.
// Bottom text mirrors by layer before the component rotates 90 degrees.
const defs = new Map([["part", {id: "part", footprint: {pads: [], shapes: []}}]]);
const annotations = [
  {field: "ref", at: [0, 0], angle: 0, size: 6, width: .2, layer: "Bottom silk"},
  {field: "value", at: [10, 0], angle: 0, size: 6, width: .2, layer: "Bottom silk"}
];
const part = {kind: "part", id: "owner", def: "part", ref: "O", value: "H", x: 20, y: 20, angle: 90, layer: "Bottom", boardLabels: annotations, showValue: false};
const placements = [
  pad("reference", 23, 15.8, {layer: "Bottom"}),
  pad("reference-unmirrored", 23, 24, {layer: "Bottom"}),
  pad("reference-other-face", 23, 15.8),
  pad("comment", 23, 25.8, {layer: "Bottom"})
];
assert.deepEqual(hits(findings(board([part, ...placements]), defs)), [["owner", "reference"]]);
assert.deepEqual(hits(findings(board([{...part, showValue: true, showRef: false}, ...placements]), defs)), [["owner", "comment"]]);

// Component placeholders, managed references, and project values all use
// the legend they actually print.
const alternate = new Map([["part", {id: "part", footprint: {
  pads: [], shapes: [{kind: "text", text: ".Comment", x: 0, y: 0, size: 6, width: .2, style: "silk"}]
}}]]);
const plainPart = {kind: "part", id: "part-owner", def: "part", ref: "R1", value: "L", x: 40, y: 40, showRef: false};
assert.deepEqual(hits(findings(board([plainPart, pad("printed-comment", 40, 37)]), alternate)), [["part-owner", "printed-comment"]]);
const managed = {...plainPart, ref: "L", showRef: true, designator: {x: 0, y: 0, angle: 0, height: 6}};
result = findings(board([managed, pad("printed-ref", 38, 40)]), defs);
assert.deepEqual(hits(result), [["part-owner", "printed-ref"]]);
assert.equal(result.violations[0].subject.legendPrimitive, "reference");
assert.deepEqual(hits(findings(board([{...managed, showRef: false}, pad("printed-ref", 38, 40)]), defs)), []);
assert.deepEqual(hits(findings(board([ink("parameter", ".Legend"), pad("resolved", 0, -3)]), defs,
  {parameters: {Legend: "L"}})), [["parameter", "resolved"]]);

// A filled glyph has ink strictly inside its outline but a clear counter.
WafflePCBText.setGlyphSource({
  available: () => true, metrics: () => ({cap: 1, descent: 0, cell: 1}), advance: (_font, text) => text.length,
  glyph: () => [{outer: [[0, -1], [1, -1], [1, 0], [0, 0]],
    holes: [[[.25, -.75], [.25, -.25], [.75, -.25], [.75, -.75]]]}]
});
result = findings(board([
  ink("filled", "O", {font: "truetype", family: "Test font"}),
  pad("in-counter", 3, -3),
  pad("counter-edge", 1.7, -3),
  pad("in-ink", .75, -3)
]));
assert.deepEqual(hits(result), [["filled", "counter-edge"], ["filled", "in-ink"]]);
close(result.violations.find(v => v.otherId === "counter-edge").actual, .1);
close(result.violations.find(v => v.otherId === "in-ink").actual, 0);

// Only the land for the film on this face can contribute. A concave
// custom land cannot intersect ink in the empty part of its bounding box.
const top = ink("top", "L", {x: 30}), bottom = ink("bottom", "L", {x: 32, layer: "Bottom silk"});
result = findings(board([top, bottom, pad("stack", 31, -3, {
  w: 4, h: 1, drill: .25, shape: "rect", layer: "Multi", stackMode: "tmb",
  padStack: {Top: {w: 1, h: 1}, Bottom: {w: 4, h: 1}}
})]));
assert.deepEqual(hits(result), [["bottom", "stack"]]);
const profile = {w: 4, h: 4, shape: "custom", poly: [[-2,-2],[2,-2],[2,-1],[-1,-1],[-1,2],[-2,2]]};
result = findings(board([
  ink("custom-notch", "-", {x: 20, y: 20, size: 1}),
  ink("custom-arm", "-", {x: 18.3, y: 20, size: 1}),
  pad("custom", 20, 20, profile)
]));
assert.deepEqual(hits(result), [["custom-arm", "custom"]]);

// Scope stays attached to the legend primitive, rather than to its parent,
// and the higher-priority rule determines the threshold.
const special = {...silk, id: "scoped-legend", name: "Scoped legend", priority: 1, gap: .12,
  scope: scope("IsText And OnLayer('Top Overlay')")};
silk.priority = 2;
rules.list.push(special);
assert.deepEqual(hits(findings(visibleInk)), []);
special.gap = .14;
result = findings(visibleInk);
assert.deepEqual(hits(result), [["legend", "near"]]);
assert.equal(result.violations[0].ruleId, special.id);

// The annotation lies far from its component. A pad edit in that remote
// area still gives online DRC the same neighbourhood as a full rule check.
const remote = {...plainPart, ref: "L", x: 0, y: 0, showRef: true,
  boardLabels: [{field: "ref", at: [100, 0], angle: 0, size: 6, width: .2, layer: "Silk"}]};
const edited = pad("moving-pad", 102, -3);
const updateBoard = board([remote, edited]);
const live = WaffleDRCView.online(), resolver = WaffleResolvedGeometry, receipts = WaffleGeometryReceipts;
let scans = 0, bounds = 0;
globalThis.WaffleGeometryReceipts = {...receipts,boardItemBounds(project,doc,defs) {
  scans++;
  // (The scan is kept from pass to pass: each box is compared with the board as it is when it is read.)
  const read = receipts.boardItemBounds(project,doc,defs);
  return item => {
    bounds++;
    const box = read(item), reference = resolver.read({kind:"snapshot",project,root:doc,
      revision:{kind:"snapshot",projectId:project.id,rootId:doc.id,generation:"bounds" + bounds}});
    assert.deepEqual(box,receipts.ownerBounds(reference,{documentId:doc.id,instancePath:[],kind:"item",id:item.id}));
    return box;
  };
}};
try {
  assert.deepEqual(hits(live.update(updateBoard, defs, rules)), []);
  assert.deepEqual([scans,bounds],[1,2],"one scan supplies both initial bounds");
  edited.x = 100;
  const incremental = live.update(updateBoard, defs, rules);
  assert.equal(incremental.mode, "incremental");
  assert.deepEqual(hits(incremental), hits(findings(updateBoard, defs)));
  assert.deepEqual(hits(incremental), [["part-owner", "moving-pad"]]);
  assert.equal(live.update(updateBoard,defs,rules).mode,"none");
  assert.deepEqual([scans,bounds],[1,3],"the edit resolves just the edited owner, with the same scan, and an unchanged call resolves nothing");

  delete globalThis.WaffleGeometryReceipts;
  edited.x = 102;
  const cold = live.update(updateBoard,defs,rules);
  assert.equal(cold.why,"geometry unavailable");
  assert.deepEqual(hits(cold),hits(findings(updateBoard,defs)));
} finally {
  globalThis.WaffleGeometryReceipts = receipts;
}

// A text that shows another part's field (U1.Value) prints that part's value. Online DRC checks it
// again when the part changes, as a full check does, and clears the finding when the value is put
// back: with the engine's own journal, and with the editor's (the undo store and the resolved board
// geometry, whose view of the text must be a fresh snapshot's). The text is a board label, or a
// footprint's text; the part shown is on the board, or (the board label) the schematic's U1; the
// field is its value, or its library part's parameter (MPN) when that part is used on the board or
// only on the schematic.
{
  const lib = new Map([["pkg", {id: "pkg", parameters: {MPN: "1"}, footprint: {pads: [{number: "1", x: 0, y: 0, w: .5, h: 1, shape: "rect", layer: "Top"}], shapes: []}}],
    ["sch-only", {id: "sch-only", parameters: {MPN: "1"}, footprint: {pads: [], shapes: []}}],
    ["host", {id: "host", footprint: {pads: [], shapes: [{kind: "text", text: "U1.Value", x: 0, y: 0, size: 1, width: .2, layer: "Silk", justify: "bottom-left"}]}}]]);
  const make = where => {
    const owner = {kind: "part", id: "u1", ref: "U1", value: "1", def: "pkg", x: 0, y: 0, layer: "Top", pinNets: {"1": "A"}};
    const field = where === "library" || where === "schematic library" ? "U1.MPN" : "U1.Value";
    const shows = where === "footprint" ? {kind: "part", id: "shows", ref: "H1", def: "host", x: 10, y: 0, layer: "Top", showRef: false} : ink("shows", field, {x: 10, size: 1, justify: "bottom-left"});
    const doc = {kind: "pcb", id: "shown", name: "Shown", items: [owner, {kind: "part", id: "u2", ref: "U2", value: "2", def: "pkg", x: 17, y: .5, layer: "Top", pinNets: {"1": "B"}}, shows]};
    const sheet = {kind: "schematic", id: "sheet", name: "Sheet", items: [{kind: "part", id: "s1", ref: "U1", value: "1", def: where === "schematic library" ? "sch-only" : "pkg", x: 0, y: 0}]};
    const library = JSON.parse(JSON.stringify([...lib.values()])), defs = new Map(library.map(def => [def.id, def]));
    const project = {id: "shown", documents: where === "schematic" || where === "schematic library" ? [sheet, doc] : [doc], library};
    const edits = {schematic: {doc: sheet, item: sheet.items[0]}, library: {def: defs.get("pkg")}, "schematic library": {def: defs.get("sch-only")}}[where] ?? {doc, item: owner};
    return {doc, defs, project, edits, set: value => { if (edits.def) edits.def.parameters.MPN = value; else edits.item.value = value; }};
  };
  const shown = result => hits({violations: result.violations.filter(v => v.type === "silkToMask")});
  const steps = (what, {doc, defs, project, set}, update, incremental) => {
    assert.deepEqual(shown(update(false)), [], what);
    for (const [value, want] of [["1000000000000", [["shows", "u2"]]], ["1", []]]) {
      set(value);
      const result = update(true), at = what + " = " + value;
      if (incremental) assert.equal(result.mode, "incremental", at + ": no full check (" + result.why + ")");
      assert.deepEqual(shown(result), want, at);
      assert.deepEqual(shown(result), hits(findings(doc, defs, project)), at + ": as a full check");
    }
  };
  for (const where of ["board", "footprint"]) {
    const example = make(where), {doc, defs, project, edits} = example, engine = WaffleDRCView.online();
    let at = 0;
    steps(where + " (engine's journal)", example, edited => engine.update(doc, defs, rules, edited ? {from: at, to: ++at, project, ids: new Set([edits.item.id]), items: new Map([[edits.item.id, edits.item]])} : {to: ++at, project}), true);
  }
  // A library edit checks the board again whole; so does a schematic edit, without the board geometry.
  for (const where of ["board", "footprint", "schematic", "library", "schematic library"]) for (const editor of [false, true]) {
    const U = WaffleUndoStore, J = WaffleJournal, G = WaffleResolvedGeometry, example = make(where), {doc, defs, project, edits} = example, engine = WaffleDRCView.online();
    U.reset(); J.touch(project); J.sync(project);
    const text = {documentId: doc.id, instancePath: [], kind: "item", id: "shows"};
    steps(where + (editor ? " (editor)" : " (undo journal)"), example, edited => {
      if (edited) J.record(project, edits.def ? {library: [edits.def]} : {doc: edits.doc, items: [edits.item]});
      const from = engine.at(), changes = J.recordedChanges(doc, from, 8192), v = J.documentVersions(doc, project, true);
      const geometry = editor ? G.read({kind: "editor", project, root: doc}) : undefined;
      if (geometry) assert.deepEqual(receipts.ownerBounds(geometry, text), receipts.ownerBounds(G.read({kind: "snapshot", project, root: doc, revision: geometry.revision}), text), where + ": the text as resolved now");
      return engine.update(doc, defs, rules, {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library, v.others].join("/"),
        library: v.library, pours: v.pours, floor: v.floor, project, journal: J, geometry});
    }, where === "board" || where === "footprint" || where === "schematic" && editor);
  }
}

// Text on a copper layer is copper of no net, measured as plotted (Altium's Clearance applies to text on
// a signal layer). A board label over pads of two nets is reported against each; a pad near its ink is
// reported at the ink's distance; a footprint text and a designator placed on copper are their part's.
// Text against other text, against copper of no net, or on another layer is not measured; copper of no
// net (the loose pad) is measured against the nets' copper.
{
  require(appFile("drc-certs.js"));
  const clear = R.create(), CR = clear.list.find(rule => rule.type === "clearance");
  CR.gap = .2;
  // "I" (stroke font, 1 mm, .2 mm pen): bars at y 0 and y -1 from x 1/6 to 1/2, a stem at x 1/3.
  const text = (id, fields = {}) => ({kind: "label", id, text: "I", x: 0, y: 0, size: 1, width: .2, layer: "Top", justify: "bottom-left", ...fields});
  const land = (id, net, x, y, fields = {}) => ({kind: "pad", id, net, number: "1", x, y, w: .4, h: .4, shape: "rect", layer: "Top", drill: 0, ...fields});
  const clearance = (doc, defs = new Map(), set = clear) => R.drc(doc, defs, set, {types: ["clearance"]});
  const pairsOf = result => result.violations.map(v => [v.id, v.otherId, Math.round(v.actual * 1e6) / 1e6]).sort();
  const items = [text("bridge"), land("a", "A", .33, 0), land("b", "B", .33, -1), land("near", "E", .95, -1), land("far", "C", 3, 0),
    land("under", "D", .33, -.5, {layer: "Bottom"}), land("loose", "", .33, -.5), text("over", {x: .1})];
  const doc = board(items, {id: "copper-text"});
  let result = clearance(doc);
  assert.deepEqual(pairsOf(result), [["a", "loose", .1], ["a", "over", 0], ["b", "loose", .1], ["b", "over", 0], ["bridge", "a", 0], ["bridge", "b", 0], ["bridge", "near", .15], ["near", "over", .05]]);
  assert.equal(result.violations.find(v => v.otherId === "near" && v.id === "bridge").title, 'Text "I" (Top Layer) ↔ Pad 1 (Top Layer) E');
  // The rule a text answers to is the one an object of no net meets: here the matrix's Text to SMD Pad cell.
  const matrix = JSON.parse(JSON.stringify(clear));
  matrix.list.find(rule => rule.type === "clearance").objects = {"smd-text": .3};
  assert.deepEqual(pairsOf(clearance(board([text("cell"), land("pad", "A", 1.05, 0)]), new Map(), matrix)), [["cell", "pad", .25]]);
  assert.deepEqual(pairsOf(clearance(board([text("cell"), land("pad", "A", 1.05, 0)]))), []);
  // Footprint text and an annotation (the designator "I") on a copper layer belong to their part.
  const defs = new Map([["mark", {id: "mark", footprint: {pads: [], shapes: [{kind: "text", text: "I", x: 0, y: 0, size: 1, width: .2, layer: "Top", justify: "bottom-left"}]}}],
    ["plain", {id: "plain", footprint: {pads: [], shapes: []}}]]);
  const parts = board([{kind: "part", id: "marked", def: "mark", ref: "M1", x: 10, y: 0, layer: "Top", showRef: false}, land("by-mark", "A", 10.33, 0),
    {kind: "part", id: "named", def: "plain", ref: "I", x: 20, y: 0, layer: "Top", boardLabels: [{field: "ref", at: [0, 0], angle: 0, size: 1, width: .2, layer: "Top"}]},
    land("by-name", "A", 20.33, 0)]);
  assert.deepEqual(pairsOf(clearance(parts, defs)), [["marked", "by-mark", 0], ["named", "by-name", 0]]);
  // Online DRC finds them through the same extraction: a pad moved under the text, and back.
  const live = WaffleDRCView.online(), copper = result => hits({violations: result.violations.filter(v => v.type === "clearance")});
  assert.deepEqual(copper(live.update(doc, defs, clear)), hits(result));
  const far = items.find(item => item.id === "far");
  for (const [x, want] of [[.5, [["bridge", "far"], ["far", "loose"], ["far", "over"]]], [3, []]]) {
    far.x = x;
    const next = live.update(doc, defs, clear);
    assert.equal(next.mode, "incremental", next.why);
    assert.deepEqual(copper(next), hits(clearance(doc)));
    assert.deepEqual(copper(next).filter(pair => pair.includes("far") && !pair.includes("a")), want);
  }
  // The margin certificates for Clearance give the batch check's results.
  const store = WaffleDRCCerts.create(doc, defs, clear);
  assert.deepEqual(store.violations().map(v => [v.id, v.otherId]).sort(), hits(result));
}

// The legend pass pairs ink with openings only (its split): two texts over each other and two
// pads side by side are never measured against each other.
assert.deepEqual(hits(findings(board([ink("one", "O H"), ink("two", "O H"), pad("near", -.33, -3), pad("beside", -.33, -3.25)]))),
  [["one", "beside"], ["one", "near"], ["two", "beside"], ["two", "near"]]);

console.log("PASS silk-to-mask uses plotted legend ink and authored per-face apertures");
