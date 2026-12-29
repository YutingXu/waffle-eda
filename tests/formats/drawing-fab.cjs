"use strict";
// Fabrication drawings (app/packages/drawings/drawing-fab.js, drawing-templates.js,
// drawing-views.js, drawing.js):
//   - Drill table with layer pairs (through, blind, buried, microvia), backdrills (span, stop,
//     stub, depth) and slotted holes (length × width, angle, PTH/NPTH), unique symbols & legend
//   - Graphical stackup legend (scaled cross-section, copper oz weights, material/Dk/thickness,
//     total board thickness, and via/backdrill span bars beside the cross-section)
//   - Controlled-impedance table (SE, diff, CPW profiles from board stackup, width, spacing, Z, tol)
//   - Reusable drawing sheet templates (ISO A4/A3, ANSI A/B/C, Fabrication, Assembly, custom save/load/apply)
//   - Title block styles, custom fields, and live special token resolution (=Title, =Revision,
//     =Date, =Sheet, =BoardThickness, =LayerCount, etc.)
//   - Vector PDF and Vector SVG export of fabrication sheets
const assert = require("node:assert/strict");
require("../../app/kernel/runtime/project-session.js");
for (const m of [
  "model", "parts", "spatial", "connectivity", "pcb-appearance", "pcb-pours",
  "stackup", "viastack", "impedance", "sch-appearance", "vectorize", "pcb-text-rich",
  "pcb-text", "canvas", "zip", "board-shape", "variants", "fab-outputs", "bom",
  "rigid-flex", "step-export", "path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans",
  "pdf-fonts", "print", "drawing-fab", "drawing-templates", "drawing-views", "drawing-titleblock-ui", "drawing"
]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}

const A = Waffle;
const DR = WaffleDrawing;
const DV = WaffleDrawingViews;
const FAB = WaffleDrawingFab;
const TPL = WaffleDrawingTemplates;
const P = WafflePDF;
const date = new Date(Date.UTC(2026, 11, 4));
const clone = v => JSON.parse(JSON.stringify(v));
const latin = b => {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return s;
};

// Build a rich 4-layer HDI PCB with through/blind/buried/microvia holes, backdrills,
// plated & non-plated slots, and controlled-impedance profiles.
function makeFabProject() {
  const p = A.project("HDI Sensor");
  p.parameters = {CompanyName: "Waffle Fab Labs", DocumentNumber: "WF-FAB-400", DrawnBy: "Ada"};
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = "MainBoard";
  pcb.outline = [[0, 0], [80, 0], [80, 50], [0, 50]];

  // 4-layer stackup (Signal / GND / PWR / Signal) with drill pairs and impedance profiles
  const st = WaffleStackup.preset("4");
  // Set inner copper to 0.5 oz (0.0175 mm) so copper weights differ visibly
  for (const l of st.layers) {
    if (l.type === "Plane") l.thickness = 0.0175;
  }
  st.drillPairs = [
    {from: "Top", to: "Bottom", name: "Through"},
    {from: "Top", to: "Inner 1", name: "Blind L1-L2"},
    {from: "Inner 1", to: "Inner 2", name: "Buried L2-L3"}
  ];
  st.impedanceProfiles = [
    {
      id: "prof-se50", name: "50Ω Single-Ended", type: "single", target: 50, tolerance: 10,
      layers: {
        Top: {enabled: true, reference: [null, "Inner 1"]},
        Bottom: {enabled: true, reference: ["Inner 2", null]}
      }
    },
    {
      id: "prof-diff90", name: "90Ω USB Diff", type: "diff", target: 90, tolerance: 10,
      layers: {
        Top: {enabled: true, gap: 0.15, reference: [null, "Inner 1"]}
      }
    },
    {
      id: "prof-cpw50", name: "50Ω RF CPW", type: "cpw", target: 50, tolerance: 5,
      layers: {
        Top: {enabled: true, ground: 0.2, reference: [null, "Inner 1"]}
      }
    }
  ];
  pcb.stackup = st;

  // Add diverse drilled features:
  // 1. Through vias (L1-L4), 0.30 mm
  pcb.items.push(
    {id: "v-th-1", kind: "via", x: 10, y: 10, diameter: 0.6, drill: 0.3, net: "GND"},
    {id: "v-th-2", kind: "via", x: 15, y: 10, diameter: 0.6, drill: 0.3, net: "GND"}
  );
  // 2. Blind via (L1-L2), 0.20 mm
  pcb.items.push(
    {id: "v-bl-1", kind: "via", x: 20, y: 10, diameter: 0.45, drill: 0.2, fromLayer: "Top", toLayer: "Inner 1", net: "SIG1"}
  );
  // 3. Laser microvia (L1-L2), 0.10 mm
  pcb.items.push(
    {id: "v-uv-1", kind: "via", x: 24, y: 10, diameter: 0.25, drill: 0.1, fromLayer: "Top", toLayer: "Inner 1", microvia: true, net: "HS1"},
    {id: "v-uv-2", kind: "via", x: 26, y: 10, diameter: 0.25, drill: 0.1, fromLayer: "Top", toLayer: "Inner 1", microvia: true, net: "HS2"}
  );
  // 4. Buried via (L2-L3), 0.25 mm
  pcb.items.push(
    {id: "v-bu-1", kind: "via", x: 30, y: 10, diameter: 0.5, drill: 0.25, fromLayer: "Inner 1", toLayer: "Inner 2", net: "PWR"}
  );
  // 5. Backdrilled through vias (L1-L4, backdrilled from bottom stopping at Inner 1 / L2, stub 0.20 mm, cutter 0.55 mm)
  pcb.items.push(
    {id: "v-bd-1", kind: "via", x: 40, y: 15, diameter: 0.7, drill: 0.3, net: "SERDES_P",
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.2, diameter: 0.55}},
    {id: "v-bd-2", kind: "via", x: 42, y: 15, diameter: 0.7, drill: 0.3, net: "SERDES_N",
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.2, diameter: 0.55}}
  );
  // 6. NPTH mounting holes (L1-L4), 3.20 mm
  pcb.items.push(
    {id: "mh-1", kind: "pad", x: 5, y: 5, w: 3.2, h: 3.2, drill: 3.2, layer: "Multi", shape: "round", plated: false},
    {id: "mh-2", kind: "pad", x: 75, y: 5, w: 3.2, h: 3.2, drill: 3.2, layer: "Multi", shape: "round", plated: false}
  );
  // 7. Plated slotted holes (2.5 × 0.8 mm @ 0° and 3.0 × 1.0 mm @ 90°) + NPTH slot (4.0 × 1.5 mm @ 45°)
  pcb.items.push(
    {id: "sl-pth-1", kind: "pad", x: 60, y: 20, w: 3.5, h: 1.8, drill: 0.8, slotLength: 2.5, angle: 0, layer: "Multi", shape: "oval", plated: true, net: "SHIELD"},
    {id: "sl-pth-2", kind: "pad", x: 60, y: 26, w: 3.5, h: 1.8, drill: 0.8, slotLength: 2.5, angle: 0, layer: "Multi", shape: "oval", plated: true, net: "SHIELD"},
    {id: "sl-pth-3", kind: "pad", x: 68, y: 25, w: 4.0, h: 2.0, drill: 1.0, slotLength: 3.0, angle: 90, layer: "Multi", shape: "oval", plated: true, net: "SHIELD"},
    {id: "sl-npth-1", kind: "pad", x: 50, y: 40, w: 4.0, h: 1.5, drill: 1.5, slotLength: 4.0, angle: 45, layer: "Multi", shape: "oval", plated: false}
  );
  return {project: p, pcb};
}

// ================================================================== 1. Drill table (layer pairs, backdrills, slots)
{
  const {project, pcb} = makeFabProject();
  const doc = DR.create(project, {name: "Fab Pack", template: "fabrication", date});
  project.documents.push(doc);
  const ctx = DR.contextFor(project, doc, {date});
  const G = ctx.geometry({});

  // Every primary hole and slot is counted accurately
  assert.equal(G.holes.length, 14, "expected 14 primary drilled holes & slots");
  assert.equal(G.drill.reduce((n, g) => n + g.count, 0), G.holes.length, "primary drill groups sum to all primary holes");
  assert.equal(G.backdrills.length, 2, "expected 2 backdrill hits");
  assert.equal(G.backdrillGroups.length, 1, "expected 1 backdrill group");

  // Check layer pair spans
  const spans = new Set(G.drill.map(g => g.spanLabel));
  assert(spans.has("L1-L4"), "through span L1-L4 present");
  assert(spans.has("L1-L2"), "blind/microvia span L1-L2 present");
  assert(spans.has("L2-L3"), "buried span L2-L3 present");

  // Check microvia, blind, buried separation
  assert(G.drill.some(g => g.laser && g.spanLabel === "L1-L2" && g.count === 2), "microvia group L1-L2 count=2");
  assert(G.drill.some(g => !g.laser && g.spanKind === "blind" && g.spanLabel === "L1-L2" && g.count === 1), "blind via group L1-L2 count=1");
  assert(G.drill.some(g => g.spanKind === "buried" && g.spanLabel === "L2-L3" && g.count === 1), "buried via group L2-L3 count=1");

  // Check slotted holes (dimensions, angles, plated vs NPTH)
  const slots = G.drill.filter(g => g.slot);
  assert.equal(slots.length, 3, "3 distinct slot groups (0° PTH, 90° PTH, 45° NPTH)");
  const s0 = slots.find(s => Math.abs(s.d - 0.8) < 1e-3 && s.slotAngle === 0);
  assert(s0 && s0.plated && Math.abs(s0.slotLength - 2.5) < 1e-2 && s0.count === 2, "2.5x0.8 @ 0° PTH slot count=2");
  const s90 = slots.find(s => Math.abs(s.d - 1.0) < 1e-3 && s.slotAngle === 90);
  assert(s90 && s90.plated && Math.abs(s90.slotLength - 3.0) < 1e-2 && s90.count === 1, "3.0x1.0 @ 90° PTH slot count=1");
  const sNp = slots.find(s => !s.plated && s.slotAngle === 45);
  assert(sNp && Math.abs(sNp.d - 1.5) < 1e-3 && Math.abs(sNp.slotLength - 4.0) < 1e-2 && sNp.count === 1, "4.0x1.5 @ 45° NPTH slot count=1");

  // Check backdrill group (side, span, stop layer, stub, calculated physical depth)
  const bd = G.backdrillGroups[0];
  assert.equal(bd.side, "Bottom");
  assert.equal(bd.stopLabel, "L2");
  assert.equal(bd.spanLabel, "L4-L3");
  assert.equal(bd.stub, 0.2);
  assert.equal(bd.count, 2);
  assert(bd.depth > 0.5 && bd.depth < 1.6, "calculated backdrill physical depth: " + bd.depth);

  // Check unique symbols across all primary + backdrill groups
  const allSymbols = [...G.drill.map(g => g.symbol), ...G.backdrillGroups.map(g => g.symbol)];
  assert.equal(new Set(allSymbols).size, allSymbols.length, "all drill & backdrill symbols are unique");

  // Check rendered drill table columns & rows
  const drillView = doc.drawing.views.find(v => v.type === "drill-table");
  const tab = DV.tableOf(drillView, ctx);
  assert(tab.head.includes("Layer pair"), "drill table includes Layer Pair column");
  assert(tab.head.includes("Details"), "drill table includes Details column for slots/backdrills");
  assert.equal(tab.rows.length, G.drill.length + G.backdrillGroups.length, "drill table renders primary + backdrill rows");
  assert(tab.rows.some(r => /slot/.test(r[1]) && /45°/.test(r[6])), "slot dimensions and angle appear in table");
  assert(tab.rows.some(r => /Back-drill \(Bottom\)/.test(r[3]) && /Stop L2/.test(r[6]) && /stub ≤0\.20 mm/.test(r[6]) && /depth/.test(r[6])),
    "backdrill stop layer, stub, and depth appear in table");
  assert(tab.foot[4].includes("+2 BD"), "footer counts primary holes and backdrills");
}

// The drawing of a rigid-flex board: regions with their own stacks, bends, stiffeners, thicknesses and the standard for flex.
{
  const S = WaffleStackup, st = S.preset(4), cu = st.layers.filter(S.isCopper), box = (x0, x1) => [[x0, 0], [x1, 0], [x1, 20], [x0, 20]], make = change => {
    const p = A.project("Fold"), b = p.documents.find(d => d.kind === "pcb"); b.outline = box(0, 60);
    b.stackup = S.normalize({version: 1, main: {name: "Rigid 4L"}, layers: st.layers, substacks: [{id: "f", name: "Flex 2L", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], cu)}],
      regions: [{id: "a", name: "Main", stack: "main", points: box(0, 30)}, {id: "b", name: "Tail", stack: "f", points: box(30, 60)}],
      bends: [{id: "n", name: "Fold A", a: [40, 0], b: [40, 20], angle: 90, radius: 2}], stiffeners: [{id: "s", name: "Fingers", side: "Bottom", material: "Polyimide", thickness: .2, points: box(52, 60)}]});
    b.items = [{id: "v", kind: "via", x: 15, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "A"}]; change?.(b);
    return {p, b};
  };
  const draw = ({p, b}, template) => {
    const doc = DR.create(p, {board: b.id, name: "Fold", template, date}); p.documents.push(doc);
    const svg = DR.exportSVG(p, doc.id, {date}), text = typeof svg === "string" ? svg : svg.files.map(f => f.content).join(""), views = doc.drawing.views;
    return {views, texts: [...text.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(m => m[1]), ctx: DR.contextFor(p, doc, {date})};
  };
  const has = (D, test) => D.texts.some(t => test.test(t));
  const full = draw(make(), "fabrication");
  for (const test of [/^Main · Rigid 4L$/, /^Tail · Flex 2L$/, /^Fold A/, /^S1/, /IPC-6013/, /^Bend Fold A: 90 deg toward the top side/, /^Stiffeners: S1 Fingers/]) assert(has(full, test), "drawn: " + test);
  assert(!has(full, /IPC-6012/)); assert(has(full, /^1\.\d+ \/ 0\.\d+ mm$/), "the title block gives both thicknesses");
  const G = full.ctx.geometry({}), legends = full.views.filter(v => v.type === "stackup-legend").map(v => FAB.stackupLegendLayout(G, v, {textWidth: DV.textWidth}));
  assert.deepEqual(legends.map(L => L.rows.filter(r => r.isCu).map(r => r.num)), [["L1", "L2", "L3", "L4"], ["L2", "L3"]], "a legend for each stack, with the layer numbers of the board");
  assert.equal(legends[1].totalThickness, G.stacks[1].thickness);
  const foot = v => DV.box(v, full.ctx)[3], bottom = Math.max(...full.views.filter(v => /legend|impedance/.test(v.type)).map(foot));
  assert(bottom <= full.views.find(v => v.type === "revisions").y, "the tables end above the revisions");
  const table = draw(make(), "fabrication") && DV.tableOf({type: "layer-stack", scale: 1, options: {}}, full.ctx);
  assert.deepEqual(table.heads.map(i => table.rows[i].slice(1, 4)), [["Rigid 4L", "Rigid, 4 layers", "Main"], ["Flex 2L", "Flex, 2 layers", "Tail"]]); assert.equal(table.foot, null);
  // One copper layer on all of the board: one legend, and the thickness of that stack.
  const one = make(b => { b.stackup.substacks[0].layers = S.flexLayers(["Top"], cu); b.stackup.regions = [{id: "b", name: "Tail", stack: "f", points: box(0, 60)}]; S.touch(b); }), single = draw(one, "fabrication");
  assert.equal(single.views.filter(v => v.type === "stackup-legend").length, 1); assert(has(single, /^0\.\d+ mm$/)); assert(has(single, /^1L · 0\./));
  // A rigid board hears nothing of it.
  const rigid = draw(make(b => { b.stackup = S.normalize(S.preset(4)); }), "fabrication"); assert(has(rigid, /IPC-6012/) && !has(rigid, /IPC-6013|Bend|Flex/)); assert.equal(rigid.views.find(v => v.type === "notes").options.flex, undefined);
}

// ================================================================== 2. Graphical stackup legend
{
  const {project} = makeFabProject();
  const doc = DR.create(project, {name: "Stackup Doc", template: "fabrication", date});
  project.documents.push(doc);
  const ctx = DR.contextFor(project, doc, {date});
  const G = ctx.geometry({});
  const legView = doc.drawing.views.find(v => v.type === "stackup-legend");
  assert(legView, "fabrication template includes stackup-legend view");

  const L = FAB.stackupLegendLayout(G, legView, {textWidth: DV.textWidth});
  assert.equal(L.copperCount, 4, "4 copper layers in stackup legend");
  assert(L.totalThickness > 1.4 && L.totalThickness < 1.8, "total thickness ~1.6 mm: " + L.totalThickness);
  assert(L.rows.some(r => r.num === "L1" && r.weight === "1 oz"), "L1 shows 1 oz copper weight");
  assert(L.rows.some(r => r.num === "L2" && r.weight === "0.5 oz"), "L2 shows 0.5 oz copper weight");
  assert(L.rows.some(r => r.kind === "Prepreg" && r.dkStr === "4.2"), "Prepreg material & Dk present");
  assert(L.rows.some(r => r.kind === "Core" && r.dkStr === "4.8"), "Core material & Dk present");
  assert(L.rows.some(r => r.kind === "Solder Mask"), "Solder Mask present");

  // Via & backdrill span bars beside cross-section
  const spanKinds = new Set(L.spans.map(s => s.kind));
  assert(spanKinds.has("through"), "through span bar present");
  assert(spanKinds.has("blind"), "blind span bar present");
  assert(spanKinds.has("microvia"), "microvia span bar present");
  assert(spanKinds.has("buried"), "buried span bar present");
  assert(spanKinds.has("backdrill"), "backdrill span bar present");

  const b = DV.box(legView, ctx);
  assert(b[2] - b[0] > 80 && b[3] - b[1] > 30, "stackup legend bounding box is non-degenerate: " + b);

  // Toggle options (spans off, mil on)
  DR.apply(project, doc, [{op: "set_view", id: legView.id, options: {spans: false, mil: true}}]);
  const L2 = FAB.stackupLegendLayout(G, doc.drawing.views.find(v => v.id === legView.id), {textWidth: DV.textWidth});
  assert.equal(L2.spans.length, 0, "spans option hides span bars");
  assert(L2.head.some(h => /mil/.test(h)), "mil option shows mil thickness column");
}

// ================================================================== 3. Impedance table
{
  const {project} = makeFabProject();
  const doc = DR.create(project, {name: "Impedance Doc", template: "fabrication", date});
  project.documents.push(doc);
  const ctx = DR.contextFor(project, doc, {date});
  const impView = doc.drawing.views.find(v => v.type === "impedance-table");
  assert(impView, "fabrication template includes impedance-table view");

  const tab = DV.tableOf(impView, ctx);
  assert.equal(tab.title, "CONTROLLED IMPEDANCE TABLE");
  assert.deepEqual(tab.head, ["Profile", "Mode", "Layer", "Ref. planes", "Target (Ω)", "Width (mm)", "Spacing (mm)", "Calc. Z (Ω)", "Tol."]);
  assert.equal(tab.rows.length, 4, "2 SE layers + 1 Diff layer + 1 CPW layer = 4 rows");

  const seTop = tab.profiles.find(r => r.name === "50Ω Single-Ended" && r.layer === "Top");
  assert(seTop && seTop.mode === "Single-ended" && seTop.refLabel === "L2", "50Ω SE Top references L2");
  assert(seTop.width > 0.05 && Math.abs(seTop.calcZ - 50) < 2, "50Ω SE solved width & Z: " + JSON.stringify(seTop));

  const diffTop = tab.profiles.find(r => r.name === "90Ω USB Diff");
  assert(diffTop && diffTop.mode === "Differential" && diffTop.gap === 0.15 && Math.abs(diffTop.calcZ - 90) < 2, "90Ω Diff solved cleanly");

  const cpwTop = tab.profiles.find(r => r.name === "50Ω RF CPW");
  assert(cpwTop && cpwTop.mode === "CPW" && cpwTop.ground === 0.2 && cpwTop.gap === null && Math.abs(cpwTop.calcZ - 50) < 2, "50Ω CPW solved cleanly with independent ground field");

  // cpw-diff profile reads gap and ground independently and formats both
  const {project: pDiff, pcb: pcbDiff} = makeFabProject();
  pcbDiff.stackup.impedanceProfiles.push({
    id: "prof-cpwdiff", name: "100Ω CPW Diff", type: "cpw-diff", target: 100, tolerance: 10,
    layers: {Top: {enabled: true, gap: 0.15, ground: 0.25, reference: [null, "Inner 1"]}}
  });
  const diffDoc = DR.create(pDiff, {name: "CPW Diff", template: "fabrication", date});
  pDiff.documents.push(diffDoc);
  const diffImp = DV.tableOf(diffDoc.drawing.views.find(v => v.type === "impedance-table"), DR.contextFor(pDiff, diffDoc, {date}));
  const cpwDiffProf = diffImp.profiles.find(r => r.id === "prof-cpwdiff");
  assert(cpwDiffProf && cpwDiffProf.gap === 0.15 && cpwDiffProf.ground === 0.25, "cpw-diff exposes independent gap and ground");
  const cpwDiffRow = diffImp.rows.find(r => r[0] === "100Ω CPW Diff");
  assert.equal(cpwDiffRow[6], "0.150 / 0.250 (gnd)", "cpw-diff spacing formats both gap and ground");

  // Without WaffleImpedance loaded, impedanceTableData sets within: null and does NOT poison WaffleStackup cache
  const prevImp = globalThis.WaffleImpedance;
  try {
    globalThis.WaffleImpedance = undefined;
    const {project: pNoImp} = makeFabProject();
    const noImpDoc = DR.create(pNoImp, {name: "NoImp", template: "fabrication", date});
    pNoImp.documents.push(noImpDoc);
    const noImpTab = DV.tableOf(noImpDoc.drawing.views.find(v => v.type === "impedance-table"), DR.contextFor(pNoImp, noImpDoc, {date}));
    assert(noImpTab.profiles.length > 0 && noImpTab.profiles.every(r => r.within === null && r.calcZ === null), "unsolved impedance profiles have within: null");
    // Restore solver: stackup cache must NOT be poisoned with cached solver errors!
    globalThis.WaffleImpedance = prevImp;
    const solvedAfter = DV.tableOf(noImpDoc.drawing.views.find(v => v.type === "impedance-table"), DR.contextFor(pNoImp, noImpDoc, {date}));
    assert(solvedAfter.profiles.every(r => r.calcZ > 0 && r.within === true), "restored solver computes impedance without stale cached errors");
  } finally {
    globalThis.WaffleImpedance = prevImp;
  }

  // Empty impedance profiles on a plain 2-layer board
  const plainProj = WaffleParts.example();
  const plainDoc = DR.create(plainProj, {name: "Plain", preset: "empty", date});
  plainProj.documents.push(plainDoc);
  DR.apply(plainProj, plainDoc, [{op: "add_view", type: "impedance-table"}]);
  const emptyTab = DV.tableOf(plainDoc.drawing.views[0], DR.contextFor(plainProj, plainDoc, {date}));
  assert.equal(emptyTab.rows.length, 0);
  assert.match(emptyTab.note, /No controlled-impedance profiles/);
}

// ================================================================== 4. Templates & Title Block Editor + Live Tokens
{
  const {project, pcb} = makeFabProject();

  // Built-in templates list
  const builtins = TPL.listTemplates(project);
  for (const id of ["iso-a4-land", "iso-a4-port", "iso-a3-land", "ansi-a-land", "ansi-b-land", "ansi-c-land", "fabrication", "assembly"]) {
    assert(builtins.some(t => t.id === id), "built-in template present: " + id);
  }

  // Create from ANSI B template
  const ansiDoc = DR.create(project, {name: "ANSI Board", template: "ansi-b-land", date});
  assert.equal(ansiDoc.drawing.sheets[0].size, "ANSI B");
  assert.equal(ansiDoc.drawing.titleBlock.style, "ansi");

  // Create from Fabrication template and verify live token resolution
  const fabDoc = DR.create(project, {name: "Fab Drawing", template: "fabrication", date});
  project.documents.push(fabDoc);
  const ctx = DR.contextFor(project, fabDoc, {date});
  const baseF = DV.titleFields(ctx, 0);
  const resolved = TPL.resolveTitleBlock(ctx, 0, baseF);
  assert.equal(resolved.fields.title, "Fab Drawing — Fabrication", "=Title resolved live");
  assert.equal(resolved.fields.number, "WF-FAB-400", "=DocumentNumber resolved live");
  assert.equal(resolved.fields.revision, "A", "=Revision resolved live");
  assert.equal(resolved.fields.date, "2026-12-04", "=Date resolved live");
  assert.equal(resolved.fields.sheet, "1 of 1", "=Sheet resolved live");
  const cfLayers = resolved.customFields.find(c => c.label === "Layers");
  const cfThick = resolved.customFields.find(c => c.label === "Board thickness");
  const cfCu = resolved.customFields.find(c => c.label === "Outer copper");
  const cfHoles = resolved.customFields.find(c => c.label === "Total holes");
  assert.equal(cfLayers.value, "4", "=LayerCount resolved to 4");
  assert.match(cfThick.value, /^1\.\d{3} mm$/, "=BoardThickness resolved to mm: " + cfThick.value);
  assert.equal(cfCu.value, "1 oz", "=CopperWeight resolved to 1 oz");
  assert.equal(cfHoles.value, "14", "=HoleCount resolved to 14");

  // Cycle protection, unknown tokens, boundary checks (URLs & equations untouched), quoted names
  const cycMap = {a: "=b", b: "=a", name: "Board", "drawn by": "Grace", date: "2026-12-04", scale: "2:1"};
  assert.equal(TPL.resolveTokens("=a / =name / =UnknownTok", cycMap), "=a / Board / =UnknownTok");
  assert.equal(TPL.resolveTokens("https://example.com?date=Date&rev=a R=scale", cycMap), "https://example.com?date=Date&rev=a R=scale", "URLs and equations are not corrupted");
  assert.equal(TPL.resolveTokens('By ="Drawn By" (=name)', cycMap), "By Grace (Board)", "quoted token names with spaces resolve");

  // normalizeTitleBlock returns null when reset to waffle defaults; duplicate fallback cf IDs never collide
  assert.equal(TPL.normalizeTitleBlock({style: "waffle", fields: {}, customFields: []}), null, "default waffle titleBlock normalizes to null");
  const cfNorm = TPL.normalizeTitleBlock({style: "iso", customFields: [{id: "cf2", label: "First", value: "1"}, {label: "Second", value: "2"}, {id: "cf2", label: "Third", value: "3"}]});
  assert.equal(new Set(cfNorm.customFields.map(c => c.id)).size, 3, "duplicate custom field IDs are disambiguated");

  // normalizeTemplate clamps coords/scales, drops invalid view types, and enforces 512 KB JSON limit
  const dirtyTpl = TPL.normalizeTemplate({
    name: "Sanitized",
    views: [
      {type: "board", x: 99999, y: -99999, scale: 9999},
      {type: "bogus-view-type", x: 10, y: 10, scale: 1}
    ]
  });
  assert.equal(dirtyTpl.views.length, 1, "unknown view types are rejected");
  assert.equal(dirtyTpl.views[0].x, 5000);
  assert.equal(dirtyTpl.views[0].y, -5000);
  assert.equal(dirtyTpl.views[0].scale, 100);
  assert.throws(() => TPL.importTemplateJSON('{"name":"Big","description":"' + "x".repeat(520 * 1024) + '"}'), /512 KB/);

  // Edit title block via set_title_block op (ISO style + custom fields + tokens; custom field reads overridden =Company)
  DR.apply(project, fabDoc, [{
    op: "set_title_block",
    titleBlock: {
      style: "iso",
      fields: {title: "=Board — Rev =Revision (${LayerCount}L)", company: "Custom Co", scale: "2:1"},
      customFields: [{id: "c1", label: "Size", value: "=BoardSize"}, {id: "c2", label: "Stack", value: "=BoardThickness"}, {id: "c3", label: "Owner", value: "=Company"}]
    }
  }]);
  const res2 = TPL.resolveTitleBlock(DR.contextFor(project, fabDoc, {date}), 0, DV.titleFields(DR.contextFor(project, fabDoc, {date}), 0));
  assert.equal(res2.style, "iso");
  assert.equal(res2.fields.title, "MainBoard — Rev A (4L)");
  assert.equal(res2.fields.company, "Custom Co");
  assert.equal(res2.fields.scale, "2:1");
  assert.equal(res2.customFields[0].value, "80.0 × 50.0 mm");
  assert.equal(res2.customFields[2].value, "Custom Co", "custom fields resolve overridden tb.fields values");

  // Live update: thicken core dielectric by +0.4 mm -> =BoardThickness updates automatically!
  const beforeThick = parseFloat(res2.customFields[1].value);
  const core = pcb.stackup.layers.find(l => l.type === "Dielectric" && l.dielectric === "Core");
  core.thickness += 0.4;
  const res3 = TPL.resolveTitleBlock(DR.contextFor(project, fabDoc, {date}), 0, DV.titleFields(DR.contextFor(project, fabDoc, {date}), 0));
  const afterThick = parseFloat(res3.customFields[1].value);
  assert(Math.abs(afterThick - (beforeThick + 0.4)) < 1e-3, "live =BoardThickness follows stackup edit");

  // Save, JSON roundtrip, apply, and delete custom template
  const captured = TPL.captureTemplate(project, fabDoc, {name: "My 4L ISO Template", description: "Company standard"});
  const saved = TPL.saveTemplate(project, captured, {scope: "project"});
  assert(TPL.listTemplates(project).some(t => t.id === saved.id && t.name === "My 4L ISO Template"));
  const json = TPL.exportTemplateJSON(saved);
  const reimported = TPL.importTemplateJSON(json);
  assert.equal(reimported.name, "My 4L ISO Template");
  assert.equal(reimported.titleBlock.style, "iso");

  // Apply custom template to another drawing via apply_template op
  const targetDoc = DR.create(project, {name: "Target", preset: "empty", date});
  project.documents.push(targetDoc);
  DR.apply(project, targetDoc, [{op: "apply_template", template: saved.id, replaceViews: true}]);
  assert.equal(targetDoc.drawing.titleBlock.style, "iso");
  assert(targetDoc.drawing.views.some(v => v.type === "stackup-legend"), "applied template restored views");
  assert(targetDoc.drawing.views.some(v => v.type === "impedance-table"), "applied template restored impedance table");

  // Built-in templates cannot be deleted; custom templates can
  assert.throws(() => TPL.deleteTemplate(project, "fabrication"), /cannot be deleted/);
  assert.equal(TPL.deleteTemplate(project, saved.id), true);
  assert(!TPL.listTemplates(project).some(t => t.id === saved.id));

  // Project validation passes cleanly
  assert.doesNotThrow(() => A.validate(clone(project)));
}

// ================================================================== 5. Export to PDF and Vector SVG
{
  const {project} = makeFabProject();
  const doc = DR.create(project, {name: "Full Fabrication", template: "fabrication", date});
  project.documents.push(doc);

  // Vector PDF export
  const pdf = DR.build(project, {documents: [doc.id], date, compress: false});
  assert.equal(pdf.pages.length, 1);
  const counts = P.counts(pdf.pages[0].list);
  assert(counts.paths > 120, "PDF has rich fabrication line work: " + counts.paths);
  assert(counts.text > 100, "PDF has drill, stackup, impedance & title block text: " + counts.text);
  const pdfText = latin(pdf.bytes({compress: false}));
  assert.match(pdfText, /^%PDF-1\.4/);
  assert.deepEqual(DR.build(project, {documents: [doc.id], date}).bytes(), DR.build(project, {documents: [doc.id], date}).bytes(), "PDF is deterministic");

  // Vector SVG export (routed through WafflePDF.recorder + WafflePDF.svg; no duplicate svgRecorder)
  assert.equal(FAB.svgRecorder, undefined, "duplicate svgRecorder removed from WaffleDrawingFab");
  const svg = DR.exportSVG(project, doc, {date});
  assert(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), "valid XML header");
  assert(svg.includes('<svg xmlns="http://www.w3.org/2000/svg" width="420mm" height="297mm" viewBox="0 0 1190.55 841.89">'), "A3 landscape SVG via WafflePDF.svg");
  assert(svg.includes("DRILL TABLE"), "SVG contains Drill Table");
  assert(svg.includes("L1-L4") && svg.includes("L1-L2") && svg.includes("L2-L3"), "SVG contains layer pairs");
  assert(svg.includes("Back-drill (Bottom)") && svg.includes("Stop L2"), "SVG contains backdrill details");
  assert(svg.includes("slot"), "SVG contains slotted holes");
  assert(svg.includes("GRAPHICAL STACKUP LEGEND"), "SVG contains Graphical Stackup Legend");
  assert(svg.includes("0.5 oz") && svg.includes("1 oz"), "SVG contains copper weights");
  assert(svg.includes("CONTROLLED IMPEDANCE TABLE"), "SVG contains Impedance Table");
  assert(svg.includes("90Ω USB Diff"), "SVG contains impedance profile name");
  assert(svg.includes("Full Fabrication — Fabrication"), "SVG contains resolved title block token");
  assert(svg.includes("WF-FAB-400"), "SVG contains document number");
  assert.equal(DR.exportSVG(project, doc, {date}), svg, "SVG export is deterministic");

  // XML 1.0 control characters are stripped cleanly by WafflePDF.svg
  DR.apply(project, doc, [{op: "add_note", text: "Clean\x00Note\x08Text"}]);
  const cleanSvg = DR.exportSVG(project, doc, {date});
  assert(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(cleanSvg), "XML 1.0 control characters are stripped from SVG");

  // Mono SVG export works cleanly too
  const monoSvg = DR.exportSVG(project, doc, {date, color: "mono"});
  assert(monoSvg.includes("GRAPHICAL STACKUP LEGEND"));
}

// ================================================================== 5b. Regressions: revisions overlap, A4 override, backdrill differentiation, drill table options, stackup deduplication & coverlay
{
  const {project, pcb} = makeFabProject();
  // Add a second distinct backdrill from Top and a stacked microvia at the same (x,y) on different spans
  pcb.items.push(
    {id: "v-bd-top", kind: "via", x: 45, y: 15, diameter: 0.7, drill: 0.3, net: "CLK",
      backdrill: {from: "top", toLayer: "Inner 2", stubMax: 0.15, diameter: 0.55}},
    {id: "v-stack-1", kind: "via", x: 35, y: 20, diameter: 0.25, drill: 0.1, fromLayer: "Top", toLayer: "Inner 1", microvia: true, net: "STK"},
    {id: "v-stack-2", kind: "via", x: 35, y: 20, diameter: 0.25, drill: 0.1, fromLayer: "Inner 1", toLayer: "Inner 2", microvia: true, net: "STK"}
  );
  const doc = DR.create(project, {name: "Fab Regressions", template: "fabrication", date});
  project.documents.push(doc);
  const ctx = DR.contextFor(project, doc, {date});
  const G = ctx.geometry({});

  // Backdrill symbols differentiated by side/index (B1, T1) and stacked vias keep distinct IDs
  const bdLabels = new Set(G.backdrillGroups.map(g => g.bdLabel));
  assert(bdLabels.has("B1") && bdLabels.has("T1"), "distinct backdrill labels per side: " + [...bdLabels]);
  const stackedHoles = G.holes.filter(h => Math.abs(h.at[0] - 35) < 1e-3 && Math.abs(h.at[1] - 20) < 1e-3);
  assert.equal(stackedHoles.length, 2, "both stacked microvias present");
  assert.notEqual(stackedHoles[0].id, stackedHoles[1].id, "stacked microvias at same (x,y) keep distinct via IDs");

  // Backdrills still draw when drillSymbols: false
  const boardView = doc.drawing.views.find(v => v.type === "board");
  const recNoSym = P.recorder(420, 297, {});
  DV.paintView(recNoSym.ctx, {...boardView, options: {drillSymbols: false}}, ctx, {paper: "#ffffff", ink: "#000000", muted: "#4a4a4a", faint: "#cfcfcf", dnp: "#c0281e", px: 0});
  assert(recNoSym.list.some(op => op.k === "p" && op.dash && op.dash.length), "backdrill dashed circles draw even when drillSymbols: false");

  // Revisions table never overlaps the 44 mm fabrication title block
  const revView = doc.drawing.views.find(v => v.type === "revisions");
  const revBox = DV.box(revView, ctx);
  const tbRes = TPL.resolveTitleBlock(ctx, 0, DV.titleFields(ctx, 0));
  const sz = DV.sheetSize(doc.drawing.sheets[0]);
  const tbTop = sz.h - sz.margin - tbRes.h;
  assert.equal(tbRes.h, 44, "fabrication title block is 44 mm tall");
  assert(revBox[3] <= tbTop - 5.5, "revisions bottom (" + revBox[3] + ") sits cleanly above 44 mm title block top (" + tbTop + ")");

  // A4 template size override runs before populate() so tables fit inside A4 AND notes & revisions never overlap
  const a4Doc = DR.create(project, {name: "Fab A4", template: "fabrication", size: "A4", date});
  project.documents.push(a4Doc);
  const a4Sum = DR.summary(project, a4Doc, {date});
  assert.equal(a4Sum.sheets[0].size, "A4");
  for (const v of a4Sum.sheets[0].views) {
    assert(v.box && v.box[2] <= a4Sum.sheets[0].width_mm - 9.9, "A4 view " + v.type + " fits horizontally inside A4: " + JSON.stringify(v.box));
  }
  const a4Notes = a4Sum.sheets[0].views.find(v => v.type === "notes");
  const a4Rev = a4Sum.sheets[0].views.find(v => v.type === "revisions");
  assert(a4Notes && a4Rev, "A4 fabrication sheet has both notes and revisions");
  const overlapA4 = a4Notes.box[0] < a4Rev.box[2] && a4Notes.box[2] > a4Rev.box[0] && a4Notes.box[1] < a4Rev.box[3] && a4Notes.box[3] > a4Rev.box[1];
  assert.equal(overlapA4, false, "A4 notes " + JSON.stringify(a4Notes.box) + " and revisions " + JSON.stringify(a4Rev.box) + " do not overlap");

  // Multi-sheet drawing: preset template with replaceViews: true preserves all sheets and other sheets' views/dimensions/callouts
  const msDoc = DR.create(project, {name: "MultiSheet", preset: "full", date});
  project.documents.push(msDoc);
  assert.equal(msDoc.drawing.sheets.length, 2, "full preset creates 2 sheets");
  const sh1Id = msDoc.drawing.sheets[0].id, sh2Id = msDoc.drawing.sheets[1].id;
  const sh2ViewsBefore = msDoc.drawing.views.filter(v => v.sheet === sh2Id).map(v => v.id);
  const sh1ViewsBefore = msDoc.drawing.views.filter(v => v.sheet === sh1Id).map(v => v.id);
  const sh1DimsBefore = msDoc.drawing.dimensions.filter(m => m.sheet === sh1Id).map(m => m.id);
  const sh1CallsBefore = msDoc.drawing.callouts.filter(c => c.sheet === sh1Id).map(c => c.id);
  assert(sh2ViewsBefore.length > 0 && sh1ViewsBefore.length > 0 && sh1DimsBefore.length > 0 && sh1CallsBefore.length > 0);
  // Replace Sheet 1 with assembly preset template -> Sheet 2 preserved untouched
  DR.apply(project, msDoc, [{op: "apply_template", template: "assembly", sheet: sh1Id, replaceViews: true, date}]);
  assert.deepEqual(msDoc.drawing.sheets.map(s => s.id), [sh1Id, sh2Id], "apply_template replaceViews preserves sheet IDs and count");
  assert.deepEqual(msDoc.drawing.views.filter(v => v.sheet === sh2Id).map(v => v.id), sh2ViewsBefore, "Sheet 2 views preserved");
  assert(msDoc.drawing.views.filter(v => v.sheet === sh1Id).some(v => v.type === "assembly"), "Sheet 1 populated with assembly views");
  // Replace Sheet 2 with fabrication preset template (targeting Sheet 2) -> Sheet 1 preserved untouched
  const sh1After = msDoc.drawing.views.filter(v => v.sheet === sh1Id).map(v => v.id);
  DR.apply(project, msDoc, [{op: "apply_template", template: "fabrication", sheet: 2, replaceViews: true, date}]);
  assert.deepEqual(msDoc.drawing.sheets.map(s => s.id), [sh1Id, sh2Id], "targeting Sheet 2 preserves both sheets");
  assert.deepEqual(msDoc.drawing.views.filter(v => v.sheet === sh1Id).map(v => v.id), sh1After, "Sheet 1 views untouched when replacing Sheet 2");
  assert(msDoc.drawing.views.filter(v => v.sheet === sh2Id).some(v => v.type === "stackup-legend"), "Sheet 2 populated with fabrication-full views");
  // Also verify preset template targeting Sheet 2 with A4 size sets sheet size before laying out views
  const a4FabTpl = {...TPL.getTemplate(project, "fabrication"), id: "fab-a4-preset", name: "Fab A4 Preset", builtin: false, size: "A4"};
  DR.apply(project, msDoc, [{op: "apply_template", template: a4FabTpl, sheet: 2, replaceViews: true, date}]);
  const msSum = DR.summary(project, msDoc, {date});
  assert.equal(msSum.sheets[1].size, "A4");
  for (const v of msSum.sheets[1].views) {
    assert(v.box && v.box[2] <= msSum.sheets[1].width_mm - 9.9, "Sheet 2 A4 preset view " + v.type + " fits inside A4");
  }

  // User template storage failure throws cleanly on saveTemplate and deleteTemplate (scope: "user")
  {
    const prevLS = globalThis.localStorage;
    try {
      globalThis.localStorage = {
        getItem: () => JSON.stringify([{version: 1, id: "u-fail", name: "User Tpl", size: "A3", orientation: "landscape"}]),
        setItem: () => { throw new Error("QuotaExceededError"); }
      };
      assert.throws(() => TPL.saveTemplate(project, {name: "Fail User", size: "A4"}, {scope: "user"}),
        /Could not save user template to browser storage\./);
      assert.throws(() => TPL.deleteTemplate(project, "u-fail", {scope: "user"}),
        /Could not delete user template from browser storage\./);
      assert.equal(TPL.deleteTemplate(project, "u-fail"), false, "unscoped delete returns false when user storage write fails");
    } finally {
      globalThis.localStorage = prevLS;
    }
  }

  // svgZipEntries handles colliding names with incrementing suffix & sanitizes control characters
  {
    const entries = DR.svgZipEntries(project, msDoc, {
      multiDoc: true,
      sheets: [
        {doc: {id: "d1", name: "Board\x01A"}, sh: {name: "2-X", svg: "<svg>1</svg>"}},
        {doc: {id: "d2", name: "Board\x01A-1"}, sh: {name: "X", svg: "<svg>2</svg>"}},
        {doc: {id: "d3", name: "Board\x01A"}, sh: {name: "2-X", svg: "<svg>3</svg>"}}
      ]
    });
    assert.equal(entries.length, 3);
    assert.equal(new Set(entries.map(e => e.name)).size, 3, "svgZipEntries produces unique filenames");
    assert(entries.every(e => !/[\u0000-\u001f]/.test(e.name)), "svgZipEntries strips control characters");
    // Explicit collision: identical prefix+index+slug via duplicate doc/sheet name
    const dupEntries = DR.svgZipEntries(project, msDoc, {
      multiDoc: true,
      sheets: [
        {doc: {id: "d1", name: "A"}, sh: {name: "2-X", svg: "<svg>1</svg>"}},
        {doc: {id: "d2", name: "A-1"}, sh: {name: "X", svg: "<svg>2</svg>"}},
        {doc: {id: "d3", name: "A-1-2"}, sh: {name: "X-2", svg: "<svg>3</svg>"}}
      ]
    });
    assert.equal(new Set(dupEntries.map(e => e.name)).size, 3, "svgZipEntries terminates and deduplicates colliding names");
  }

  // Substack span mapping in collectStackupSpans: maps master indices by copper key and skips out-of-substack spans
  {
    const subSpans = FAB.collectStackupSpans(G, ["Inner 1", "Inner 2"]);
    assert(subSpans.some(s => s.from === 0 && s.to === 1 && s.kind === "through"), "buried L2-L3 maps onto Inner 1-Inner 2 substack");
    assert(!subSpans.some(s => s.kind === "blind" || s.kind === "buried"), "Top-Inner 1 blind span skipped on Inner 1-Inner 2 substack");
    assert(!subSpans.some(s => s.kind === "backdrill"), "Bottom-to-Inner 2 backdrill skipped when Bottom is absent from substack");
    // Board with ONLY Top-Inner 1 microvia (no Inner 1-Inner 2 microvia) must NOT map [0,1] onto Inner 1-Inner 2
    const onlyTopUvG = {...G, drill: G.drill.filter(d => d.span[0] === 0 && d.span[1] === 1 && d.laser), backdrillGroups: []};
    const subOnlyFallback = FAB.collectStackupSpans(onlyTopUvG, ["Inner 1", "Inner 2"]);
    assert(!subOnlyFallback.some(s => s.kind === "microvia"), "Top-Inner 1 microvia is NOT falsely mapped onto Inner 1-Inner 2 substack");
  }

  // Deterministic tie-breaker for backdrill groups sharing diameter, span, and side (sorted by stub then stopIdx)
  {
    const tieModel = {
      stack: ["Top", "Inner 1", "Inner 2", "Bottom"],
      drills: [
        {at: [10, 10], d: 0.55, span: [2, 3], backdrill: "bottom", stop: "Inner 2", stub: 0.25},
        {at: [20, 10], d: 0.55, span: [2, 3], backdrill: "bottom", stop: "Inner 1", stub: 0.15},
        {at: [30, 10], d: 0.55, span: [2, 3], backdrill: "bottom", stop: "Inner 2", stub: 0.15}
      ]
    };
    const a1 = FAB.analyzeDrills(tieModel, {items: []}, pcb.stackup);
    const a2 = FAB.analyzeDrills({...tieModel, drills: [...tieModel.drills].reverse()}, {items: []}, pcb.stackup);
    assert.deepEqual(a1.backdrillGroups.map(g => [g.stub, g.stopIdx, g.bdLabel]), [[0.15, 1, "B1"], [0.15, 2, "B2"], [0.25, 2, "B3"]],
      "backdrill groups sort deterministically by stub then stopIdx");
    assert.deepEqual(a2.backdrillGroups.map(g => [g.stub, g.stopIdx, g.bdLabel]), a1.backdrillGroups.map(g => [g.stub, g.stopIdx, g.bdLabel]),
      "backdrill sort order is independent of input drill order");
  }

  // Drill table layerPairs: false hides Layer Pair column WITHOUT dropping backdrills or slots; compact: true preserves them too
  const noPairs = FAB.drillTableData(G, {layerPairs: false});
  assert(!noPairs.head.includes("Layer pair"), "layerPairs: false hides Layer Pair column");
  assert(noPairs.rows.some(r => /Back-drill/.test(r.join(" "))), "layerPairs: false keeps backdrills");
  assert(noPairs.rows.some(r => /slot/.test(r.join(" "))), "layerPairs: false keeps slot geometry");
  const compactTab = FAB.drillTableData(G, {compact: true});
  assert(compactTab.rows.some(r => /Back-drill/.test(r.join(" "))), "compact: true keeps backdrills");
  assert(compactTab.rows.some(r => /slot/.test(r.join(" "))), "compact: true keeps slot geometry");

  // Microvia-only board does NOT duplicate blind + microvia bars for identical span L1-L2
  const {project: pUv, pcb: pcbUv} = makeFabProject();
  pcbUv.items = pcbUv.items.filter(it => it.id !== "v-bl-1");
  const uvDoc = DR.create(pUv, {name: "uV Only", template: "fabrication", date});
  pUv.documents.push(uvDoc);
  const uvG = DR.contextFor(pUv, uvDoc, {date}).geometry({});
  const uvSpans = FAB.collectStackupSpans(uvG, ["Top", "Inner 1", "Inner 2", "Bottom"]);
  const l1l2 = uvSpans.filter(s => s.kind !== "backdrill" && s.from === 0 && s.to === 1);
  assert.equal(l1l2.length, 1, "microvia-only L1-L2 produces a single bar (no duplicate blind bar)");
  assert.equal(l1l2[0].kind, "microvia");

  // Stackup legend distinguishes Coverlay color (amber vs green solder mask) and reserves span label margins
  const flexStack = clone(pcb.stackup);
  flexStack.layers[1] = {type: "Coverlay", name: "Top Coverlay", material: "Polyimide", thickness: 0.0125, dk: 3.4};
  const flexG = {...G, stack: flexStack};
  const flexL = FAB.stackupLegendLayout(flexG, {type: "stackup-legend", x: 10, y: 10, scale: 1, options: {spans: true}}, {textWidth: DV.textWidth});
  assert(flexL.visualStart >= flexL.bodyTop + 4, "stackup legend reserves top margin for span labels");
  const flexRec = P.recorder(420, 297, {});
  FAB.paintStackupLegend(flexRec.ctx, {type: "stackup-legend", x: 10, y: 10, scale: 1, options: {spans: true}}, {geometry: () => flexG}, {paper: "#fff", ink: "#000", muted: "#444", faint: "#ccc", px: 0}, {lw: (e, w) => w, text: () => {}, arrow: () => {}, textWidth: DV.textWidth});
  const flexSvg = P.svg(420, 297, flexRec.list);
  assert(flexSvg.includes("rgb(217,155,38)"), "Coverlay renders in amber polyimide, distinct from green solder mask");

  // DR.normalize preserves titleBlock when WaffleDrawingTemplates is unloaded
  const prevTPL = globalThis.WaffleDrawingTemplates;
  try {
    globalThis.WaffleDrawingTemplates = undefined;
    const norm = DR.normalize({sheets: [{size: "A3"}], titleBlock: {style: "iso", fields: {title: "Kept"}}});
    assert.deepEqual(norm.titleBlock, {style: "iso", fields: {title: "Kept"}}, "normalize keeps titleBlock without WaffleDrawingTemplates");
  } finally {
    globalThis.WaffleDrawingTemplates = prevTPL;
  }
}

// ================================================================== 6. Interactive Title Block Editor & Templates UI
{
  const TBUI = WaffleDrawingTitleBlockUI;
  const {project} = makeFabProject();
  const doc = DR.create(project, {name: "UI Fab", template: "fabrication", date});
  project.documents.push(doc);

  // Minimal DOM + WaffleUIKit harness (runs headless in both Node and JavaScriptCore)
  class MockEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.listeners = {};
      this.className = ""; this.textContent = ""; this.value = ""; this.checked = false; this.open = false;
      this.clientWidth = 500; this.dataset = {}; this.tabIndex = -1; this.parentElement = null;
      this.classList = {add: c => { this.className = (this.className + " " + c).trim(); }};
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...nodes) { for (const n of nodes) if (n) { if (n instanceof MockEl) n.parentElement = this; this.children.push(n); } }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() { this.removed = true; }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === "button" && cur.tagName === "BUTTON") return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    dispatchEvent(ev) {
      const e = {target: this, preventDefault() {}, stopPropagation() {}, ...ev};
      for (const fn of this.listeners[e.type] || []) fn(e);
    }
    click() { this.dispatchEvent({type: "click"}); this.onclick?.({stopPropagation() {}}); }
    focus() { this.dispatchEvent({type: "focus"}); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent({type: "close"}); }
    getContext() { return P.recorder(500, 140, {}).ctx; }
    querySelector(sel) {
      for (const c of this.children) {
        if (c instanceof MockEl) {
          if (sel === "input" && c.tagName === "INPUT") return c;
          if (sel === ".ui-status-text" && c.className.split(/\s+/).includes("ui-status-text")) return c;
          const hit = c.querySelector(sel);
          if (hit) return hit;
        }
      }
      return null;
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c instanceof MockEl) c.findAll(pred, out);
      return out;
    }
  }

  const prevDoc = globalThis.document, prevKit = globalThis.WaffleUIKit, prevEvent = globalThis.Event, prevShell = globalThis.WaffleShell;
  const bodyEl = new MockEl("body");
  globalThis.Event = class { constructor(t) { this.type = t; } };
  globalThis.document = {body: bodyEl, createElement: tag => new MockEl(tag)};
  globalThis.WaffleUIKit = {
    el(tag, cls, text) { const n = new MockEl(tag); n.className = cls || ""; n.textContent = text ?? ""; return n; },
    empty({text} = {}) { const n = new MockEl("div"); n.className = "ui-empty"; n.textContent = text; return n; },
    statusLine(text) {
      const n = new MockEl("div"); n.className = "ui-status-line";
      const s = new MockEl("span"); s.className = "ui-status-text"; s.textContent = text;
      n.append(s);
      return n;
    },
    select(opts, {value, onChange} = {}) {
      const s = new MockEl("select"); s.value = value || ""; s.options = opts;
      s.triggerChange = v => { s.value = v; onChange?.(v); };
      return s;
    },
    field({value, placeholder, label, onInput} = {}) {
      const i = new MockEl("input"); i.value = value || ""; i.placeholder = placeholder || "";
      if (label) i.setAttribute("aria-label", label);
      i.addEventListener("input", () => onInput?.(i.value));
      i.setValue = v => { i.value = v; onInput?.(v); };
      return i;
    },
    button(label, {run} = {}) { const b = new MockEl("button"); b.className = "ui-button"; b.textContent = label; if (run) b.addEventListener("click", run); return b; },
    chip(label, {pressed, onToggle, title} = {}) {
      const b = new MockEl(onToggle ? "button" : "span"); b.className = "ui-chip"; b.textContent = label;
      if (title) b.title = title;
      if (onToggle) {
        b.setAttribute("aria-pressed", String(!!pressed));
        b.addEventListener("click", () => {
          const on = b.getAttribute("aria-pressed") !== "true";
          b.setAttribute("aria-pressed", String(on));
          onToggle(on, b);
        });
      }
      return b;
    },
    iconButton(icon, label, {run} = {}) { const b = new MockEl("button"); b.className = "ui-icon-button"; b.setAttribute("aria-label", label); if (run) b.addEventListener("click", run); return b; },
    chips(items) { const d = new MockEl("div"); d.className = "ui-chips"; d.append(...items); return d; },
    propRow(caption, control) { const r = new MockEl("div"); r.caption = caption; r.append(control); return r; },
    section(title, {actions = []} = {}, ...content) { const s = new MockEl("section"); s.title = title; s.append(...actions, ...content); return s; },
    // The browser kit suite exercises the real list's keys. Here a click picks a template to apply.
    list(rows, {onSelect, followFocus} = {}) {
      const l = new MockEl("div"); l.className = "ui-list"; l.followFocus = followFocus;
      const pick = row => { for (const r of l.children) r.setAttribute("aria-selected", String(r === row)); onSelect?.(row); };
      const append = l.append.bind(l);
      l.append = (...nodes) => { for (const n of nodes) n?.addEventListener?.("click", () => pick(n)); append(...nodes); };
      l.append(...rows);
      return l;
    },
    row({title, run, selected, actions = []} = {}) {
      const r = new MockEl(run ? "button" : "div"); r.className = "ui-row"; r.textContent = title;
      if (!run) r.setAttribute("role", "option");
      if (selected != null) r.setAttribute(run ? "aria-pressed" : "aria-selected", String(!!selected));
      if (run) r.addEventListener("click", run);
      r.append(...actions);
      return r;
    },
    checkbox(label, {checked} = {}) { const w = new MockEl("label"); const i = new MockEl("input"); i.checked = !!checked; w.append(i); return w; }
  };
  // The builder as far as these dialogs use it: head actions, body, status, and actions whose run returning false keeps it open.
  globalThis.WaffleShell = {
    dialog({title, body = [], headActions = [], actions = [], status}) {
      const K = globalThis.WaffleUIKit, d = new MockEl("dialog"), slot = new MockEl("div"), foot = new MockEl("footer");
      d.title = title;
      if (status) slot.append(typeof status === "string" ? K.statusLine(status) : status);
      d.append(...headActions, ...body, slot, foot);
      for (const action of actions) foot.append(K.button(action.label, {run: () => { if (action.run?.(d) !== false) d.close(); }}));
      d.update = ({status: next}) => { if (next !== undefined) slot.replaceChildren(K.statusLine(next)); return d; };
      d.addEventListener("close", () => d.remove());
      d.showModal();
      return d;
    }
  };

  let infoLog = [], redrawn = 0, exportedFiles = [], editRefused = false;
  const host = {
    project: () => project,
    doc: () => doc,
    edit: fn => { if (editRefused) return false; fn(); return true; },
    info: m => infoLog.push(m),
    redraw: () => redrawn++,
    selectDocument: () => {},
    exportFile: async (name, data) => { exportedFiles.push({name, data}); return true; },
    pickFile: async () => ({size: 120, text: async () => JSON.stringify({name: "Picked Tpl", size: "A4", orientation: "landscape"})})
  };

  try {
    // 1. Open Title Block Editor, verify ALL 23 tokens as K.chip (including =BoardThickness),
    //    verify statusLine preserves .ui-status-text, edit Title, add custom field, click Apply
    TBUI.openTitleBlockEditor(host).then(dlg => {
      assert(dlg && dlg.open, "Title Block Editor dialog opened");
      const chips = dlg.findAll(n => n.className === "ui-chip");
      assert.equal(chips.length, TPL.TOKENS.length, "all 23 tokens exposed as .ui-chip controls");
      assert(chips.some(c => c.textContent === "=BoardThickness"), "fab token =BoardThickness exposed");
      assert(chips.some(c => c.textContent === "=HoleCount"), "fab token =HoleCount exposed");
      const styleSel = dlg.findAll(n => n.tagName === "SELECT")[0];
      styleSel.triggerChange("ansi");
      const statusSpan = dlg.findAll(n => n.className === "ui-status-text")[0];
      assert(statusSpan && statusSpan.textContent.includes("Resolved:"), "statusLine preserves .ui-status-text child");
      const titleInput = dlg.findAll(n => n.tagName === "INPUT" && n.getAttribute("aria-label") === "Title")[0];
      titleInput.setValue("Custom =Board ");
      titleInput.focus();
      const revChip = chips.find(n => n.textContent === "=Revision");
      revChip.click();
      assert.equal(titleInput.value, "Custom =Board =Revision", "token chip inserted =Revision into focused field");
      const addFieldBtn = dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Add field")[0];
      addFieldBtn.click();
      // Focus the newly added custom field input, then remove it and click a token chip -> must fall back to Title (not detached input)
      const customValInputs = dlg.findAll(n => n.tagName === "INPUT" && /Custom field .* value/.test(n.getAttribute("aria-label") || ""));
      const lastCustomIn = customValInputs.at(-1);
      lastCustomIn.focus();
      const removeCustomBtns = dlg.findAll(n => n.tagName === "BUTTON" && /^Remove custom field \d+$/.test(n.getAttribute("aria-label")));
      removeCustomBtns.at(-1).click();
      const layerChip = chips.find(n => n.textContent === "=LayerCount");
      layerChip.click();
      assert(titleInput.value.includes("=LayerCount"), "token chip falls back to Title after focused custom input is removed");
      titleInput.setValue("Custom =Board =Revision");
      addFieldBtn.click();
      const applyBtn = dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Apply")[0];
      applyBtn.click();
      assert.equal(dlg.open, false, "dialog closed on Apply");
      assert.equal(dlg.removed, true, "dialog removed on close");
      assert.equal(doc.drawing.titleBlock.style, "ansi");
      assert.equal(doc.drawing.titleBlock.fields.title, "Custom =Board =Revision");
      assert.equal(doc.drawing.titleBlock.customFields.length, 5, "4 fabrication custom fields + 1 newly added");
      assert(redrawn >= 1, "host redrawn after title block update");

      // 2. Check the template picker, save on Enter, a refused edit and the host's export and import hooks.
      return TBUI.openTemplatesDialog(host).then(async tdlg => {
        assert(tdlg && tdlg.open, "Templates dialog opened");
        const rows = tdlg.findAll(n => n.className === "ui-row");
        assert(rows.length >= 8 && rows.every(r => r.tagName === "DIV" && r.getAttribute("role") === "option"),
          "template rows are <div role='option'>");
        assert.equal(rows.filter(r => r.getAttribute("aria-selected") === "true").length, 1, "exactly one template is selected");
        // Built-in templates show their names in sentence case; the stored names stay as they were.
        assert(rows.some(r => r.textContent === "Fabrication drawing") && TPL.getTemplate(project, "fabrication").name === "Fabrication Drawing");
        assert.equal(rows[0].parentElement.followFocus, true, "the template picker requests selection on arrow keys");
        // Refused host.edit must not crash on saved.id
        editRefused = true;
        const saveBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Save current")[0];
        saveBtn.click();
        assert.equal(project.drawingTemplates, undefined, "refused host.edit makes no change");
        editRefused = false;
        // Enter on nameField triggers Save current
        const nameInput = tdlg.findAll(n => n.tagName === "INPUT" && n.getAttribute("aria-label") === "New template name")[0];
        nameInput.dispatchEvent({type: "keydown", key: "Enter"});
        assert.equal(project.drawingTemplates.length, 1, "Enter on nameField saved custom template to project");
        // Verify Export JSON routes through host.exportFile
        const exportBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Export JSON…")[0];
        exportBtn.click();
        await Promise.resolve();
        assert.equal(exportedFiles.length, 1, "Export JSON routed through host.exportFile");
        assert(exportedFiles[0].name.endsWith(".waffle-template.json"));
        // Verify Import JSON routes through host.pickFile
        const importBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Import JSON…")[0];
        importBtn.click();
        await new Promise(r => setTimeout(r, 0));
        assert.equal(project.drawingTemplates.length, 2, "Import JSON routed through host.pickFile");
        // An import read can outlive the template picker.
        host.pickFile = async () => ({text: async () => {
          tdlg.close();
          return JSON.stringify({name: "Late template", size: "A4", orientation: "portrait"});
        }});
        importBtn.click();
        await new Promise(r => setTimeout(r, 0));
        assert.equal(project.drawingTemplates.length, 2, "a dismissed import makes no change");
        const opening = TBUI.openTemplatesDialog(host);
        const copy = structuredClone(project);
        host.project = () => copy;
        assert.equal(await opening, null, "a same-ID replacement cannot inherit the dialog");
        host.project = () => project;
        tdlg = await TBUI.openTemplatesDialog(host);
        // Select ISO A4 Portrait via click & apply
        const isoRow = tdlg.findAll(n => n.tagName === "DIV" && n.textContent === "ISO A4 portrait")[0];
        isoRow.click();
        const applyTplBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Apply to current drawing")[0];
        applyTplBtn.click();
        assert.equal(tdlg.open, false, "Apply to current drawing closes the dialog");
        assert.equal(doc.drawing.sheets[0].size, "A4");
        assert.equal(doc.drawing.sheets[0].orientation, "portrait");
        assert.equal(doc.drawing.titleBlock.style, "iso");
        console.log("drawing-fab ok");
      });
    }).catch(e => {
      console.error(e);
      if (typeof process !== "undefined") process.exitCode = 1;
      throw e;
    }).finally(() => {
      globalThis.document = prevDoc;
      globalThis.WaffleUIKit = prevKit;
      globalThis.Event = prevEvent;
      globalThis.WaffleShell = prevShell;
    });
  } catch (e) {
    globalThis.document = prevDoc;
    globalThis.WaffleUIKit = prevKit;
    globalThis.Event = prevEvent;
    globalThis.WaffleShell = prevShell;
    throw e;
  }
}
