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
  assert(tab.head.includes("Layer Pair"), "drill table includes Layer Pair column");
  assert(tab.head.includes("Details"), "drill table includes Details column for slots/backdrills");
  assert.equal(tab.rows.length, G.drill.length + G.backdrillGroups.length, "drill table renders primary + backdrill rows");
  assert(tab.rows.some(r => /slot/.test(r[1]) && /45°/.test(r[6])), "slot dimensions and angle appear in table");
  assert(tab.rows.some(r => /Backdrill \(Bottom\)/.test(r[3]) && /Stop L2/.test(r[6]) && /stub ≤0\.20 mm/.test(r[6]) && /depth/.test(r[6])),
    "backdrill stop layer, stub, and depth appear in table");
  assert(tab.foot[4].includes("+2 BD"), "footer counts primary holes and backdrills");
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
  assert.deepEqual(tab.head, ["Profile", "Mode", "Layer", "Ref. Planes", "Target (Ω)", "Width (mm)", "Spacing (mm)", "Calc. Z (Ω)", "Tol."]);
  assert.equal(tab.rows.length, 4, "2 SE layers + 1 Diff layer + 1 CPW layer = 4 rows");

  const seTop = tab.profiles.find(r => r.name === "50Ω Single-Ended" && r.layer === "Top");
  assert(seTop && seTop.mode === "Single-ended" && seTop.refLabel === "L2", "50Ω SE Top references L2");
  assert(seTop.width > 0.05 && Math.abs(seTop.calcZ - 50) < 2, "50Ω SE solved width & Z: " + JSON.stringify(seTop));

  const diffTop = tab.profiles.find(r => r.name === "90Ω USB Diff");
  assert(diffTop && diffTop.mode === "Differential" && diffTop.gap === 0.15 && Math.abs(diffTop.calcZ - 90) < 2, "90Ω Diff solved cleanly");

  const cpwTop = tab.profiles.find(r => r.name === "50Ω RF CPW");
  assert(cpwTop && cpwTop.mode === "CPW" && cpwTop.gap === 0.2 && Math.abs(cpwTop.calcZ - 50) < 2, "50Ω CPW solved cleanly");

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
  const cfThick = resolved.customFields.find(c => c.label === "Board Thickness");
  const cfCu = resolved.customFields.find(c => c.label === "Outer Copper");
  const cfHoles = resolved.customFields.find(c => c.label === "Total Holes");
  assert.equal(cfLayers.value, "4", "=LayerCount resolved to 4");
  assert.match(cfThick.value, /^1\.\d{3} mm$/, "=BoardThickness resolved to mm: " + cfThick.value);
  assert.equal(cfCu.value, "1 oz", "=CopperWeight resolved to 1 oz");
  assert.equal(cfHoles.value, "14", "=HoleCount resolved to 14");

  // Cycle protection & unknown tokens
  const cycMap = {a: "=b", b: "=a", name: "Board"};
  assert.equal(TPL.resolveTokens("=a / =name / =UnknownTok", cycMap), "=a / Board / =UnknownTok");

  // Edit title block via set_title_block op (ISO style + custom fields + tokens)
  DR.apply(project, fabDoc, [{
    op: "set_title_block",
    titleBlock: {
      style: "iso",
      fields: {title: "=Board — Rev =Revision (${LayerCount}L)", company: "Custom Co", scale: "2:1"},
      customFields: [{id: "c1", label: "Size", value: "=BoardSize"}, {id: "c2", label: "Stack", value: "=BoardThickness"}]
    }
  }]);
  const res2 = TPL.resolveTitleBlock(DR.contextFor(project, fabDoc, {date}), 0, DV.titleFields(DR.contextFor(project, fabDoc, {date}), 0));
  assert.equal(res2.style, "iso");
  assert.equal(res2.fields.title, "MainBoard — Rev A (4L)");
  assert.equal(res2.fields.company, "Custom Co");
  assert.equal(res2.fields.scale, "2:1");
  assert.equal(res2.customFields[0].value, "80.0 × 50.0 mm");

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

  // Vector SVG export
  const svg = DR.exportSVG(project, doc, {date});
  assert(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), "valid XML header");
  assert(svg.includes('<svg xmlns="http://www.w3.org/2000/svg" width="420mm" height="297mm" viewBox="0 0 420 297">'), "A3 landscape SVG viewBox");
  assert(svg.includes("DRILL TABLE"), "SVG contains Drill Table");
  assert(svg.includes("L1-L4") && svg.includes("L1-L2") && svg.includes("L2-L3"), "SVG contains layer pairs");
  assert(svg.includes("Backdrill (Bottom)") && svg.includes("Stop L2"), "SVG contains backdrill details");
  assert(svg.includes("slot"), "SVG contains slotted holes");
  assert(svg.includes("GRAPHICAL STACKUP LEGEND"), "SVG contains Graphical Stackup Legend");
  assert(svg.includes("0.5 oz") && svg.includes("1 oz"), "SVG contains copper weights");
  assert(svg.includes("CONTROLLED IMPEDANCE TABLE"), "SVG contains Impedance Table");
  assert(svg.includes("90Ω USB Diff"), "SVG contains impedance profile name");
  assert(svg.includes("Full Fabrication — Fabrication"), "SVG contains resolved title block token");
  assert(svg.includes("WF-FAB-400"), "SVG contains document number");
  assert.equal(DR.exportSVG(project, doc, {date}), svg, "SVG export is deterministic");

  // Mono SVG export works cleanly too
  const monoSvg = DR.exportSVG(project, doc, {date, color: "mono"});
  assert(monoSvg.includes("GRAPHICAL STACKUP LEGEND"));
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
      this.clientWidth = 500; this.dataset = {};
      this.classList = {add: c => { this.className = (this.className + " " + c).trim(); }};
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    append(...nodes) { for (const n of nodes) if (n) this.children.push(n); }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    dispatchEvent(ev) { for (const fn of this.listeners[ev.type] || []) fn(ev); }
    click() { this.dispatchEvent({type: "click", stopPropagation() {}}); this.onclick?.({stopPropagation() {}}); }
    focus() { this.dispatchEvent({type: "focus"}); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getContext() { return FAB.svgRecorder(500, 140).ctx; }
    querySelector(sel) {
      for (const c of this.children) {
        if (c instanceof MockEl) {
          if (sel === "input" && c.tagName === "INPUT") return c;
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

  const prevDoc = globalThis.document, prevKit = globalThis.WaffleUIKit, prevEvent = globalThis.Event;
  const bodyEl = new MockEl("body");
  globalThis.Event = class { constructor(t) { this.type = t; } };
  globalThis.document = {body: bodyEl, createElement: tag => new MockEl(tag)};
  globalThis.WaffleUIKit = {
    statusLine(text) { const n = new MockEl("p"); n.textContent = text; return n; },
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
    button(label, {run} = {}) { const b = new MockEl("button"); b.textContent = label; if (run) b.addEventListener("click", run); return b; },
    iconButton(icon, label, {run} = {}) { const b = new MockEl("button"); b.setAttribute("aria-label", label); if (run) b.addEventListener("click", run); return b; },
    chips(items) { const d = new MockEl("div"); d.append(...items); return d; },
    propRow(caption, control) { const r = new MockEl("div"); r.caption = caption; r.append(control); return r; },
    section(title, {actions = []} = {}, ...content) { const s = new MockEl("section"); s.title = title; s.append(...actions, ...content); return s; },
    list(rows) { const l = new MockEl("div"); l.append(...rows); return l; },
    row({title, run, actions = []} = {}) { const r = new MockEl("div"); r.textContent = title; if (run) r.addEventListener("click", run); r.append(...actions); return r; },
    checkbox(label, {checked} = {}) { const w = new MockEl("label"); const i = new MockEl("input"); i.checked = !!checked; w.append(i); return w; }
  };

  let infoLog = [], redrawn = 0;
  const host = {
    project: () => project,
    doc: () => doc,
    edit: fn => { fn(); return true; },
    info: m => infoLog.push(m),
    redraw: () => redrawn++,
    selectDocument: () => {}
  };

  try {
    // 1. Open Title Block Editor, switch to ANSI style, edit Title with token, add a custom field, click Apply
    TBUI.openTitleBlockEditor(host).then(dlg => {
      assert(dlg && dlg.open, "Title Block Editor dialog opened");
      const styleSel = dlg.findAll(n => n.tagName === "SELECT")[0];
      styleSel.triggerChange("ansi");
      const titleInput = dlg.findAll(n => n.tagName === "INPUT" && n.getAttribute("aria-label") === "Title")[0];
      titleInput.setValue("Custom =Board ");
      titleInput.focus();
      const revChip = dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "=Revision")[0];
      revChip.click();
      assert.equal(titleInput.value, "Custom =Board =Revision", "token chip inserted =Revision into focused field");
      const addFieldBtn = dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Add field")[0];
      addFieldBtn.click();
      const applyBtn = dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Apply")[0];
      applyBtn.click();
      assert.equal(dlg.open, false, "dialog closed on Apply");
      assert.equal(doc.drawing.titleBlock.style, "ansi");
      assert.equal(doc.drawing.titleBlock.fields.title, "Custom =Board =Revision");
      assert.equal(doc.drawing.titleBlock.customFields.length, 5, "4 fabrication custom fields + 1 newly added");
      assert(redrawn >= 1, "host redrawn after title block update");

      // 2. Open Templates dialog, save current drawing as custom template, apply ISO A4 template
      return TBUI.openTemplatesDialog(host).then(tdlg => {
        assert(tdlg && tdlg.open, "Templates dialog opened");
        const saveBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Save current")[0];
        saveBtn.click();
        assert(project.drawingTemplates.length === 1, "saved custom template to project");
        const isoRow = tdlg.findAll(n => n.tagName === "DIV" && n.textContent === "ISO A4 Portrait")[0];
        isoRow.click();
        const applyTplBtn = tdlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Apply to Current")[0];
        applyTplBtn.click();
        assert.equal(doc.drawing.sheets[0].size, "A4");
        assert.equal(doc.drawing.sheets[0].orientation, "portrait");
        assert.equal(doc.drawing.titleBlock.style, "iso");
        console.log("drawing-fab ok");
      });
    }).catch(e => {
      console.error(e);
      process.exitCode = 1;
      throw e;
    }).finally(() => {
      globalThis.document = prevDoc;
      globalThis.WaffleUIKit = prevKit;
      globalThis.Event = prevEvent;
    });
  } catch (e) {
    globalThis.document = prevDoc;
    globalThis.WaffleUIKit = prevKit;
    globalThis.Event = prevEvent;
    throw e;
  }
}
