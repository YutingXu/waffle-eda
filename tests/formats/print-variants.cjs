"use strict";
// "Not fitted" crosses on exported schematic and PCB PDFs for assembly variants
// (app/packages/editor-tools/variants.js, app/packages/fab-outputs/print.js, output-jobs.js).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "connectivity", "pcb-appearance", "pcb-pours", "board-shape", "stackup",
  "sch-appearance", "sch-objects", "hierarchy", "vectorize", "pcb-text-rich", "pcb-text", "canvas", "canvas-fast",
  "zip", "bom", "variants", "fab-outputs", "path-record", "pdf", "print", "output-jobs", "follow", "polygon-pour",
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
  const prevNavHost0 = globalThis.WaffleNavHost;
  let liveProject = stricterLive;
  const liveHostStub = {doc: () => board, defs: () => defs, project: () => liveProject, derive() {}, revision: () => 1, drag: () => null};
  try {
    globalThis.WaffleNavHost = liveHostStub;
    WafflePolygonPour.live.setMode("live");
    WafflePolygonPour.live.attach(liveHostStub);
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: stricterLive}), "source", "live fast path engages for the attached project");
    // Same view toggling print: false <-> true must invalidate pourCache.live on a stale board in live mode.
    const liveView = WaffleCanvas.create(P.recorder(400, 300).canvas);
    assert.equal(liveView.pourState(board, defs, stricterLive, false), "source", "live mode returns source for screen frame");
    assert.equal(liveView.pourState(board, defs, stricterLive, true), "stale", "same view invalidates pourCache.live when print=true");
    assert.equal(liveView.pourState(board, defs, stricterLive, false), "source", "same view restores source when print=false returns");
    liveProject = boardProject;
    // displayState/displayPours strip display-only flags (print, purpose) before calling inspectCopper so stateMemo is shared while inspectCopper's plain check stays pure.
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: boardProject, static: true}), "source");
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: boardProject, print: true}), "source");
    assert.equal(WafflePolygonPour.displayState(board, defs, {project: boardProject, purpose: "print"}), "source");
    // Explicit {project: null} on an ATTACHED board whose project has stricter rules must NOT fall back to
    // the attached project's rules (both with WafflePolygonPour loaded and on the no-engine fallback path).
    const ruledProject = A.clone(boardProject);
    const ruledBoard = ruledProject.documents.find(d => d.kind === "pcb");
    const ruledDefs = new Map(ruledProject.library.map(d => [d.id, d]));
    A.attachProject?.(ruledProject);
    WaffleSignals.attach(ruledProject);
    // Board is poured with default board-only rules, then stricter project rules are stored on its attached project.
    WafflePolygonPour.apply(ruledBoard, ruledDefs, {boardOnly: true, reuse: false});
    WaffleRules.store(ruledBoard, ruledProject, stricterRules);
    const attachedView = WaffleCanvas.create(P.recorder(400, 300).canvas);
    assert.equal(WaffleSignals.projectOf(ruledBoard), ruledProject, "ruledBoard is attached to ruledProject");
    assert.equal(attachedView.pourState(ruledBoard, ruledDefs, ruledProject), "stale", "attached board is stale under stricter ruledProject");
    assert.equal(attachedView.pourState(ruledBoard, ruledDefs, undefined), "stale", "omitted project infers attached ruledProject");
    assert.equal(attachedView.pourState(ruledBoard, ruledDefs, null), "source", "explicit project: null on attached board does not fall back to ruledProject");
    assert.ok(attachedView.internals().pourFrame(ruledBoard, ruledDefs, {project: null}).pours?.length > 0, "explicit project: null keeps board-only current pours on attached board");
    const savedPP = globalThis.WafflePolygonPour;
    try {
      delete globalThis.WafflePolygonPour;
      assert.equal(WafflePCBPours.matchesSignature(ruledBoard, ruledDefs, ruledProject), false, "matchesSignature(..., ruledProject) is false under stricter rules");
      assert.equal(WafflePCBPours.matchesSignature(ruledBoard, ruledDefs), false, "matchesSignature with omitted project infers projectOf(doc)");
      assert.equal(WafflePCBPours.matchesSignature(ruledBoard, ruledDefs, null), true, "WafflePCBPours.matchesSignature(..., null) does not fall back to projectOf(doc)");
      const noEngineView = WaffleCanvas.create(P.recorder(400, 300).canvas);
      assert.equal(noEngineView.pourState(ruledBoard, ruledDefs, ruledProject), "stale", "no-engine pourState sees stale under stricter ruledProject");
      assert.equal(noEngineView.pourState(ruledBoard, ruledDefs, null), "source", "no-engine pourState(ruledBoard, ruledDefs, null) on attached board does not fall back to projectOf");
    } finally {
      globalThis.WafflePolygonPour = savedPP;
    }
    const memoScreen = WafflePolygonPour.inspectCopper(board, defs, {project: boardProject});
    assert.equal(WafflePolygonPour.inspectCopper(board, defs, {project: boardProject}), memoScreen, "inspectCopper reuses stateMemo for plain {project}");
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
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: boardProject, static: true}).every(r => !r.patch), true, "live tile patches do not leak to static: true");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: boardProject, print: true}).every(r => !r.patch), true, "live tile patches do not leak to print: true");
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: boardProject, purpose: "print"}).every(r => !r.patch), true, "live tile patches do not leak to purpose: print");
    WafflePolygonPour.tiles.patches.clear();
  } finally {
    WafflePolygonPour.live.reset();
    WafflePolygonPour.live.setMode(prevMode);
    if (prevNavHost0 === undefined) delete globalThis.WaffleNavHost; else globalThis.WaffleNavHost = prevNavHost0;
  }

  // Active Repour All animation and live tile patches on the live editor board must never leak into
  // cloned/variant/print/staticOptions/purpose:"print" renders sharing the same doc.id or region objects.
  const prevNavHost = globalThis.WaffleNavHost, prevPower = globalThis.WafflePower, prevDoc = globalThis.document;
  const prevMotion = globalThis.WaffleMotion, prevAnim = globalThis.WafflePourAnim, prevPaint = globalThis.WafflePourPaint, prevPainter = WafflePCBPours.painter();
  const prevRaf = globalThis.requestAnimationFrame, prevPerf = globalThis.performance, prevPath2D = globalThis.Path2D;
  const originalPours = board.pcbDrawing.pours;
  const extraFiles = ["editor-motion.js", "pour-paint.js", "pour-anim.js"].map(f => appFile(f));
  const hadCached = extraFiles.map(f => !!(require.cache && require.cache[f]));
  let animClock = 1000, navProject = boardProject;
  const animFrames = [];
  try {
    globalThis.performance = {now: () => animClock};
    globalThis.requestAnimationFrame = fn => { animFrames.push(fn); return animFrames.length; };
    globalThis.document = {documentElement: {getAttribute: k => k === "data-motion" ? "full" : null}};
    globalThis.WafflePower = {efficient: () => false, visible: () => true, frame: fn => requestAnimationFrame(fn)};
    globalThis.WaffleNavHost = {
      addRenderer: () => () => {}, on: () => () => {}, doc: () => board, defs: () => defs,
      project: () => navProject, view: () => ({pourState: () => "source"}), redraw() {}, redrawOverlay() {},
    };
    for (const f of extraFiles) require(f);
    const Anim = globalThis.WafflePourAnim;
    const stepAnim = (ms = 16, n = 1) => { for (let k = 0; k < n; k++) { animClock += ms; for (const f of animFrames.splice(0)) f(animClock); } };
    const restingBaseOps = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: null}).pages[0].list);
    const restingVarOps = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: "Test"}).pages[0].list);

    const tok = {};
    const fakeNew = [{...originalPours[0], bounds: [2, 2, 18, 12]}];
    assert.equal(Anim.begin({doc: board, ids: ["gndpour"], estimateMs: 1000, token: tok}), true);
    Anim.solving(tok, "gndpour");
    Anim.done(tok, "gndpour", fakeNew);
    stepAnim(16, 2);   // mid-sweep reveal: originalPours[0] has an active sweep clip in Anim
    assert.ok(Anim.active(board) && Anim.of(originalPours[0], board)?.clip, "live board is mid-sweep");

    // 1. Stale cloned board (same doc.id) and foreign opts.project must not short-circuit pourState to "source".
    const staleCloneRender = renderFilled(stricter, clonedBoard, clonedDefs);
    assert.equal(staleCloneRender.state, "stale", "active animation on live board does not make stale clone report source");
    assert.equal(staleCloneRender.fills, hiddenRender.fills, "stale clone does not paint live board's animated pour");
    const animView = WaffleCanvas.create(P.recorder(400, 300).canvas);
    assert.equal(animView.pourState(board, defs, stricterLive, false), "stale", "foreign opts.project on live board skips WafflePourAnim shortcut");

    // Switching print=false <-> print=true on the SAME view while WafflePourAnim is active on a stale board.
    navProject = stricterLive;
    assert.equal(animView.pourState(board, defs, stricterLive, false), "source", "active animation reports source on screen frame");
    assert.equal(animView.pourState(board, defs, stricterLive, true), "stale", "same view reports stale when print=true bypasses animation");
    assert.equal(animView.pourState(board, defs, stricterLive, false), "source", "same view returns source when print=false resumes");
    // design-drop-service (purpose: "print") and diff-export/diff-view (staticOptions with static: true, no print: true) must NOT pick up active animation.
    const dropOpts = WaffleCanvas.staticOptions(board, stricterLive, {purpose: "print"});
    const diffOpts = WaffleCanvas.staticOptions(board, stricterLive);
    assert.equal(diffOpts.static, true, "staticOptions sets static: true");
    assert.equal(diffOpts.print, undefined, "staticOptions does not force print: true white-paper styling");
    assert.equal(animView.internals().pourFrame(board, defs, dropOpts).live, false, "staticOptions with purpose: print is non-live");
    assert.equal(animView.internals().pourFrame(board, defs, dropOpts).state, "stale", "design-drop-service purpose: print ignores WafflePourAnim");
    assert.equal(animView.internals().pourFrame(board, defs, diffOpts).live, false, "staticOptions (static: true) is non-live");
    assert.equal(animView.internals().pourFrame(board, defs, diffOpts).state, "stale", "diff-export/diff-view staticOptions ignores WafflePourAnim");
    // Partial repour (options.only) animation must not unhide unrelated stale pours when !sameLiveDisplay.
    const tokPartial = {};
    assert.equal(Anim.begin({doc: board, ids: ["other-pour"], estimateMs: 1000, token: tokPartial}), true);
    assert.equal(WafflePolygonPour.displayPours(board, defs, {project: stricterLive}).length, 0,
      "partial animation of another pour id must not unhide unrelated stale gndpour");
    assert.equal(Anim.begin({doc: board, ids: ["gndpour"], estimateMs: 1000, token: tok}), true);
    Anim.solving(tok, "gndpour"); Anim.done(tok, "gndpour", fakeNew); stepAnim(16, 2);
    navProject = boardProject;

    // 2. Variant PDF (shallow clone sharing region objects) and base PDF (print: true) match resting PDFs without sweep clips.
    const varPdfOps = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: "Test"}).pages[0].list);
    assert.equal(varPdfOps, restingVarOps, "variant PDF during mid-sweep reveal is not clipped or faded by live animation");
    const basePdfOps = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: null}).pages[0].list);
    assert.equal(basePdfOps, restingBaseOps, "base PDF during mid-sweep reveal is not clipped or faded by live animation");

    // 3. Post-commit reveal tail: rendering/printing a deep clone (different pcbDrawing.pours) must NOT stop the live run.
    board.pcbDrawing.pours = [...originalPours];
    Anim.end(tok, {committed: true});
    assert.ok(Anim.run && Anim.run.ended, "post-commit reveal is active");
    const clonedDuringTail = renderFilled(cloned, clonedBoard, clonedDefs);
    assert.equal(clonedDuringTail.fills, baseRender.fills, "deep clone renders its own pours during post-commit reveal");
    assert.ok(Anim.run && Anim.active(board), "rendering deep clone during post-commit reveal does not stop live animation");
    PR.build(cloned, {date, documents: [clonedBoard.id], layerSets: ["bottom"], variant: null});
    assert.ok(Anim.run && Anim.active(board), "printing deep clone during post-commit reveal does not stop live animation");
    Anim.stop();

    // 4. End-to-end live tile patch (tiles.patches + tiles.clipped on shared stored region) must NOT punch holes in base or variant PDFs.
    globalThis.Path2D = class { constructor() {} rect() {} moveTo() {} lineTo() {} };
    const pt = {id: "gndpour", doc: board, shown: new Set([0]), alpha: 1, rects: [[4, 4, 12, 10]], path: new Path2D(),
      region: {layer: "Bottom", net: "GND", polygon: "gndpour", bounds: [3, 3, 13, 11], count: 0, data: "", patch: null}};
    pt.region.patch = pt;
    WafflePolygonPour.tiles.patches.set("gndpour", pt);
    // Populate tiles.clipped for originalPours[0] via a live displayPours call.
    assert.ok(WafflePolygonPour.displayPours(board).includes(pt.region), "live displayPours activates tile patch and clips stored region");
    const patchedBasePdf = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: null}).pages[0].list);
    assert.equal(patchedBasePdf, restingBaseOps, "base PDF is unaffected by active live tile patch clipping the stored region");
    const patchedVarPdf = JSON.stringify(PR.build(boardProject, {date, documents: [board.id], layerSets: ["bottom"], variant: "Test"}).pages[0].list);
    assert.equal(patchedVarPdf, restingVarOps, "variant PDF (shallow clone sharing region) is unaffected by live tile patch");
    WafflePolygonPour.tiles.patches.clear();
  } finally {
    globalThis.WafflePourAnim?.stop?.();
    WafflePolygonPour.tiles.patches.clear();
    board.pcbDrawing.pours = originalPours;
    if (require.cache) extraFiles.forEach((f, i) => { if (!hadCached[i]) delete require.cache[f]; });
    if (prevNavHost === undefined) delete globalThis.WaffleNavHost; else globalThis.WaffleNavHost = prevNavHost;
    if (prevPower === undefined) delete globalThis.WafflePower; else globalThis.WafflePower = prevPower;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevMotion === undefined) delete globalThis.WaffleMotion; else globalThis.WaffleMotion = prevMotion;
    if (prevAnim === undefined) delete globalThis.WafflePourAnim; else globalThis.WafflePourAnim = prevAnim;
    if (prevPaint === undefined) delete globalThis.WafflePourPaint; else globalThis.WafflePourPaint = prevPaint;
    WafflePCBPours.setPainter(prevPainter);
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
    if (prevPath2D === undefined) delete globalThis.Path2D; else globalThis.Path2D = prevPath2D;
  }
}

console.log("print-variants: ok");
