"use strict";
// "Not fitted" crosses on exported schematic and PCB PDFs for assembly variants
// (app/packages/editor-tools/variants.js, app/packages/fab-outputs/print.js, output-jobs.js).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "connectivity", "pcb-appearance", "pcb-pours", "board-shape", "stackup",
  "sch-appearance", "sch-objects", "hierarchy", "vectorize", "pcb-text-rich", "pcb-text", "canvas", "canvas-fast",
  "signals", "net-intent", "query", "calculation-intent", "calculation-core", "note-fields", "query-fields",
  "design-query", "design-query-context", "rules", "project-rules",
  "zip", "bom", "variants", "fab-outputs", "path-record", "pdf", "print", "output-jobs", "follow", "polygon-pour",
  "pcb-draw", "mask-openings", "resolved-geometry",
  "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"
]) {
  require(appFile(m + ".js"));
}

const A = Waffle, V = WaffleVariants, P = WafflePDF, PR = WafflePrint, J = WaffleOutputJobs;
const date = new Date(Date.UTC(2026, 10, 18));
const latin1 = bytes => new TextDecoder("latin1").decode(bytes);

// Build a project with:
// - R1 (Top, fitted everywhere)
// - R2 (Top, fitted in base, NOT fitted in Lite)
// - R3 (Bottom, fitted in base, NOT fitted in Lite)
// - R4 (Bottom, fitted everywhere)
// - C1 (Top, base DNP via parameter, inherited in Lite, FITTED override in Pro)
// - U1 (multi-part 2-gate schematic symbol U1A + U1B sharing link-U1, Top PCB footprint, NOT fitted in Lite)
function makeProject() {
  const sample = WaffleParts.example();
  const rDef = A.clone(sample.library.find(d => d.id === "std-r"));
  const cDef = A.clone(sample.library.find(d => d.id === "std-c"));
  const dualDef = A.clone(sample.library.find(d => d.id === "std-opamp"));
  dualDef.id = "dual-opamp";
  dualDef.name = "Dual Op-Amp";
  dualDef.units = [
    {name: "A", symbol: A.clone(dualDef.symbol)},
    {name: "B", symbol: A.clone(dualDef.symbol)}
  ];
  const project = A.project("Board PDF Test", [rDef, cDef, dualDef]);
  const [sch, brd] = project.documents;
  brd.outline = [[0, 0], [50, 0], [50, 30], [0, 30]];
  brd.stackup = WaffleStackup.preset("4");

  const addPair = (def, ref, schPos, brdPos, opts = {}) => {
    const link = "link-" + ref;
    const sItem = {...A.instantiate(project, def, schPos, 0, {ref, link}), ...(opts.sch || {})};
    const bItem = {...A.instantiate(project, def, brdPos, 0, {ref, link}), layer: opts.layer || "Top", ...(opts.brd || {})};
    if (opts.layer === "Bottom") bItem.mirror = true;
    sch.items.push(sItem);
    brd.items.push(bItem);
  };
  addPair(rDef, "R1", [20, 20], [8, 10], {layer: "Top"});
  addPair(rDef, "R2", [40, 20], [18, 10], {layer: "Top"});
  addPair(rDef, "R3", [60, 20], [28, 10], {layer: "Bottom"});
  addPair(rDef, "R4", [80, 20], [38, 10], {layer: "Bottom"});
  addPair(cDef, "C1", [20, 40], [12, 22], {layer: "Top", sch: {parameters: {DNP: "Yes"}}});

  // Multi-part dual op-amp: two schematic gates + one board footprint sharing link-U1.
  sch.items.push(
    {...A.instantiate(project, dualDef, [45, 45], 0, {ref: "U1", link: "link-U1"}), unit: 1},
    {...A.instantiate(project, dualDef, [75, 45], 0, {ref: "U1", link: "link-U1"}), unit: 2}
  );
  brd.items.push({...A.instantiate(project, dualDef, [30, 22], 0, {ref: "U1", link: "link-U1"}), layer: "Top"});

  const lite = V.create(project, {name: "Lite"});
  const pro = V.create(project, {name: "Pro"});
  V.setParts(project, lite.id, ["link-R2", "link-R3", "link-U1"], {fitted: false});
  V.setParts(project, pro.id, ["link-C1"], {fitted: true});
  A.validate(project);
  return {project, sch, brd, lite, pro};
}

// Helpers to inspect recorded "Not fitted" overlay ops on a page.
const nfOps = (page, doc) => page.list.filter(op => op.layer?.name === doc.name + " · Not fitted");
const nfCrosses = (page, doc) => nfOps(page, doc).filter(op => op.k === "p" && !op.fill);
const nfVeils = (page, doc) => nfOps(page, doc).filter(op => op.k === "p" && op.fill);

// Extract the [x0, y0, x1, y1] bounding box of a cross stroke op (`M x0 y0 L x1 y1 M x1 y0 L x0 y1`).
function crossBounds(op) {
  assert.equal(op.d.length, 12, "cross op has two diagonal line segments");
  assert.equal(op.d[0], 0); assert.equal(op.d[3], 1); assert.equal(op.d[6], 0); assert.equal(op.d[9], 1);
  const xs = [op.d[1], op.d[4], op.d[7], op.d[10]], ys = [op.d[2], op.d[5], op.d[8], op.d[11]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
function hasCrossAt(crosses, page, worldBox, tol = 1.5) {
  const p0 = page.map([worldBox[0], worldBox[1]]), p1 = page.map([worldBox[2], worldBox[3]]);
  const want = [Math.min(p0[0], p1[0]), Math.min(p0[1], p1[1]), Math.max(p0[0], p1[0]), Math.max(p0[1], p1[1])];
  return crosses.some(op => {
    const got = crossBounds(op);
    return got.every((v, i) => Math.abs(v - want[i]) < tol);
  });
}
function worldBoxOf(project, doc, item) {
  const def = project.library.find(d => d.id === item.def);
  return A.bounds(A.itemPoints(item, def, doc.kind));
}

// ------------------------------------------------------------------ 1. notFittedBoxes filter & degenerate box padding
{
  const {project, sch, brd, lite} = makeProject();
  const allBrd = V.notFittedBoxes(project, brd, lite.id);
  assert.equal(allBrd.length, 4, "R2 (Top), R3 (Bottom), C1 (Top base DNP), U1 (Top)");
  const topOnly = V.notFittedBoxes(project, brd, lite.id, item => item.layer !== "Bottom");
  const botOnly = V.notFittedBoxes(project, brd, lite.id, item => item.layer === "Bottom");
  assert.equal(topOnly.length, 3, "Top not-fitted parts: R2, C1, U1");
  assert.equal(botOnly.length, 1, "Bottom not-fitted parts: R3");

  // Degenerate zero-area point-only part gets padded cleanly so it still draws a visible cross.
  const pDeg = A.clone(project);
  pDeg.library.push({id: "pt-only", name: "Point", prefix: "TP", symbol: {shapes: [], pins: []}, footprint: {shapes: [], pads: []}});
  pDeg.documents[0].items.push({id: "tp1", kind: "part", def: "pt-only", ref: "TP1", x: 10, y: 10, dnp: true});
  const degBoxes = V.notFittedBoxes(pDeg, pDeg.documents[0], null);
  const tpBox = degBoxes.find(b => b[0] <= 10 && b[2] >= 10 && b[1] <= 10 && b[3] >= 10);
  assert.ok(tpBox && tpBox[2] - tpBox[0] >= 1 - 1e-9 && tpBox[3] - tpBox[1] >= 1 - 1e-9, "zero-area part padded to visible box");
  void sch;
}

// ------------------------------------------------------------------ 2. Schematic PDF: active variant, explicit o.variant, base DNP, fitted override, multi-part gates
{
  const {project, sch, lite, pro} = makeProject();

  // Base design (no active variant): only C1 (base DNP) is crossed.
  const baseRes = PR.build(project, {date, documents: [sch.id], viewerLayers: true});
  const basePage = baseRes.pages[0];
  assert.equal(nfCrosses(basePage, sch).length, 1, "base design crosses only base-DNP C1");
  assert.equal(nfVeils(basePage, sch).length, 1);
  assert.ok(hasCrossAt(nfCrosses(basePage, sch), basePage, worldBoxOf(project, sch, sch.items.find(i => i.ref === "C1"))));
  assert.ok(!hasCrossAt(nfCrosses(basePage, sch), basePage, worldBoxOf(project, sch, sch.items.find(i => i.ref === "R1"))));

  // Active variant = Lite: R2, R3, C1 (inherited), U1A + U1B (both gates) -> 5 crosses on schematic; R1 and R4 NOT crossed.
  V.setActive(project, lite.id);
  const activeRes = PR.build(project, {date, documents: [sch.id], viewerLayers: true});
  const activePage = activeRes.pages[0];
  const activeCrosses = nfCrosses(activePage, sch);
  assert.equal(activeCrosses.length, 5, "Lite active variant crosses R2, R3, C1, U1A, U1B");
  assert.equal(nfVeils(activePage, sch).length, 5);
  for (const item of sch.items.filter(i => ["R2", "R3", "C1", "U1"].includes(i.ref))) {
    assert.ok(hasCrossAt(activeCrosses, activePage, worldBoxOf(project, sch, item)), "cross present on schematic " + item.ref + (item.unit ? " unit " + item.unit : ""));
  }
  for (const item of sch.items.filter(i => ["R1", "R4"].includes(i.ref))) {
    assert.ok(!hasCrossAt(activeCrosses, activePage, worldBoxOf(project, sch, item)), "fitted part " + item.ref + " is not crossed");
  }

  // Explicit o.variant = "Pro" while active is Lite: C1 has {fitted: true} override -> 0 crosses!
  const proRes = PR.build(project, {date, documents: [sch.id], variant: "Pro", viewerLayers: true});
  assert.equal(nfCrosses(proRes.pages[0], sch).length, 0, "Pro overrides base DNP C1 to fitted -> 0 crosses");

  // Explicit o.variant = "" (Base design) while active is Lite: back to only C1.
  const explicitBase = PR.build(project, {date, documents: [sch.id], variant: "", viewerLayers: true});
  assert.equal(nfCrosses(explicitBase.pages[0], sch).length, 1, "explicit base design ignores active variant Lite");

  // Explicit o.variant = lite.id when no activeVariant is set.
  V.setActive(project, null);
  const explicitLite = PR.build(project, {date, documents: [sch.id], variant: lite.id, viewerLayers: true});
  assert.equal(nfCrosses(explicitLite.pages[0], sch).length, 5, "explicit o.variant draws Lite crosses");
  void pro;
}

// ------------------------------------------------------------------ 3. PCB layer sets (top, silk-top, bottom, silk-bottom, composite, inner, mask-top) + footer
{
  const {project, brd, lite} = makeProject();
  const sets = ["top", "silk-top", "bottom", "silk-bottom", "composite", "inner", "mask-top"];
  const r = PR.build(project, {date, documents: [brd.id], variant: lite.id, layerSets: sets, viewerLayers: true, footer: true});
  // inner expands to Inner 1 and Inner 2 on a 4-layer stackup -> 8 pages total.
  assert.equal(r.pages.length, 8);
  const bySet = id => r.pages.filter(p => p.set === id);
  const r2Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "R2")); // Top NF
  const r3Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "R3")); // Bottom NF
  const c1Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "C1")); // Top base DNP
  const u1Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "U1")); // Top NF
  const r1Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "R1")); // Top fitted
  const r4Box = worldBoxOf(project, brd, brd.items.find(i => i.ref === "R4")); // Bottom fitted

  // top & silk-top: Top not-fitted parts ONLY (R2, C1, U1 = 3), NOT R3 (Bottom), NOT R1/R4.
  for (const id of ["top", "silk-top"]) {
    const page = bySet(id)[0], crosses = nfCrosses(page, brd);
    assert.equal(crosses.length, 3, id + " crosses only the 3 Top not-fitted parts");
    assert.ok(hasCrossAt(crosses, page, r2Box) && hasCrossAt(crosses, page, c1Box) && hasCrossAt(crosses, page, u1Box), id + " crosses R2, C1, U1");
    assert.ok(!hasCrossAt(crosses, page, r3Box), id + " does not cross Bottom part R3");
    assert.ok(!hasCrossAt(crosses, page, r1Box) && !hasCrossAt(crosses, page, r4Box), id + " does not cross fitted parts");
  }

  // bottom & silk-bottom (mirrored): Bottom not-fitted part ONLY (R3 = 1), mirrored via boardTransform().
  for (const id of ["bottom", "silk-bottom"]) {
    const page = bySet(id)[0], crosses = nfCrosses(page, brd);
    assert.equal(page.flip, true, id + " is mirrored");
    assert.equal(crosses.length, 1, id + " crosses only Bottom not-fitted part R3");
    assert.ok(hasCrossAt(crosses, page, r3Box), id + " cross aligns with mirrored R3 footprint");
    assert.ok(!hasCrossAt(crosses, page, r2Box), id + " does not cross Top part R2");
    assert.ok(!hasCrossAt(crosses, page, r4Box), id + " does not cross fitted Bottom part R4");
  }

  // Verify the bottom cross really IS horizontally mirrored relative to top's R3 position!
  const topPage = bySet("top")[0], botPage = bySet("bottom")[0];
  const r3TopX = topPage.map([28, 10])[0], r3BotCross = crossBounds(nfCrosses(botPage, brd)[0]);
  const r3BotCenterX = (r3BotCross[0] + r3BotCross[2]) / 2;
  assert.ok(Math.abs(r3TopX - (topPage.w - r3BotCenterX)) < 2, "bottom cross is mirrored across the page centre");

  // composite: ALL 4 not-fitted parts (Top + Bottom).
  {
    const page = bySet("composite")[0], crosses = nfCrosses(page, brd);
    assert.equal(crosses.length, 4, "composite crosses both Top and Bottom not-fitted parts");
    assert.ok(hasCrossAt(crosses, page, r2Box) && hasCrossAt(crosses, page, r3Box) && hasCrossAt(crosses, page, c1Box) && hasCrossAt(crosses, page, u1Box));
  }

  // inner & mask-top: NO crosses!
  for (const page of [...bySet("inner"), ...bySet("mask-top")]) {
    assert.equal(nfCrosses(page, brd).length, 0, page.title + " draws no not-fitted crosses");
  }

  // Footer includes variant name when a variant is applied, and omits it for base design.
  assert.ok(topPage.list.some(op => op.k === "t" && op.u.includes("· Variant Lite")), "PCB footer shows variant name");
  const baseTop = PR.build(project, {date, documents: [brd.id], variant: "", layerSets: ["top"], footer: true}).pages[0];
  assert.ok(!baseTop.list.some(op => op.k === "t" && op.u.includes("· Variant ")), "base design PCB footer omits Variant");
}

// ------------------------------------------------------------------ 4. Tiled fixed-scale (scale: 8)
{
  const {project, brd, lite} = makeProject();
  const tiled = PR.build(project, {date, documents: [brd.id], variant: lite.id, layerSets: ["top"], scale: 8, paper: "A4", viewerLayers: true});
  assert.ok(tiled.pages.length > 1 && tiled.pages.every(p => p.tile), "scale 8 tiles across multiple pages");
  const totalCrosses = tiled.pages.reduce((n, p) => n + nfCrosses(p, brd).length, 0);
  assert.ok(totalCrosses >= 3, "tiled pages carry the not-fitted crosses (found " + totalCrosses + ")");

  const tiledOff = PR.build(project, {date, documents: [brd.id], variant: lite.id, layerSets: ["top"], scale: 8, paper: "A4", viewerLayers: true, notFitted: false});
  assert.equal(tiledOff.pages.reduce((n, p) => n + nfCrosses(p, brd).length, 0), 0, "notFitted: false suppresses crosses on tiled pages");
}

// ------------------------------------------------------------------ 5. notFitted: false opt-out, color: grey & mono, viewerLayers OCG
{
  const {project, sch, brd, lite} = makeProject();

  // Opt-out: notFitted: false produces zero Not fitted ops on schematic and PCB.
  const optOut = PR.build(project, {date, variant: lite.id, layerSets: ["top", "bottom"], viewerLayers: true, notFitted: false});
  assert.equal(nfOps(optOut.pages[0], sch).length, 0, "schematic opt-out has no crosses");
  assert.equal(nfOps(optOut.pages[1], brd).length, 0, "PCB top opt-out has no crosses");
  assert.equal(nfOps(optOut.pages[2], brd).length, 0, "PCB bottom opt-out has no crosses");
  assert.equal(PR.settle({notFitted: false}).notFitted, false);
  assert.equal(PR.settle({}).notFitted, true);

  // Greyscale invariant: every colour op has R === G === B, with crosses drawn.
  const grey = PR.build(project, {date, variant: lite.id, layerSets: ["top", "bottom"], color: "grey", viewerLayers: true});
  assert.ok(nfCrosses(grey.pages[0], sch).length === 5 && nfCrosses(grey.pages[1], brd).length === 3 && nfCrosses(grey.pages[2], brd).length === 1);
  for (const p of grey.pages) for (const op of p.list) if (op.c) {
    assert.equal(op.c[0], op.c[1], "grey R === G");
    assert.equal(op.c[1], op.c[2], "grey G === B");
  }

  // Monochrome invariant: every colour op has RGB all 0 or all 1, with crosses drawn.
  const mono = PR.build(project, {date, variant: lite.id, layerSets: ["top", "bottom"], color: "mono", viewerLayers: true});
  assert.ok(nfCrosses(mono.pages[0], sch).length === 5 && nfCrosses(mono.pages[1], brd).length === 3 && nfCrosses(mono.pages[2], brd).length === 1);
  for (const p of mono.pages) for (const op of p.list) if (op.c) {
    assert.ok(op.c.slice(0, 3).every(v => v === 0) || op.c.slice(0, 3).every(v => v === 1), "mono ink is pure black or white");
  }

  // viewerLayers: true writes "Not fitted" OCGs in the PDF; viewerLayers: false still draws crosses without layer tags.
  const withOCG = PR.build(project, {date, variant: lite.id, layerSets: ["top"], viewerLayers: true});
  const pdfText = latin1(withOCG.bytes({compress: false}));
  assert.match(pdfText, /\/OCProperties/, "PDF has OCG properties");
  // pdf.js encodes non-ASCII strings ("·" = U+00B7) as UTF-16BE hex <feff...>; check "Not fitted" in UTF-16BE!
  const utf16Hex = s => Array.from(s, ch => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  assert.ok(pdfText.toLowerCase().includes(utf16Hex("Not fitted")), "PDF OCG contains Not fitted layer");

  const withoutOCG = PR.build(project, {date, variant: lite.id, layerSets: ["top"], viewerLayers: false});
  const rawCrosses = p => p.list.filter(op => op.k === "p" && !op.fill && Math.abs(op.a - 0.45) < 1e-6 && op.d.length === 12);
  assert.equal(rawCrosses(withoutOCG.pages[0]).length, 5, "schematic crosses still drawn with viewerLayers: false");
  assert.equal(rawCrosses(withoutOCG.pages[1]).length, 3, "PCB crosses still drawn with viewerLayers: false");
  assert.ok(rawCrosses(withoutOCG.pages[0]).every(op => op.layer === undefined), "no OCG layer tag when viewerLayers: false");
}

// ------------------------------------------------------------------ 6. Presentation viewportPage PCB layer filtering
{
  const {project, brd, lite} = makeProject();
  const baseJob = {
    id: "v1", title: "Board view", documentId: brd.id,
    viewport: {pixelWidth: 500, pixelHeight: 300},
    camera: {cx: 25, cy: 15, scale: 8, referenceScale: 8}
  };
  const topView = PR.build(project, {date, variant: lite.id, attachments: false, viewerLayers: true, presentation: [
    {...baseJob, layers: {mode: "all", active: "Top", hidden: ["Bottom", "Bottom silk"]}}
  ]}).pages[0];
  assert.equal(nfCrosses(topView, brd).length, 3, "viewport with Bottom hidden crosses only Top NF parts");

  const botView = PR.build(project, {date, variant: lite.id, attachments: false, viewerLayers: true, presentation: [
    {...baseJob, layers: {mode: "all", active: "Bottom", hidden: ["Top", "Silk"]}}
  ]}).pages[0];
  assert.equal(nfCrosses(botView, brd).length, 1, "viewport with Top hidden crosses only Bottom NF part");
}

// ------------------------------------------------------------------ 7. Output Jobs GEN.pdf with options.variant & options.notFitted
{
  assert.ok(J.KINDS.pdf.fields.some(f => f[0] === "notFitted" && f[2] === "bool" && f[3] === true), "Output Jobs PDF exposes notFitted field");
  const {project, lite} = makeProject();
  const utf16Hex = s => Array.from(s, ch => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  const runJob = options => J.run(project, {
    name: "Variant PDF Job", folder: "out",
    outputs: [{id: "pdf", kind: "pdf", options: {variant: lite.id, viewerLayers: true, compress: false, attachments: false, ...options}}]
  }, {date});

  const on = runJob({});
  assert.equal(on.report.ok, true);
  assert.ok(latin1(on.files[0].data).toLowerCase().includes(utf16Hex("Not fitted")), "Output Jobs PDF includes Not fitted crosses for variant");

  const off = runJob({notFitted: false});
  assert.equal(off.report.ok, true);
  assert.ok(!latin1(off.files[0].data).toLowerCase().includes(utf16Hex("Not fitted")), "Output Jobs PDF honors notFitted: false");
}

// ------------------------------------------------------------------ 8. Current pours stay filled on variant copies and cloned canvas renders (#1009)
{
  const fs = require("node:fs"), path = require("node:path");
  const {projectFromRecords} = require("../support/native-cad.cjs");
  const dir = path.join(__dirname, "../../mcp/examples/sensor-interface");
  const read = file => new Uint8Array(fs.readFileSync(path.join(dir, file)));
  const boardProject = projectFromRecords(WaffleFormat2Model.parse(read("Board.waffle")), read, {nativeAssets: true});
  const board = boardProject.documents.find(d => d.kind === "pcb");
  const defs = new Map(boardProject.library.map(d => [d.id, d]));
  WafflePolygonPour.apply(board, defs, {project: boardProject, reuse: false});
  assert.equal(WaffleCopper.regions(board).length, 1, "sensor board pour is current before export");

  const v = V.create(boardProject, {name: "Test"});
  const vCopy = V.apply(boardProject, v.id);
  const vBoard = vCopy.documents.find(d => d.kind === "pcb");
  assert.equal(WaffleSignals.projectOf(vBoard), vCopy, "variants.apply attaches copied documents to the variant copy");
  assert.equal(WaffleSignals.projectOf(board), boardProject, "variants.apply keeps source document ownership intact");

  const filled = variant => {
    const built = PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant, attachments: false});
    assert.deepEqual(built.notes, []);
    const page = built.pages.find(p => p.kind === "pcb");
    return page.list.filter(op => op.k === "p" && op.fill).length;
  };
  const baseFilled = filled(null);
  assert.ok(baseFilled > 0, "base bottom page draws the filled pour");
  assert.equal(filled("Test"), baseFilled, "empty variant keeps the same filled copper as the base board");

  V.setActive(boardProject, v.id);
  assert.equal(filled(null), baseFilled, "explicit base export while a variant is active keeps filled copper");

  // Unattached project clone rendered directly through WaffleCanvas with opts.project must still show current pours,
  // and switching opts.project on the same view must re-evaluate pourState against the new project's rules.
  const cloned = A.clone(boardProject);
  const clonedBoard = cloned.documents.find(d => d.kind === "pcb");
  const clonedDefs = new Map(cloned.library.map(d => [d.id, d]));
  assert.equal(WaffleSignals.projectOf(clonedBoard), null, "Waffle.clone leaves copied boards unattached");
  const renderFilled = (proj, doc, libDefs, extra = {}) => {
    const rec = P.recorder(400, 300);
    const view = WaffleCanvas.create(rec.canvas);
    view.restoreCamera({cx: 18, cy: 11, scale: 8, referenceScale: 8, flipped: false});
    view.render(doc, libDefs, {project: proj, grid: false, origin: false, visibleLayers: ["Bottom", "Multi", "Mechanical"], layer: "Bottom", showUnrouted: false, selectedIds: new Set(), ...extra});
    return {fills: rec.list.filter(op => op.k === "p" && op.fill).length, state: view.pourState(doc, libDefs, proj), view};
  };
  const baseRender = renderFilled(boardProject, board, defs);
  const hiddenRender = renderFilled(boardProject, board, defs, {hidden: new Set(["Source pours"])});
  assert.ok(baseRender.fills > hiddenRender.fills, "the rendered bottom page actually draws the filled pour");
  const clonedRender = renderFilled(cloned, clonedBoard, clonedDefs);
  assert.equal(clonedRender.state, "source", "unattached cloned board reports source pourState with opts.project");
  assert.equal(clonedRender.fills, baseRender.fills,
    "WaffleCanvas forwards opts.project so unattached cloned boards keep filled pours");

  // Reusing one view with a stricter project must invalidate pourCache and hide stale pours.
  const stricterRules = A.clone(WaffleRules.stored(board, boardProject));
  stricterRules.list.find(r => r.type === "clearance").gap = 0.8;
  const stricter = {...cloned};
  WaffleRules.store(clonedBoard, stricter, stricterRules);
  assert.equal(clonedRender.view.pourState(clonedBoard, clonedDefs, stricter), "stale", "pourCache invalidates when opts.project changes");
  assert.equal(clonedRender.view.pourState(clonedBoard, clonedDefs, cloned), "source", "pourCache restores source when original project returns");
  assert.equal(clonedRender.view.pourState(clonedBoard, clonedDefs, null), "stale", "explicit null project does not reuse cached project owner");
  const fastKey = proj => WaffleCanvasFast.keyOf(clonedRender.view.internals(), clonedBoard, clonedDefs, {project: proj, visibleLayers: ["Bottom", "Multi", "Mechanical"], layer: "Bottom"});
  assert.equal(fastKey(cloned)[4], "source", "WaffleCanvasFast.keyOf forwards opts.project when frame is absent");
  assert.equal(fastKey(stricter)[4], "stale", "WaffleCanvasFast.keyOf reflects stricter opts.project");
  assert.equal(WafflePolygonPour.displayPours(clonedBoard, clonedDefs, null).length, 0, "displayPours handles null options safely");

  // Live-mode display fast paths must still respect explicit options.project, options.rules, options.boardOnly,
  // and must not leak live tile patches into non-owning project/rule reads.
  const stricterLive = {...boardProject, rules: stricter.rules};
  const prevMode = WafflePolygonPour.live.mode();
  let liveProject = stricterLive;
  try {
    WafflePolygonPour.live.setMode("live");
    WafflePolygonPour.live.attach({doc: () => board, defs: () => defs, project: () => liveProject, derive() {}, revision: () => 1, drag: () => null});
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: stricterLive}), "source", "live fast path engages for the attached project");
    liveProject = boardProject;
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: boardProject}), "source");
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: stricterLive}), "stale", "live displayState respects explicit options.project");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: stricterLive}).length, 0, "live displayPours respects explicit options.project");
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: boardProject, rules: stricterRules}), "stale", "live displayState respects explicit options.rules");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: boardProject, rules: stricterRules}).length, 0, "live displayPours respects explicit options.rules");
    assert.equal(WafflePolygonPour.displayState(board, defs, {boardOnly: true}), "stale", "live displayState respects options.boardOnly");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {boardOnly: true}).length, 0, "live displayPours respects options.boardOnly");
    // Simulate an active live tile patch on the editor board and verify it does not leak to a different project/rules read.
    WafflePolygonPour.tiles.patches.set("gndpour", {id: "gndpour", doc: board, shown: new Set([0]), region: {patch: true, polygon: "gndpour", layer: "Bottom", net: "GND"}});
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: stricterLive}).length, 0, "live tile patches do not leak to another options.project");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: boardProject, rules: stricterRules}).length, 0, "live tile patches do not leak to explicit options.rules");
  } finally {
    WafflePolygonPour.live.reset();
    WafflePolygonPour.live.setMode(prevMode);
  }
}

// ------------------------------------------------------------------ 9. Non-empty assembly variants never invalidate copper pours or change bare-board copper
{
  const PC = WafflePCBPours, PP = WafflePolygonPour, F = WaffleFabOutputs, B = WaffleBOM;
  const sample = WaffleParts.example();
  const baseRDef = A.clone(sample.library.find(d => d.id === "std-r"));

  function makeCopperProject(customizeDef) {
    const rDef = A.clone(baseRDef);
    if (customizeDef) customizeDef(rDef);
    const proj = A.project("Variant Copper", [rDef]);
    const [sch, brd] = proj.documents;
    brd.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    const s1 = {...A.instantiate(proj, rDef, [10, 10], 0, {ref: "R1", link: "link-R1"}), value: "10k"};
    const b1 = {...A.instantiate(proj, rDef, [10, 10], 0, {ref: "R1", link: "link-R1"}), layer: "Top", value: "10k", pinNets: {"1": "SIG1", "2": "GND"}};
    sch.items.push(s1);
    brd.items.push(b1);
    WaffleSignals.attach(proj);
    return {proj, sch, brd, defs: new Map(proj.library.map(d => [d.id, d]))};
  }
  const topPdfFills = (proj, brd, variant) => {
    const built = PR.build(proj, {date, documents: [brd.id], layerSets: ["top"], variant, attachments: false, viewerLayers: true});
    const page = built.pages.find(p => p.kind === "pcb");
    return {
      fills: page.list.filter(op => op.k === "p" && op.fill).length,
      layerOps: layer => page.list.filter(op => op.layer?.name === brd.name + " · " + layer),
      searchable: page.marks.map(m => m.text || m.item?.value || "").join(" "),
      bytes: latin1(built.bytes({compress: false}))
    };
  };

  // 9a. Imported sourceFill + sourcePourSignature + connectStyle: "auto" + variant value override (10k -> 4.7k)
  {
    const {proj, brd, defs} = makeCopperProject();
    brd.items.push(Object.assign(PP.make([[2, 2], [38, 2], [38, 28], [2, 28]], {layer: "Top", net: "SIG1", connectStyle: "auto", removeDeadCopper: false}), {id: "p1"}));
    const reg = PC.region([[[2, 2], [38, 2], [38, 28], [2, 28]]], "Top", "SIG1", {polygon: "p1"});
    brd.pcbDrawing = {annotations: {}, pours: [reg], sourceFill: true};
    PC.storeSignature(brd, defs, proj);
    const v = V.create(proj, {name: "AltVal"});
    V.setParts(proj, v.id, ["link-R1"], {alternate: {value: "4.7k"}});
    const vCopy = V.apply(proj, v.id), vBrd = vCopy.documents.find(d => d.kind === "pcb");

    assert.equal(PC.matchesSignature(brd, defs, proj), true, "base imported sourceFill matches signature");
    assert.equal(PC.matchesSignature(vBrd, defs, vCopy), true, "variant copy keeps matching imported sourceFill signature");
    assert.equal(F.analyse(proj, brd.id, {variant: null}).copper.state, "current");
    assert.equal(F.analyse(proj, brd.id, {variant: v.id}).copper.state, "current", "Gerber keeps imported sourceFill current on variant");
    PP.repourAll(vBrd, defs, {project: vCopy});
    assert.equal(brd.pcbDrawing.sourceFill, true, "repourAll on variant copy does not mutate base sourceFill");

    const basePdf = topPdfFills(proj, brd, null);
    const varPdf = topPdfFills(proj, brd, v.id);
    assert.equal(varPdf.fills, basePdf.fills, "PDF keeps imported sourceFill pour on variant");
    // Also exercise the canvas matchesSignature fallback when the pour engine is not loaded.
    const savedEngine = globalThis.WafflePolygonPour;
    try {
      globalThis.WafflePolygonPour = undefined;
      assert.equal(topPdfFills(proj, brd, v.id).fills, basePdf.fills, "PDF keeps imported sourceFill pour without pour engine");
    } finally {
      globalThis.WafflePolygonPour = savedEngine;
    }

    // Assembly drawing, Pick & Place, BOM, and PDF searchable text still show the variant's overridden value.
    assert.ok(varPdf.bytes.includes("4.7k"), "PDF searchable text still shows variant value 4.7k");
    const varModel = F.analyse(proj, brd.id, {variant: v.id});
    assert.ok(F.assembly(varModel, "Top", F.settle({date})).content.includes("Variant AltVal"), "assembly drawing stamps variant name");
    assert.ok(F.pickPlace(varModel, F.settle({date})).content.includes('"4.7k"'), "pick and place shows variant value");
    assert.equal(B.collect(proj, {source: "pcb", variant: v.id}).parts.find(e => e.ref === "R1").comment, "4.7k", "BOM shows variant value");
  }

  // 9b. Imported sourcePourSignature + active polygonConnect rule (non-"polygon" style) + imported artwork freshness
  {
    const {proj, brd, defs} = makeCopperProject();
    const all = WaffleDesignQueryRecord.selector("all");
    proj.rules = {version: 3, units: "mm", list: [
      {id: "pc1", type: "polygonConnect", name: "Direct", enabled: true, priority: 1, style: "direct", scope: all}
    ]};
    brd.items.push(Object.assign(PP.make([[2, 2], [38, 2], [38, 28], [2, 28]], {layer: "Top", net: "SIG1", connectStyle: "relief", removeDeadCopper: false}), {id: "p1"}));
    const art = PC.region([[[2, 2], [38, 2], [38, 28], [2, 28]]], "Top", "SIG1", {});
    brd.pcbDrawing = {annotations: {}, pours: [art]};
    PC.storeSignature(brd, defs, proj);
    const v = V.create(proj, {name: "AltRule"});
    V.setParts(proj, v.id, ["link-R1"], {alternate: {value: "4.7k"}});
    const vCopy = V.apply(proj, v.id), vBrd = vCopy.documents.find(d => d.kind === "pcb");
    assert.equal(PC.matchesSignature(vBrd, defs, vCopy), true, "polygonConnect rule keeps signature match on variant");
    assert.equal(F.analyse(proj, brd.id, {variant: v.id}).copper.imported.fresh, true, "imported artwork stays fresh on variant");
    const artStamp = PC.artworkSignature(brd, defs, proj);
    assert.equal(PC.artworkSignature(vBrd, defs, vCopy), artStamp, "artworkSignature on variant copy matches base");
    assert.equal(PC.heldArtwork(artStamp, vBrd, defs, vCopy), artStamp, "heldArtwork on variant copy holds base stamp");
  }

  // 9c. Engine-poured + connectStyle: "auto" + variant shunt value override (10k -> 10 mOhm in powerPart)
  {
    const {proj, brd, defs} = makeCopperProject(def => {
      def.footprint.name = "R_custom";
      def.footprintName = "R_custom";
      def.footprint.pads = [
        {number: "1", x: -2.5, y: 0, w: 1.5, h: 1.5, shape: "rect", layer: "Top"},
        {number: "2", x: 2.5, y: 0, w: 1.5, h: 1.5, shape: "rect", layer: "Top"},
        {number: "3", x: 0, y: 2.5, w: 1, h: 1, shape: "rect", layer: "Top"}
      ];
    });
    brd.items.push(Object.assign(PP.make([[2, 2], [38, 2], [38, 28], [2, 28]], {layer: "Top", net: "SIG1", connectStyle: "auto", removeDeadCopper: false}), {id: "p1"}));
    const v = V.create(proj, {name: "Shunt"});
    V.setParts(proj, v.id, ["link-R1"], {alternate: {value: "10 mOhm"}});

    // Even when unpoured (solved on the fly during export), base and variant produce identical Top copper.
    const unpouredBase = F.analyse(proj, brd.id, {variant: null});
    const unpouredVar = F.analyse(proj, brd.id, {variant: v.id});
    assert.equal(JSON.stringify(unpouredVar.layers.get("Top")), JSON.stringify(unpouredBase.layers.get("Top")), "unpoured auto-connect pour fills identically for base and shunt variant");

    // Once poured on the base board, the variant copy stays current in inspectCopper, Gerber, and PDF.
    PP.apply(brd, defs, {project: proj, reuse: false});
    const vCopy = V.apply(proj, v.id), vBrd = vCopy.documents.find(d => d.kind === "pcb");
    assert.equal(PP.inspectCopper(vBrd, defs, {project: vCopy}).state, "current", "shunt variant keeps engine-poured auto-connect pour current");
    assert.equal(F.analyse(proj, brd.id, {variant: v.id}).copper.state, "current", "Gerber does not repour on shunt variant");
    const baseRepour = PP.repourAll(brd, defs, {project: proj});
    const varRepour = PP.repourAll(vBrd, defs, {project: vCopy});
    assert.deepEqual(varRepour.signatures, baseRepour.signatures, "repourAll on variant copy returns base signatures");
    assert.deepEqual(
      varRepour.regions.map(r => [r.layer, r.net, r.polygon, r.bounds, r.data]),
      baseRepour.regions.map(r => [r.layer, r.net, r.polygon, r.bounds, r.data]),
      "repourAll on variant copy returns identical copper regions to base"
    );
    const basePdf = topPdfFills(proj, brd, null), varPdf = topPdfFills(proj, brd, v.id);
    assert.equal(varPdf.fills, basePdf.fills, "PDF keeps engine-poured auto-connect pour on shunt variant");
    assert.ok(varPdf.bytes.includes("10 mOhm"), "PDF searchable text still shows shunt variant value");
    assert.equal(B.collect(proj, {source: "pcb", variant: v.id}).parts.find(e => e.ref === "R1").comment, "10 mOhm");
  }

  // 9d. Engine-poured + copper text ({R1.Value}, footprint .Comment, and copper boardLabels value) + silkscreen .Comment
  {
    const {proj, brd, defs} = makeCopperProject(def => {
      def.footprint.shapes.push(
        {kind: "text", layer: "Top", x: 0, y: 3, angle: 0, size: 1.2, text: ".Comment"},
        {kind: "text", layer: "Silk", x: 0, y: -3, angle: 0, size: 1.2, text: ".Comment"}
      );
    });
    const r1 = brd.items.find(i => i.ref === "R1");
    r1.boardLabels = [{field: "value", at: [0, -6], angle: 0, size: 1.2, layer: "Top"}];
    brd.items.push(
      Object.assign(PP.make([[2, 2], [38, 2], [38, 28], [2, 28]], {layer: "Top", net: "GND", connectStyle: "relief", removeDeadCopper: false}), {id: "p1"}),
      {id: "lbl-cu", kind: "label", layer: "Top", x: 20, y: 15, angle: 0, size: 1.5, text: "{R1.Value}"}
    );
    const v = V.create(proj, {name: "LongVal"});
    V.setParts(proj, v.id, ["link-R1"], {alternate: {value: "4.7k 0.1% 1206"}});

    // STEP artwork even when unpoured (filled.size > 0, board !== doc in stepArtwork): Top text matches base, Silk differs.
    const stepTexts = (variant, layer) => [...F.stepArtwork(proj, brd.id, {variant}).view.features({layer})]
      .filter(f => f.text).map(f => [f.key.owner.id, f.key.member.join("/"), f.text.content]).sort();
    assert.deepEqual(stepTexts(v.id, "Top"), stepTexts(null, "Top"), "unpoured STEP Top copper text matches base on variant");
    assert.ok(stepTexts(v.id, "Top").every(([, , text]) => text === "10k"), "STEP Top copper text keeps base value 10k");
    assert.ok(stepTexts(v.id, "Silk").some(([, , text]) => text === "4.7k 0.1% 1206"), "STEP Silkscreen text shows variant value");

    PP.apply(brd, defs, {project: proj, reuse: false});
    const vCopy = V.apply(proj, v.id), vBrd = vCopy.documents.find(d => d.kind === "pcb");

    assert.equal(PP.inspectCopper(vBrd, defs, {project: vCopy}).state, "current", "copper text referencing R1 value keeps pour current on variant");
    const baseModel = F.analyse(proj, brd.id, {variant: null});
    const varModel = F.analyse(proj, brd.id, {variant: v.id});
    assert.equal(varModel.copper.state, "current", "Gerber does not repour copper text on variant");
    assert.equal(JSON.stringify(varModel.layers.get("Top")), JSON.stringify(baseModel.layers.get("Top")), "Gerber Top copper (pour + copper text + copper boardLabels) is identical across variants");
    assert.notEqual(JSON.stringify(varModel.layers.get("Silk")), JSON.stringify(baseModel.layers.get("Silk")), "Gerber Silkscreen still updates to variant comment");

    // Poured STEP artwork: Top copper text still matches base while Silk shows variant value.
    assert.deepEqual(stepTexts(v.id, "Top"), stepTexts(null, "Top"), "poured STEP Top copper text matches base on variant");
    assert.notDeepEqual(stepTexts(v.id, "Silk"), stepTexts(null, "Silk"), "poured STEP Silkscreen text differs on variant");

    // PDF Top copper vector ops match base identically while Silkscreen ops differ.
    const basePdf = topPdfFills(proj, brd, null), varPdf = topPdfFills(proj, brd, v.id);
    assert.equal(varPdf.fills, basePdf.fills, "PDF keeps pour around copper text on variant");
    const opShape = op => ({k: op.k, fill: op.fill, d: op.d, w: op.w});
    assert.deepEqual(varPdf.layerOps("Top").map(opShape), basePdf.layerOps("Top").map(opShape), "PDF Top copper vector ops match base identically on variant");
    assert.notDeepEqual(varPdf.layerOps("Silk").map(opShape), basePdf.layerOps("Silk").map(opShape), "PDF Silkscreen vector ops update to variant value");

    // Direct canvas vectorization helpers (partVectorText & itemVectorText) keep copper text on base while updating Silk.
    const r1Base = brd.items.find(i => i.ref === "R1"), r1Var = vBrd.items.find(i => i.ref === "R1");
    const lblBase = brd.items.find(i => i.id === "lbl-cu"), lblVar = vBrd.items.find(i => i.id === "lbl-cu");
    const partVecBase = WaffleCanvas.partVectorText(r1Base, defs.get(r1Base.def), brd);
    const partVecVar = WaffleCanvas.partVectorText(r1Var, defs.get(r1Var.def), vBrd);
    assert.deepEqual(partVecVar.filter(t => t.layer === "Top"), partVecBase.filter(t => t.layer === "Top"), "partVectorText Top copper matches base");
    assert.notDeepEqual(partVecVar.filter(t => t.layer === "Silk"), partVecBase.filter(t => t.layer === "Silk"), "partVectorText Silk updates to variant");
    assert.deepEqual(WaffleCanvas.itemVectorText(lblVar, vBrd), WaffleCanvas.itemVectorText(lblBase, brd), "itemVectorText Top copper label matches base");

    assert.ok(varPdf.bytes.includes("4.7k 0.1% 1206"), "PDF searchable text shows variant value");
    assert.ok(F.assembly(varModel, "Top", F.settle({date})).content.includes("Variant LongVal"), "assembly drawing stamps variant name");
    assert.ok(F.pickPlace(varModel, F.settle({date})).content.includes('"4.7k 0.1% 1206"'), "pick and place shows variant value");
    assert.equal(B.collect(proj, {source: "pcb", variant: v.id}).parts.find(e => e.ref === "R1").comment, "4.7k 0.1% 1206", "BOM shows variant value");
  }

  // 9e. Engine-poured + scoped clearance rule + baseOf(doc, null) + mutation detachment + displayPours deep clone
  {
    const {proj, brd, defs} = makeCopperProject();
    brd.items.find(i => i.ref === "R1").parameters = {MaxW: "0.35 mm"};
    brd.items.push({id: "t1", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[20, 10], [30, 10]]});
    const all = WaffleDesignQueryRecord.selector("all");
    proj.rules = {version: 3, units: "mm", list: [
      {id: "c1", type: "clearance", name: "ParamRef", enabled: true, priority: 1, gap: 0.6, scope: {languageVersion: 1, source: "track where width > R1.MaxW"}, scope2: all},
      {id: "c2", type: "clearance", name: "Default", enabled: true, priority: 2, gap: 0.2, scope: all, scope2: all}
    ]};
    const poly = Object.assign(PP.make([[2, 2], [38, 2], [38, 28], [2, 28]], {layer: "Top", net: "GND", connectStyle: "relief", removeDeadCopper: false}), {id: "p1"});
    delete poly.clearance;
    brd.items.push(poly);
    PP.apply(brd, defs, {project: proj, reuse: false});
    const v = V.create(proj, {name: "NarrowW"});
    V.setParts(proj, v.id, ["link-R1"], {params: {MaxW: "0.10 mm"}});
    const vCopy = V.apply(proj, v.id), vBrd = vCopy.documents.find(d => d.kind === "pcb");

    assert.equal(PP.inspectCopper(vBrd, defs, {project: vCopy}).state, "current", "scoped clearance reading part parameter stays current on variant");
    assert.equal(F.analyse(proj, brd.id, {variant: v.id}).copper.state, "current", "Gerber keeps scoped-rule pour current on variant");
    assert.equal(topPdfFills(proj, brd, v.id).fills, topPdfFills(proj, brd, null).fills, "PDF keeps scoped-rule pour on variant");

    // baseOf(vBrd, null) treats null as omitted and resolves to the base board and base project.
    assert.deepEqual(WaffleCopper.baseOf(vBrd, null), {doc: brd, project: proj}, "baseOf(vBrd, null) resolves base doc and project");
    assert.equal(PC.matchesSignature(vBrd, defs, null), PC.matchesSignature(brd, defs, proj), "matchesSignature(vBrd, defs, null) matches base");

    // Explicit different project / stricter rules passed alongside vBrd are still respected.
    const stricterRules = A.clone(WaffleRules.stored(brd, proj));
    stricterRules.list.find(r => r.id === "c2").gap = 0.8;
    const stricterProj = {...proj, rules: stricterRules};
    assert.equal(PP.inspectCopper(vBrd, defs, {project: stricterProj}).state, "stale", "explicit different options.project is still respected on variant board");
    assert.equal(PP.inspectCopper(vBrd, defs, {project: vCopy, rules: stricterRules}).state, "stale", "explicit options.rules is still respected on variant board");

    // displayPours on a deep-cloned shareCopper copy keeps current regions and filters stale ones via regionCurrent.
    const deepCopy = A.clone(vBrd);
    WaffleCopper.shareCopper(deepCopy, brd, proj, vCopy);
    assert.equal(PP.displayPours(deepCopy, defs, {project: vCopy}).length, 1, "displayPours keeps current cloned regions");
    assert.equal(PP.displayPours(deepCopy, defs, {project: stricterProj}).length, 0, "displayPours drops stale cloned regions");

    // Structural mutation detaches shareCopper cleanly (items push, WaffleCopper.replace, and self-cycle guard).
    const mutated = V.apply(proj, v.id).documents.find(d => d.kind === "pcb");
    assert.equal(WaffleCopper.baseOf(mutated, null).doc, brd);
    mutated.items.push({id: "extra-track", kind: "track", layer: "Top", net: "SIG1", width: 0.2, points: [[5, 5], [8, 5]]});
    assert.equal(WaffleCopper.baseOf(mutated, null).doc, mutated, "mutating copy.items detaches shareCopper");

    const replaced = V.apply(proj, v.id).documents.find(d => d.kind === "pcb");
    replaced.pcbDrawing = A.clone(replaced.pcbDrawing);
    WaffleCopper.shareCopper(replaced, brd, proj, vCopy);
    WaffleCopper.replace(replaced, {pours: replaced.pcbDrawing.pours, signatures: replaced.pcbDrawing.pourSignatures, version: replaced.pcbDrawing.pourSignatureVersion, stamp: replaced.sourcePourSignature});
    assert.equal(WaffleCopper.baseOf(replaced, null).doc, replaced, "WaffleCopper.replace detaches shareCopper");

    const dropped = V.apply(proj, v.id).documents.find(d => d.kind === "pcb");
    dropped.pcbDrawing = A.clone(dropped.pcbDrawing);
    WaffleCopper.shareCopper(dropped, brd, proj, vCopy);
    WaffleCopper.drop(dropped, ["p1"]);
    assert.equal(WaffleCopper.baseOf(dropped, null).doc, dropped, "WaffleCopper.drop detaches shareCopper");

    const a = {id: "a", items: []}, b = {id: "b", items: []};
    WaffleCopper.shareCopper(a, b, proj, vCopy);
    WaffleCopper.shareCopper(b, a, vCopy, proj);
    assert.equal(WaffleCopper.baseOf(b, null).doc, b, "shareCopper refuses self-cycle");
  }
}

console.log("print-variants: ok");
