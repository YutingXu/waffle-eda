"use strict";
// Synthetic end-to-end regression suite for systemic Eagle & EasyEDA import/export fixes.
// Verifies real downstream consumers: polygon pours, DRC rules, Gerber/Excellon fab outputs,
// schematic netlists, board outlines, resolved land geometry, and export fixed-point stability.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), root = path.join(__dirname, "../..");
for (const m of [
  "model", "sch-objects", "sch-appearance", "sch-fields", "hierarchy", "spatial", "net-intent", "signals",
  "altium-rules", "altium-ids", "component-classes", "query", "pcb-appearance", "pcb-draw",
  "pcb-pours", "board-shape", "board-shape-sources", "stackup", "viastack", "engine-core",
  "rules", "project-rules", "polygon-pour", "drc-pours", "resolved-land", "mask-openings",
  "land-contours", "vectorize", "pcb-text-rich", "pcb-text", "designator-place", "rigid-flex",
  "flex-fold", "zip", "variants", "bom", "fab-outputs", "board-edit", "net-ties", "erc",
  "sexpr", "source-file", "pcb-import", "import-formats", "import-eagle", "import-easyeda-log",
  "import-easyeda", "import-easyeda-pro", "import-link", "io", "altium-rule-conversion", "import-rules",
  "translator-table", "translator-registry", "translator-provenance", "format-2-codec",
  "format-2-units", "format-2-values", "format-2-model", "translator-adapters", "translators",
  "export-eagle", "export-easyeda", "export-easyeda-standard", "export-easyeda-pro",
  "gerber-parse"
]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const A = Waffle, T = WaffleTranslators, enc = new TextEncoder(), dec = new TextDecoder();
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const fileOf = (name, text) => ({name, bytes: typeof text === "string" ? enc.encode(text) : text});
const importFiles = files => T.import(files.map(f => ({name: f.name, bytes: f.bytes || enc.encode(f.text)})), {source_rules: "use"});
const eagleExport = (model, opts = {}, sink = {add() {}}) => WaffleEagleExport.export(model, opts, sink);
const pcbOf = p => p.documents.find(d => d.kind === "pcb");
const schOf = p => p.documents.find(d => d.kind === "schematic");
const defsOf = p => new Map((p.library || []).map(d => [d.id, d]));

function eagleBoard(inner, rules = "") {
  return `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><board>
    <plain>
      <wire x1="0" y1="0" x2="20" y2="0" width="0.1" layer="20"/>
      <wire x1="20" y1="0" x2="20" y2="20" width="0.1" layer="20"/>
      <wire x1="20" y1="20" x2="0" y2="20" width="0.1" layer="20"/>
      <wire x1="0" y1="20" x2="0" y2="0" width="0.1" layer="20"/>
    </plain>
    <designrules name="default">${rules}</designrules>
    ${inner}
  </board></drawing></eagle>`;
}

function pourDoc(project, doc) {
  const defs = defsOf(project);
  WafflePolygonPour.adopt(doc, defs, {project});
  return doc.pcbDrawing?.pours || [];
}

function fabFiles(project, doc) {
  const out = WaffleFabOutputs.build(project, doc, {date: new Date("2026-01-01T00:00:00Z"), fileStem: "test"});
  return new Map(out.files.map(f => [f.name, f.content]));
}

function gerberText(files, ext) {
  for (const [k, v] of files) if (k.endsWith(ext)) return v;
  return "";
}

function unpackRing(ring) {
  if (!ring || !ring.length) return [];
  if (Array.isArray(ring[0])) return ring;
  const pts = [];
  for (let i = 0; i + 1 < ring.length; i += 2) pts.push([ring[i], ring[i + 1]]);
  return pts;
}

function ringArea(ring) {
  const pts = unpackRing(ring);
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

function pourArea(regions, layer) {
  let area = 0;
  for (const r of regions) {
    if (r.layer !== layer) continue;
    const rings = WafflePolygonPour.rings(r);
    if (!rings.length) continue;
    area += ringArea(rings[0]);
    for (let i = 1; i < rings.length; i++) area -= ringArea(rings[i]);
  }
  return area;
}

// ------------------------------------------------------------------ 1. Eagle signal-owned cutout polygon
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P"><smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/></package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="3" y="3"/></elements>
    <signals><signal name="GND">
      <contactref element="U1" pad="1"/>
      <polygon width="0.2" layer="1"><vertex x="1" y="1"/><vertex x="19" y="1"/><vertex x="19" y="19"/><vertex x="1" y="19"/></polygon>
      <polygon width="0.2" layer="1" pour="cutout"><vertex x="6" y="6"/><vertex x="14" y="6"/><vertex x="14" y="14"/><vertex x="6" y="14"/></polygon>
    </signal></signals>`);
  const {model} = importFiles([fileOf("cutout.brd", xml)]);
  const doc = pcbOf(model);
  const cutouts = doc.items.filter(i => i.kind === "polygon" && i.cutout);
  assert.equal(cutouts.length, 1, "signal-owned pour='cutout' imports as cutout polygon");
  assert.equal(cutouts[0].net, "", "cutout polygon has empty net");
  const poured = pourDoc(model, doc);
  const area = pourArea(poured, "Top");
  // 18x18 outer = 324 mm^2 minus 8x8 cutout = 64 mm^2 -> ~260 mm^2 (not ~324 mm^2)
  assert.ok(area > 220 && area < 280, "cutout clears interior of GND pour: area=" + area);
}

// ------------------------------------------------------------------ 2. Eagle mdCopperDimension edge & NPTH hole clearance
{
  const xml = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><board>
    <plain>
      <wire x1="0" y1="0" x2="25" y2="0" width="0.1" layer="20"/>
      <wire x1="25" y1="0" x2="25" y2="20" width="0.1" layer="20"/>
      <wire x1="25" y1="20" x2="0" y2="20" width="0.1" layer="20"/>
      <wire x1="0" y1="20" x2="0" y2="0" width="0.1" layer="20"/>
      <hole x="12.5" y="10" drill="3.5"/>
    </plain>
    <designrules name="default">
      <param name="mdCopperDimension" value="40mil"/>
    </designrules>
    <libraries><library name="L"><packages><package name="P"><smd name="1" x="0" y="0" dx="1" dy="1" layer="16"/></package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="4" y="4"/></elements>
    <signals><signal name="GND">
      <contactref element="U1" pad="1"/>
      <polygon width="0.2" layer="16"><vertex x="0" y="0"/><vertex x="25" y="0"/><vertex x="25" y="20"/><vertex x="0" y="20"/></polygon>
    </signal></signals>
  </board></drawing></eagle>`;
  const {model} = importFiles([fileOf("edge-clear.brd", xml)]);
  const doc = pcbOf(model);
  const poly = doc.items.find(i => i.kind === "polygon");
  assert.ok(near(poly.boardClearance, 1.016, 1e-3), "polygon boardClearance set from mdCopperDimension");
  const poured = pourDoc(model, doc);
  const allPts = poured.flatMap(r => WafflePolygonPour.rings(r).flatMap(unpackRing));
  assert.ok(allPts.length > 0, "GND pour generated copper");
  const minX = Math.min(...allPts.map(p => p[0])), maxX = Math.max(...allPts.map(p => p[0]));
  assert.ok(minX >= 0.95 && maxX <= 24.05, "pour pulled back ~1.016 mm from board edge: " + minX + ".." + maxX);
  // Check distance to NPTH mounting hole center (12.5, -10) is >= r (1.75) + mdCopperDimension (1.016) - tol
  const minHoleDist = Math.min(...allPts.map(p => Math.hypot(p[0] - 12.5, p[1] + 10)));
  assert.ok(minHoleDist >= 1.75 + 0.95, "pour pulled back ~1.016 mm from NPTH hole: dist=" + minHoleDist);
  // Export preserves mdCopperDimension
  const exp = eagleExport(model, {});
  assert.match(exp.files.find(f => f.name.endsWith(".brd")).text, /name="mdCopperDimension"\s+value="1\.016mm"/);
}

// ------------------------------------------------------------------ 3. Eagle rotated <rectangle> across plain, package, symbol & round-trip
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="1" cream="no"/>
      <rectangle x1="-1" y1="-0.3" x2="1" y2="0.3" layer="31" rot="R90"/>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
    <signals/>`);
  const xmlWithPlain = xml.replace("</plain>", '<rectangle x1="2" y1="4" x2="10" y2="6" layer="1" rot="R90"/></plain>');
  const {model} = importFiles([fileOf("rotrect.brd", xmlWithPlain)]);
  const doc = pcbOf(model);
  const plainRect = doc.items.find(i => i.kind === "graphic" && i.layer === "Top");
  const xs = plainRect.points.map(p => p[0]), ys = plainRect.points.map(p => p[1]);
  assert.ok(near(Math.max(...xs) - Math.min(...xs), 2, 1e-3), "plain R90 8x2 rect has width 2");
  assert.ok(near(Math.max(...ys) - Math.min(...ys), 8, 1e-3), "plain R90 8x2 rect has height 8");
  const pkgRect = model.library[0].footprint.shapes.find(s => s.layer === "Top paste");
  const pxs = pkgRect.points.map(p => p[0]), pys = pkgRect.points.map(p => p[1]);
  assert.ok(near(Math.max(...pxs) - Math.min(...pxs), 0.6, 1e-3), "package R90 2x0.6 tCream rect has width 0.6");
  assert.ok(near(Math.max(...pys) - Math.min(...pys), 2.0, 1e-3), "package R90 2x0.6 tCream rect has height 2.0");
  // Round-trip via Eagle export preserves rotated rectangle
  const exp = eagleExport(model, {});
  const re = importFiles(exp.files).model;
  const rePlain = pcbOf(re).items.find(i => i.kind === "graphic" && i.layer === "Top");
  const rxs = rePlain.points.map(p => p[0]), rys = rePlain.points.map(p => p[1]);
  assert.ok(near(Math.max(...rxs) - Math.min(...rxs), 2, 1e-3) && near(Math.max(...rys) - Math.min(...rys), 8, 1e-3), "rotated rectangle survives Eagle round-trip");
}

// ------------------------------------------------------------------ 4. Eagle mlViaStopLimit untents vias > limit in GTS/GBS
{
  const xml = eagleBoard(`
    <libraries/><elements/>
    <signals><signal name="N1">
      <via x="5" y="5" extent="1-16" drill="0.4" diameter="0.8"/>
      <via x="10" y="5" extent="1-16" drill="0.2" diameter="0.6"/>
      <via x="15" y="5" extent="1-16" drill="0.2" diameter="0.6" alwaysstop="yes"/>
    </signal></signals>`, `<param name="mlViaStopLimit" value="0.3mm"/>`);
  const {model} = importFiles([fileOf("viastop.brd", xml)]);
  const doc = pcbOf(model);
  const vias = doc.items.filter(i => i.kind === "via").sort((a, b) => a.x - b.x);
  assert.deepEqual(vias.map(v => v.tent), [
    {top: false, bottom: false}, // 0.4 > 0.3 -> open
    {top: true, bottom: true},   // 0.2 <= 0.3 -> tented
    {top: false, bottom: false}  // alwaysstop="yes" -> open
  ], "mlViaStopLimit controls via.tent");
  const gts = gerberText(fabFiles(model, doc), ".GTS");
  const parsed = WaffleGerberParser.parseGerber(gts);
  assert.equal(parsed.flashCount, 2, "GTS emits mask openings for the 2 untented vias only");
  // Round-trip preserves via tenting
  const re = importFiles(eagleExport(model, {}).files).model;
  const reVias = pcbOf(re).items.filter(i => i.kind === "via").sort((a, b) => a.x - b.x);
  assert.deepEqual(reVias.map(v => v.tent), [{top: false, bottom: false}, {top: true, bottom: true}, {top: false, bottom: false}], "via tenting survives Eagle round-trip");
}

// ------------------------------------------------------------------ 5. Eagle filled <polygon width="W"> sets strokeOutline: true
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="1" cream="no"/>
      <polygon width="0.1" layer="31"><vertex x="-0.33" y="-0.33"/><vertex x="0.33" y="-0.33"/><vertex x="0.33" y="0.33"/><vertex x="-0.33" y="0.33"/></polygon>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
    <signals/>`);
  const {model} = importFiles([fileOf("cream-poly.brd", xml)]);
  const doc = pcbOf(model);
  const pasteShape = model.library[0].footprint.shapes.find(s => s.layer === "Top paste");
  assert.equal(pasteShape.strokeOutline, true, "filled Eagle polygon sets strokeOutline: true");
  const gtp = gerberText(fabFiles(model, doc), ".GTP");
  const parsed = WaffleGerberParser.parseGerber(gtp);
  assert.ok(parsed.drawCount > 0, "GTP strokes polygon outline by width W in addition to filling interior");
}

// ------------------------------------------------------------------ 6. Eagle isolated signal polygon retains copper
{
  const xml = eagleBoard(`
    <libraries/><elements/>
    <signals><signal name="SHIELD">
      <polygon width="0.2" layer="16"><vertex x="2" y="2"/><vertex x="18" y="2"/><vertex x="18" y="18"/><vertex x="2" y="18"/></polygon>
    </signal></signals>`);
  const {model} = importFiles([fileOf("shield.brd", xml)]);
  const doc = pcbOf(model);
  const poly = doc.items.find(i => i.kind === "polygon");
  assert.equal(poly.removeDeadCopper, false, "isolated signal polygon keeps removeDeadCopper: false");
  const area = pourArea(pourDoc(model, doc), "Bottom");
  assert.ok(area > 200, "isolated signal shield pours copper: area=" + area);
}

// ------------------------------------------------------------------ 7. Eagle plain filled copper <circle width="0"> and radius="0" dot survive round-trip
{
  const xml = eagleBoard(`<libraries/><elements/><signals/>`).replace("</plain>",
    '<circle x="10" y="10" radius="2" width="0" layer="1"/><circle x="5" y="5" radius="0" width="1.2" layer="1"/></plain>');
  const {model} = importFiles([fileOf("circles.brd", xml)]);
  const exp = eagleExport(model, {});
  const brdText = exp.files.find(f => f.name.endsWith(".brd")).text;
  assert.ok(!/<polygon\b/.test(brdText), "filled copper circles export as <circle>, never dead-copper <polygon>");
  const re = importFiles(exp.files).model;
  const reDoc = pcbOf(re);
  const graphics = reDoc.items.filter(i => i.kind === "graphic" && i.layer === "Top" && i.fill);
  assert.equal(graphics.length, 2, "both filled copper circles survive Eagle round-trip");
  const radii = graphics.map(g => (Math.max(...g.points.map(p => p[0])) - Math.min(...g.points.map(p => p[0]))) / 2).sort((a, b) => a - b);
  assert.ok(near(radii[0], 0.6, 1e-2) && near(radii[1], 2.0, 1e-2), "circle radii preserved: " + radii);
}

// ------------------------------------------------------------------ 8. Eagle edgeOf small-radius fillet reaches byte-level fixed point
{
  const xml = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><board>
    <plain>
      <wire x1="0.3" y1="0" x2="10" y2="0" width="0.1" layer="20"/>
      <wire x1="10" y1="0" x2="10" y2="10" width="0.1" layer="20"/>
      <wire x1="10" y1="10" x2="0" y2="10" width="0.1" layer="20"/>
      <wire x1="0" y1="10" x2="0" y2="0.3" width="0.1" layer="20"/>
      <wire x1="0" y1="0.3" x2="0.3" y2="0" width="0.1" layer="20" curve="90"/>
    </plain>
    <libraries/><elements/><signals/>
  </board></drawing></eagle>`;
  const e1 = eagleExport(importFiles([fileOf("fillet.brd", xml)]).model, {});
  const e2 = eagleExport(importFiles(e1.files).model, {});
  assert.equal(e2.files[0].text, e1.files[0].text, "0.3 mm fillet outline reaches byte-level E1 === E2 fixed point");
}

// ------------------------------------------------------------------ 9. Eagle shape="offset" pad (Top & Bottom, R0 & R90)
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <pad name="1" x="0" y="0" drill="0.8" diameter="1.6" shape="offset" rot="R0"/>
      <pad name="2" x="4" y="0" drill="0.8" diameter="1.6" shape="offset" rot="R90"/>
    </package></packages></library></libraries>
    <elements>
      <element name="J1" library="L" package="P" x="5" y="10"/>
      <element name="J2" library="L" package="P" x="15" y="10" rot="MR0"/>
    </elements>
    <signals/>`);
  const {model} = importFiles([fileOf("offset.brd", xml)]);
  const doc = pcbOf(model), defs = defsOf(model);
  const j1 = doc.items.find(i => i.ref === "J1"), j2 = doc.items.find(i => i.ref === "J2");
  const fp1 = Waffle.placedFootprint(defs, j1, doc), fp2 = Waffle.placedFootprint(defs, j2, doc);
  const p1 = fp1.pads.find(p => p.number === "1"), p2 = fp1.pads.find(p => p.number === "2");
  assert.equal(p1.stackMode, "tmb");
  assert.ok(near(p1.padStack.Top.x - p1.x, 0.8, 1e-3) && near(p1.padStack.Top.y - p1.y, 0, 1e-3), "R0 offset pad shifts +0.8 mm along X");
  assert.ok(near(p2.padStack.Top.x - p2.x, 0, 1e-3) && near(p2.padStack.Top.y - p2.y, -0.8, 1e-3), "R90 offset pad shifts -0.8 mm along Waffle Y");
  // Export back emits shape="offset" and round-trips both Top & Bottom identically
  const exp = eagleExport(model, {});
  const brdXml = exp.files.find(f => f.name.endsWith(".brd")).text;
  assert.match(brdXml, /shape="offset"/);
  const re = importFiles(exp.files).model, reDoc = pcbOf(re), reDefs = defsOf(re);
  const rj2 = reDoc.items.find(i => i.ref === "J2");
  const rfp2 = Waffle.placedFootprint(reDefs, rj2, reDoc);
  assert.ok(near(rfp2.pads.find(p => p.number === "1").padStack.Top.x, fp2.pads.find(p => p.number === "1").padStack.Top.x, 1e-3), "Bottom mirrored offset pad survives round-trip");
}

// ------------------------------------------------------------------ 10. Eagle thermals="no" & mask/paste frame rules
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="2" dy="2" layer="1" thermals="no"/>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
    <signals><signal name="GND">
      <contactref element="U1" pad="1"/>
      <polygon width="0.2" layer="1"><vertex x="2" y="2"/><vertex x="18" y="2"/><vertex x="18" y="18"/><vertex x="2" y="18"/></polygon>
    </signal></signals>`,
    `<param name="mlMinStopFrame" value="0mil"/><param name="mlMaxStopFrame" value="0mil"/><param name="mlMinCreamFrame" value="2mil"/>`);
  const {model} = importFiles([fileOf("thermals-mask.brd", xml)]);
  const doc = pcbOf(model);
  assert.equal(model.library[0].footprint.pads[0].thermals, false, "pad.thermals=false imported");
  const poly = doc.items.find(i => i.kind === "polygon");
  const u1 = doc.items.find(i => i.ref === "U1");
  assert.equal(poly.connectOverrides[u1.id + ":1"], "direct", "thermals='no' sets direct connectOverride on GND pour");
  const rules = WaffleRules.stored(doc, model);
  const maskRule = rules.list.find(r => r.type === "solderMask");
  const pasteRule = rules.list.find(r => r.type === "pasteMask");
  assert.equal(maskRule.expansion, 0, "mlMinStopFrame=0mil sets solderMask expansion to 0");
  assert.ok(near(pasteRule.expansion, -0.0508, 1e-4), "mlMinCreamFrame=2mil sets pasteMask expansion to -0.0508");
}

// ------------------------------------------------------------------ 11. Eagle omitted polygon rank defaults to 1 & duplicate smashed VALUE attrs
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/>
    </package></packages></library></libraries>
    <elements><element name="R1" library="L" package="P" x="10" y="10" value="10k" smashed="yes">
      <attribute name="VALUE" x="10" y="12" size="1.0" layer="27"/>
      <attribute name="VALUE" x="10" y="8" size="1.0" layer="21"/>
    </element></elements>
    <signals>
      <signal name="A"><polygon width="0.2" layer="1" rank="1"><vertex x="1" y="1"/><vertex x="9" y="1"/><vertex x="9" y="9"/><vertex x="1" y="9"/></polygon></signal>
      <signal name="B"><polygon width="0.2" layer="1"><vertex x="5" y="5"/><vertex x="15" y="5"/><vertex x="15" y="15"/><vertex x="5" y="15"/></polygon></signal>
    </signals>`);
  const {model} = importFiles([fileOf("rank-smashed.brd", xml)]);
  const doc = pcbOf(model);
  const polys = doc.items.filter(i => i.kind === "polygon");
  assert.deepEqual(polys.map(p => p.pourIndex), [1, 1], "omitted polygon rank defaults to 1 (does not outrank rank='1')");
  const r1 = doc.items.find(i => i.ref === "R1");
  const vals = (r1.boardLabels || []).filter(l => l.field === "value");
  assert.equal(vals.length, 2, "both smashed VALUE attributes on layers 27 and 21 survive import");
  const exp = eagleExport(model, {});
  const brdXml = exp.files.find(f => f.name.endsWith(".brd")).text;
  assert.equal((brdXml.match(/<attribute name="VALUE"/g) || []).length, 2, "both smashed VALUE attributes survive Eagle export");
}

// ------------------------------------------------------------------ 12. Eagle inner layer guard, Milling rect/poly cutouts, reversed/zero-span vias
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="2"/>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="5" y="5"/></elements>
    <signals><signal name="N1">
      <via x="10" y="10" extent="16-1" drill="0.3" diameter="0.6"/>
      <via x="12" y="10" extent="1-1" drill="0.3" diameter="0.6"/>
    </signal></signals>`, `<param name="layerSetup" value="(1*16)"/>`).replace("</plain>",
    '<rectangle x1="14" y1="2" x2="18" y2="6" layer="46"/><polygon width="0.1" layer="46"><vertex x="14" y="12"/><vertex x="18" y="12"/><vertex x="16" y="16"/></polygon></plain>');
  const {model} = importFiles([fileOf("edge-cases.brd", xml)]);
  const doc = pcbOf(model);
  assert.ok(!model.library[0].footprint.pads.some(p => p.layer === "Inner 0"), "never maps inner layer to invalid 'Inner 0'");
  assert.equal(doc.boardShape.cutouts.length, 2, "layer 46 rectangle and polygon become boardShape cutouts");
  const vias = doc.items.filter(i => i.kind === "via");
  assert.equal(vias.length, 1, "zero-span via 1-1 is dropped, reversed 16-1 is kept");
  assert.equal(vias[0].fromLayer, undefined, "normalized 16-1 through-hole via has clean Top-Bottom span");
}

// ------------------------------------------------------------------ 13. Eagle 4-layer stackup round-trip & E1 === E2 fixed point (standalone pad, flip, via restring)
{
  const list16 = m => Array.from({length: 16}, (_, i) => m[i + 1] || "0.035mm").join(" ");
  const list15 = m => Array.from({length: 15}, (_, i) => m[i + 1] || "0.1mm").join(" ");
  const brd = eagleBoard(`
    <libraries><library name="L"><packages><package name="R0603">
      <smd name="1" x="-0.8" y="0" dx="0.8" dy="0.9" layer="1"/>
      <smd name="2" x="0.8" y="0" dx="0.8" dy="0.9" layer="1"/>
    </package></packages></library></libraries>
    <elements>
      <element name="R1" library="L" package="R0603" x="5" y="10" value="10k"/>
      <element name="R2" library="L" package="R0603" x="15" y="10" value="10k"/>
    </elements>
    <signals><signal name="N1"><contactref element="R1" pad="1"/><contactref element="R2" pad="1"/></signal></signals>`,
    `<param name="layerSetup" value="(1*2+15*16)"/>
     <param name="mtCopper" value="${list16({1: "0.035mm", 2: "0.018mm", 15: "0.018mm", 16: "0.035mm"})}"/>
     <param name="mtIsolate" value="${list15({1: "0.2mm", 2: "1.0mm", 15: "0.2mm"})}"/>
     <param name="rlMinViaOuter" value="10mil"/>`);
  const {model, provenance} = importFiles([fileOf("stack-fp.brd", brd)]);
  const doc = pcbOf(model);
  // Flip R2 to Bottom, add standalone SMD pad & tight-annular-ring via (0.8/0.4 -> 0.2mm < 10mil)
  const r2 = doc.items.find(i => i.ref === "R2");
  WaffleBoardEdit.flip(doc, model, [r2.id]);
  doc.items.push(
    {id: A.id(), kind: "pad", number: "1", x: 10, y: -5, w: 1, h: 1, drill: 0, shape: "rect", layer: "Top", angle: 0, net: "N1"},
    {id: A.id(), kind: "via", x: 10, y: -15, diameter: 0.8, drill: 0.4, layer: "Multi", net: "N1"}
  );
  const e1 = eagleExport(model, {provenance});
  const brd1 = e1.files.find(f => f.name.endsWith(".brd")).text;
  assert.match(brd1, /name="layerSetup"\s+value="\(1\*2\+15\*16\)"/, "preserves core '*' vs prepreg '+' and inner layer numbers (1*2+15*16)");
  assert.match(brd1, /name="mtCopper"/);
  assert.match(brd1, /name="mtIsolate"/);
  const re1Imp = importFiles(e1.files), re1 = re1Imp.model;
  const reStack = pcbOf(re1).stackup;
  assert.ok(reStack && WaffleStackup.copperLayers(pcbOf(re1)).length === 4, "4-layer stackup survives Eagle round-trip");
  const th = reStack.layers.filter(l => /Signal|Dielectric/.test(l.type)).map(l => [l.thickness, l.dielectric]);
  assert.deepEqual(th, [[.035, undefined], [.2, "Core"], [.018, undefined], [1, "Prepreg"], [.018, undefined], [.2, "Core"], [.035, undefined]]);
  const e2 = eagleExport(re1, {provenance: re1Imp.provenance});
  assert.equal(e2.files[0].text, e1.files[0].text, "standalone pad, flipped part, and tight via reach E1 === E2 fixed point");
}

// ------------------------------------------------------------------ 14. Eagle exporter: min(w,h)<=drill, NPTH copper warning, vertical oval, sourcePour skip, footprint via
{
  const p = A.project("EaglePadFixes"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "qfn", name: "QFN", prefix: "U", value: "QFN",
    footprint: {
      name: "QFN", shapes: [],
      pads: [
        {number: "1", x: 0, y: 0, w: 1.46, h: 1.05, drill: 1.2, shape: "roundrect", layer: "Multi"},
        {number: "2", x: 4, y: 0, w: 3.6, h: 3.6, drill: 3.2, plated: false, shape: "round", layer: "Multi"},
        {number: "3", x: 8, y: 0, w: 1.0, h: 2.0, drill: 0.5, shape: "oval", layer: "Multi"},
        {kind: "via", x: 0, y: 3, diameter: 0.6, drill: 0.3, w: 0.6, h: 0.6, fromLayer: "Top", toLayer: "Bottom", net: "GND", tent: {top: true, bottom: true}}
      ]
    }
  });
  b.items.push(
    {id: "u1", kind: "part", def: "qfn", ref: "U1", value: "QFN", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {1: "GND", 3: "SIG"}},
    {id: "poly1", kind: "polygon", layer: "Top", net: "GND", closed: true, points: [[1, 1], [19, 1], [19, 19], [1, 19]]},
    {id: "hatch1", kind: "track", layer: "Top", net: "GND", width: 0.2, sourcePour: "poly1", points: [[2, 2], [18, 2]]}
  );
  const rows = [];
  const exp = eagleExport(p, {}, {add(k, s, ref, r) { rows.push({k, s, r}); }});
  const brdXml = exp.files[0].text;
  assert.ok(!brdXml.includes('x1="2" y1="-2" x2="18"'), "sourcePour hatched-fill track is not exported as free wire");
  assert.ok(rows.some(r => r.s === "approximated" && /unplated/i.test(r.r)), "NPTH pad with copper annular ring reports fidelity warning");
  const re = importFiles(exp.files).model, reB = pcbOf(re);
  assert.equal(reB.items.filter(i => i.kind === "via").length, 1, "footprint-owned via exports as board <via>");
  const rePads = re.library[0].footprint.pads;
  assert.ok(rePads.some(q => near(q.drill, 1.2, 1e-2)), "min(w,h)<=drill pad drill is NOT dropped");
  const vOval = rePads.find(q => q.number === "3");
  assert.ok(Math.max(vOval.w, vOval.h) > 1.8 && Math.min(vOval.w, vOval.h) < 1.2, "vertical oval pad retains elongated aspect ratio");
}

// ------------------------------------------------------------------ 15. EasyEDA Pro V2 & V3 'POLYGON' pads & writer ['POLYGON']/['SLOT']
{
  // V2 .epcb with POLYGON pad at (500, 500) mil (12.7, -12.7 mm), rotated 90 deg
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["PAD", "p1", 0, "N1", 1, "1", 0, 0, 0, null, ["POLYGON", [0, 0, "L", 100, 0, 100, 50, 0, 50, 0, 0]], [], 0, 0, 0, 1, 0, null, null, null, null, 0],
    ["PAD", "p2", 0, "N2", 1, "2", 500, 500, 0, null, ["POLYGON", [450, 450, "L", 550, 450, 550, 550, 450, 550, 450, 450]], [], 0, 0, 0, 1, 0, null, null, null, null, 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const {model} = importFiles([fileOf("poly-pads.epcb", epcb)]);
  const pads = pcbOf(model).items.filter(i => i.kind === "pad");
  assert.equal(pads.length, 2, "both V2 POLYGON pads imported (not dropped or bogusly turned into giant squares)");
  const p2 = pads.find(p => p.number === "2");
  assert.equal(p2.shape, "custom");
  assert.ok(near(p2.w, 2.54, 1e-2) && near(p2.h, 2.54, 1e-2), "offset POLYGON pad converted to pad-local 2.54x2.54 mm, not double-translated: " + p2.w + "x" + p2.h);
  assert.ok(Math.max(...p2.poly.map(q => Math.abs(q[0]))) <= 1.3, "poly vertices centered locally around (0,0)");
  // V3 .epcb2 log POLYGON pad
  const epcb2 = [
    '{"type":"DOCHEAD","ticket":0}||{"docType":"PCB","uuid":"u1","client":"c1"}|',
    '{"type":"PAD","id":"p3","ticket":1}||{"net":"N3","layerId":1,"padNumber":"3","x":500,"y":500,"rotation":0,"defaultPad":{"padType":"POLYGON","path":[450,450,"L",550,450,550,550,450,550,450,450]}}|'
  ].join("\n");
  const v3 = importFiles([fileOf("v3-poly.epcb2", epcb2)]).model;
  const p3 = pcbOf(v3).items.find(i => i.kind === "pad");
  assert.ok(p3 && p3.shape === "custom" && near(p3.w, 2.54, 1e-2), "V3 log POLYGON pad converts cleanly to pad-local");
  // Pro writer emits spec-compliant ['POLYGON', ...] and ['SLOT', ...]
  pcbOf(model).items.push({id: A.id(), kind: "pad", number: "S1", x: 5, y: -5, w: 3, h: 1.5, drill: 0.8, slotLength: 2.2, shape: "oval", layer: "Multi", angle: 0, net: ""});
  const proExp = WaffleEasyEDAExport.export(model, {edition: "pro"});
  const proFiles = WaffleZip.unzip(proExp.files[0].bytes);
  const epcbOut = dec.decode([...proFiles.entries()].find(([k]) => k.endsWith(".epcb"))[1]);
  const outRows = epcbOut.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  const outPoly = outRows.find(r => r[0] === "PAD" && r[5] === "2");
  const outSlot = outRows.find(r => r[0] === "PAD" && r[5] === "S1");
  assert.equal(outPoly[10][0], "POLYGON", "Pro writer emits spec-compliant ['POLYGON', ...]");
  assert.equal(outSlot[9][0], "SLOT", "Pro writer emits ['SLOT', ...] for slotted holes");
}

// ------------------------------------------------------------------ 16. EasyEDA Standard footprint HOLE has finite angle: 0 and survives scrub + Excellon
{
  const stdPcb = {
    head: {docType: "3"},
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~10~mil~1~45~visible~0.5~0~0~0~yes",
    shape: [
      "TRACK~1~10~~0 0 100 0 100 100 0 100 0 0~o1~0",
      "LIB~50~50~package`MOUNT`~0~0~gge1~0~~~0~#@$HOLE~50~50~5~gge2~0"
    ]
  };
  const {model} = importFiles([fileOf("hole.json", JSON.stringify(stdPcb))]);
  Waffle.validate(model);
  const fp = model.library[0]?.footprint;
  assert.ok(fp && fp.pads.length === 1, "footprint HOLE survives scrub");
  assert.equal(fp.pads[0].angle, 0, "footprint HOLE has finite angle 0 (not NaN)");
  assert.equal(fp.pads[0].plated, false);
  assert.ok(near(fp.pads[0].drill, 2.54, 1e-3));
  const npth = gerberText(fabFiles(model, pcbOf(model)), "-NonPlated.TXT");
  assert.match(npth, /T\d+C2\.54/, "Excellon NPTH drill emits the 2.54 mm mounting hole");
}

// ------------------------------------------------------------------ 17. EasyEDA Pro bottom component flips paste, mask, copper, assembly & text angles
{
  const efoo = [
    ["DOCTYPE", "FOOTPRINT", "1.8"],
    ["PAD", "p1", 0, "", 1, "1", 0, 0, 0, null, ["RECT", 40, 40, 0], [], 0, 0, 0, 1, 0, 0, 0, -3937, -3937, 0],
    ["FILL", "f1", 0, "", 7, 0, 0, [[-15, 15, "L", 15, 15, 15, -15, -15, -15, -15, 15]], 0],
    ["FILL", "f2", 0, "", 5, 0, 0, [[-22, 22, "L", 22, 22, 22, -22, -22, -22, -22, 22]], 0],
    ["FILL", "f3", 0, "", 1, 0, 0, [[-10, 10, "L", 10, 10, 10, -10, -10, -10, -10, 10]], 0],
    ["STRING", "s1", 0, 3, 0, 30, "U", "default", 30, 5, 0, 0, 3, 45, 0, 0, 0, 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["POLY", "o1", 0, "", 11, 5, [0, 0, "L", 400, 0, 400, 400, 0, 400, 0, 0], 0],
    ["COMPONENT", "c1", 0, 2, 200, 200, 0, {}],
    ["ATTR", "a1", 0, "c1", 3, 200, 200, "Designator", "U1", 0, 1],
    ["ATTR", "a2", 0, "c1", 3, 200, 200, "Footprint", "fp1", 0, 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const proj = JSON.stringify({
    pcbs: {b1: "Board"}, boards: {b1: {pcb: "b1"}}, footprints: {fp1: {title: "FP1", type: 4}}, devices: {}
  });
  const epro = WaffleZip.create([
    {name: "project.json", data: enc.encode(proj)},
    {name: "PCB/b1.epcb", data: enc.encode(epcb)},
    {name: "FOOTPRINT/fp1.efoo", data: enc.encode(efoo)}
  ], {date: new Date(0)});
  const {model} = importFiles([fileOf("bot-flip.epro", epro)]);
  const fp = model.library[0].footprint;
  assert.equal(fp.pads[0].layer, "Bottom", "pad flips Top -> Bottom");
  assert.deepEqual(fp.shapes.map(s => s.layer).sort(), ["Bottom", "Bottom mask", "Bottom paste", "Bottom silk"], "all footprint layers flip to bottom counterparts");
  assert.equal(fp.shapes.find(s => s.kind === "text").angle, 225, "the letters of a footprint turned over top to bottom are mirrored ones, half a turn on");
  const files = fabFiles(model, pcbOf(model));
  const gbp = WaffleGerberParser.parseGerber(gerberText(files, ".GBP"));
  const gtp = WaffleGerberParser.parseGerber(gerberText(files, ".GTP"));
  assert.ok((gbp.regionCount + gbp.flashCount) > 0 && (gtp.regionCount + gtp.flashCount) === 0, "bottom paste aperture lands on GBP, NOT GTP");
}

// ------------------------------------------------------------------ 18. EasyEDA Pro proPath 'R' parses rotation & cornerRadius cleanly
{
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["FILL", "f1", 0, "", 1, 0, 0, [["R", 0, 100, 200, 100, 45, 20]], 0],
    ["POLY", "p1", 0, "", 3, 5, ["R", 0, 0, 100, 100, 30, 10, "L", 200, 200], 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const {model} = importFiles([fileOf("pro-rect.epcb", epcb)]);
  const items = pcbOf(model).items;
  const f1 = items.find(i => i.layer === "Top");
  assert.ok(f1.points.length > 8, "rounded rectangle cornerRadius=20 generates curved corners");
  // Rotated 45 deg: bounding box exceeds axis-aligned 200x100 mil (5.08x2.54 mm)
  const w = Math.max(...f1.points.map(p => p[0])) - Math.min(...f1.points.map(p => p[0]));
  const h = Math.max(...f1.points.map(p => p[1])) - Math.min(...f1.points.map(p => p[1]));
  assert.ok(near(w, h, 0.2) && h > 4.5, "45-deg rotated rounded rectangle has symmetric rotated bounds: " + w + "x" + h);
  const p1 = items.filter(i => i.layer === "Silk");
  assert.ok(!p1.some(g => g.points.some(q => near(q[0], 0.762, 1e-3) && near(q[1], -0.254, 1e-3))), "rot/rad not misparsed as bogus coordinate pair [30,10] mil");
}

// ------------------------------------------------------------------ 19. EasyEDA Pro Layer-12 cutout FILL & REGION keepout (import & export)
{
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["POLY", "o1", 0, "", 11, 5, [0, 0, "L", 800, 0, 800, 800, 0, 800, 0, 0], 0],
    ["FILL", "cut1", 0, "", 12, 0, 0, [[100, 100, "L", 200, 100, 200, 200, 100, 200, 100, 100]], 0],
    ["REGION", "ko1", 0, [1], 5, [2, 7], [[400, 400, "L", 600, 400, 600, 600, 400, 600, 400, 400]], 0, null],
    ["PAD", "p1", 0, "GND", 1, "1", 50, 50, 0, null, ["RECT", 40, 40, 0], [], 0, 0, 0, 1, 0, null, null, null, null, 0],
    ["POUR", "pr1", 0, "GND", 1, 8, "GND", 0, [[20, 20, "L", 780, 20, 780, 780, 20, 780, 20, 20]], ["SOLID", 0], 0, 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const {model} = importFiles([fileOf("pro-cutout-region.epcb", epcb)]);
  const doc = pcbOf(model);
  assert.equal(doc.boardShape.cutouts.length, 1, "Layer-12 netless FILL becomes boardShape cutout");
  assert.ok(doc.items.some(i => i.keepout && i.layer === "Top"), "REGION imports as Top keepout");
  const area = pourArea(pourDoc(model, doc), "Top");
  // ~19.3x19.3=372 minus ~2.54x2.54 cutout minus ~5.08x5.08 keepout -> < 340 mm^2
  assert.ok(area > 250 && area < 345, "Layer-12 cutout and REGION keepout clear pour: area=" + area);
  const outlineGerber = gerberText(fabFiles(model, doc), ".GM1") || gerberText(fabFiles(model, doc), ".GKO");
  assert.ok(outlineGerber.length > 50, "Outline Gerber generated cleanly with Layer-12 cutout");
  // Pro writer emits REGION for keepout
  const proExp = WaffleEasyEDAExport.export(model, {edition: "pro"});
  const proText = dec.decode([...WaffleZip.unzip(proExp.files[0].bytes).entries()].find(([k]) => k.endsWith(".epcb"))[1]);
  assert.match(proText, /\["REGION",/, "Pro writer emits REGION for keepouts");
}

// ------------------------------------------------------------------ 20. EasyEDA Standard & Pro skip sourcePour hatched-fill tracks
{
  const p = A.project("HatchFilter"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [10, 0], [10, 10], [0, 10]];
  b.items = [
    {id: "p1", kind: "polygon", layer: "Top", net: "GND", closed: true, points: [[1, 1], [9, 1], [9, 9], [1, 9]]},
    {id: "t1", kind: "track", layer: "Top", net: "GND", width: 0.2, sourcePour: "p1", points: [[2, 2], [8, 2]]},
    {id: "t2", kind: "track", layer: "Top", net: "GND", width: 0.2, sourcePour: "p1", points: [[2, 4], [8, 4]]}
  ];
  for (const edition of ["standard", "pro"]) {
    const exp = WaffleEasyEDAExport.export(p, {edition});
    const re = importFiles(exp.files).model;
    assert.equal(pcbOf(re).items.filter(i => i.kind === "track").length, 0, edition + " omits sourcePour hatched tracks");
    assert.equal(pcbOf(re).items.filter(i => i.kind === "polygon").length, 1, edition + " preserves owning polygon pour");
  }
}

// ------------------------------------------------------------------ 21. EasyEDA Pro schematic preserves pin-attached netlabel (no wire)
{
  const p = A.project("PinNetLabel"), s = A.sheet("schematic", "Main");
  p.documents = [s];
  p.library.push({
    id: "res", name: "RES", prefix: "R", value: "10k",
    symbol: {shapes: [], pins: [{number: "1", name: "1", x: -2.54, y: 0, orientation: "left"}, {number: "2", name: "2", x: 2.54, y: 0, orientation: "right"}]}
  });
  s.items = [
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 0, y: 0, angle: 0},
    {id: "r2", kind: "part", def: "res", ref: "R2", value: "10k", x: 20.32, y: 0, angle: 0},
    {id: "nl1", kind: "netlabel", x: 2.54, y: 0, text: "SIG_DIRECT"},
    {id: "nl2", kind: "netlabel", x: 17.78, y: 0, text: "SIG_DIRECT"}
  ];
  const proExp = WaffleEasyEDAExport.export(p, {edition: "pro"});
  const re = importFiles(proExp.files).model;
  const nets = Waffle.connectivity(schOf(re), defsOf(re)).nets;
  const sig = nets.find(n => n.name === "SIG_DIRECT");
  assert.ok(sig && sig.pins === 2, "pin-attached netlabels without wires survive EasyEDA Pro schematic round-trip");
}

// ------------------------------------------------------------------ 22. EasyEDA Pro footprint Layer-11 Outline closes board contour
{
  const efoo = [
    ["DOCTYPE", "FOOTPRINT", "1.8"],
    ["POLY", "fp-o", 0, "", 11, 5, [0, 0, "L", 0, 400], 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["LINE", "o1", 0, "", 11, 0, 0, 400, 0, 5],
    ["LINE", "o2", 0, "", 11, 400, 0, 400, 400, 5],
    ["LINE", "o3", 0, "", 11, 400, 400, 0, 400, 5],
    ["COMPONENT", "c1", 0, 1, 0, 0, 0, {}],
    ["ATTR", "a1", 0, "c1", 3, 0, 0, "Designator", "J1", 0, 1],
    ["ATTR", "a2", 0, "c1", 3, 0, 0, "Footprint", "edgefp", 0, 0]
  ].map(r => JSON.stringify(r)).join("\n");
  const proj = JSON.stringify({
    pcbs: {b1: "Board"}, boards: {b1: {pcb: "b1"}}, footprints: {edgefp: {title: "EDGE", type: 4}}, devices: {}
  });
  const epro = WaffleZip.create([
    {name: "project.json", data: enc.encode(proj)},
    {name: "PCB/b1.epcb", data: enc.encode(epcb)},
    {name: "FOOTPRINT/edgefp.efoo", data: enc.encode(efoo)}
  ], {date: new Date(0)});
  const {model} = importFiles([fileOf("fp-outline.epro", epro)]);
  const doc = pcbOf(model);
  assert.ok(doc.boardShape?.contour?.length >= 4, "footprint Layer-11 edge closes board outline");
  const outlineGerber = gerberText(fabFiles(model, doc), ".GM1") || gerberText(fabFiles(model, doc), ".GKO");
  assert.ok(outlineGerber.length > 50, "Outline Gerber exported cleanly");
}

// ------------------------------------------------------------------ 23. EasyEDA Standard svgPath: uppercase 'E', compact arc flags '01', smooth 'S'/'T'
{
  const a = WaffleEasyEDAImport.svgPath("M 1E-1 2E+0 L 3E0 4E-1");
  assert.equal(a.length, 1);
  assert.ok(near(a[0][0][0], 0.1) && near(a[0][0][1], 2) && near(a[0][1][0], 3) && near(a[0][1][1], 0.4), "uppercase E scientific notation");
  const b = WaffleEasyEDAImport.svgPath("M 0 0 A 10 10 0 01 10 10");
  assert.equal(b.length, 1);
  assert.ok(b[0].length > 2 && near(b[0].at(-1)[0], 10) && near(b[0].at(-1)[1], 10), "compact W3C arc flags '01'");
  const c = WaffleEasyEDAImport.svgPath("M 0 0 C 0 10 10 10 10 0 S 20 -10 20 0");
  assert.equal(c.length, 1);
  assert.ok(c[0].length > 10 && near(c[0].at(-1)[0], 20) && near(c[0].at(-1)[1], 0), "smooth cubic 'S' bezier");
  const d = WaffleEasyEDAImport.svgPath("M 0 0 Q 5 10 10 0 T 20 0");
  assert.equal(d.length, 1);
  assert.ok(d[0].length > 8 && near(d[0].at(-1)[0], 20) && near(d[0].at(-1)[1], 0), "smooth quadratic 'T' bezier");
}

// ------------------------------------------------------------------ 24. Pro ATTR refAt/showRef, Standard bottom labels & rotated poly fixed-point, LAYER_PHYS/FPC_FILL fidelity, V3 array guard, Pro copper POLY net
{
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["LAYER", 1, "TOP", "TopLayer", 3],
    ["LAYER", 2, "BOTTOM", "BottomLayer", 3],
    ["LAYER", 47, "TOP_STIFFENER", "TopStiffener", 3],
    ["LAYER_PHYS", 1, "Copper", 1.378, null, null, 1],
    ["LAYER_PHYS", 361, "FR4", 60, 4.5, 0.02, 1],
    ["LAYER_PHYS", 2, "Copper", 1.378, null, null, 1],
    ["FPC_FILL", "st1", 0, 47, "PI", 0.2, [[0, 0, "L", 100, 0, 100, 100, 0, 100, 0, 0]], 0],
    ["POLY", "cp1", 0, "SIG1", 1, 10, [0, 0, "L", 100, 0, 100, 100], 0],
    ["COMPONENT", "c1", 0, 1, 200, 200, 0, {}],
    ["ATTR", "a1", 0, "c1", 3, 250, 280, "Designator", "R1", 0, 0],
    ["ATTR", "a2", 0, "c1", 3, 250, 150, "Value", "4.7k", 0, 1]
  ].map(r => JSON.stringify(r)).join("\n");
  const imp = importFiles([fileOf("meta-poly.epcb", epcb)]);
  assert.ok(!imp.report.kinds.some(k => ["LAYER_PHYS", "FPC_FILL"].includes(k.kind) && k.dropped > 0), "LAYER_PHYS and FPC_FILL are not falsely marked dropped");
  assert.ok(imp.report.kinds.some(k => k.kind === "LAYER_PHYS" && (k.kept + k.approximated) > 0), "LAYER_PHYS reported as kept/approximated");
  assert.ok(imp.report.kinds.some(k => k.kind === "FPC_FILL" && (k.kept + k.approximated) > 0), "FPC_FILL reported as kept/approximated");
  const doc = pcbOf(imp.model);
  const tr = doc.items.find(i => i.kind === "track" && i.net === "SIG1");
  assert.ok(tr, "open Pro copper POLY preserves track & net");
  const r1 = doc.items.find(i => i.ref === "R1");
  assert.equal(r1.showRef, false, "Pro Designator ATTR visibility flag preserved");
  assert.ok(Array.isArray(r1.refAt) && near(r1.refAt[0], 1.27, 1e-2), "Pro Designator ATTR refAt preserved");
  // V3 log rejects JSON array record body
  const badLog = [
    '{"type":"DOCHEAD","ticket":0}||{"docType":"PCB","uuid":"u1","client":"c1"}|',
    '{"type":"COMPONENT","id":"c1","ticket":1}||[]|'
  ].join("\n");
  const bad = WaffleEasyEDALog.documents([{name: "bad.epcb2", text: badLog}]);
  assert.equal(bad.unreadable, 1, "V3 log rejects array record body as unreadable");
  const badMod = importFiles([fileOf("bad.epcb2", badLog)]).model;
  assert.equal(pcbOf(badMod).items.filter(i => i.kind === "part").length, 0, "no phantom component created");
  // Standard bottom-part refAt + rotated polygon pad fixed-point
  const p = A.project("StdBotFP"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "fp", name: "FP", prefix: "U", value: "U",
    footprint: {
      name: "FP", shapes: [],
      pads: [{number: "1", x: 0, y: 0, w: 2, h: 1, drill: 0, angle: 37, shape: "custom", layer: "Bottom", poly: [[-1, -0.5], [1, -0.5], [0.8, 0.5], [-1, 0.5]]}]
    }
  });
  const u1 = {id: "u1", kind: "part", def: "fp", ref: "U1", value: "10k", x: 10, y: 10, angle: 30, layer: "Bottom", refAt: [-0.5, 2.5], showRef: false, pinNets: {}};
  b.items.push(u1);
  const s1 = WaffleEasyEDAExport.export(p, {edition: "standard"});
  const r1m = importFiles(s1.files).model;
  const ru1 = pcbOf(r1m).items.find(i => i.ref === "U1");
  assert.equal(ru1.showRef, false);
  const wOrig = Waffle.world(u1.refAt, u1), wRe = Waffle.world(ru1.refAt, ru1);
  assert.ok(near(wRe[0], wOrig[0], 1e-2) && near(wRe[1], wOrig[1], 1e-2), "Standard bottom-part refAt world position preserved: " + JSON.stringify(wRe) + " vs " + JSON.stringify(wOrig));
  const s2 = WaffleEasyEDAExport.export(r1m, {edition: "standard"});
  const r2m = importFiles(s2.files).model;
  const ru2 = pcbOf(r2m).items.find(i => i.ref === "U1");
  assert.ok(near(ru2.refAt[0], ru1.refAt[0], 1e-3) && near(ru2.refAt[1], ru1.refAt[1], 1e-3), "Standard bottom-part refAt stable on second round-trip");
  const s3 = WaffleEasyEDAExport.export(r2m, {edition: "standard"});
  assert.equal(s3.files[0].text, s2.files[0].text, "rotated Standard POLYGON pad reaches fixed point exp2 === exp3");
}

// ------------------------------------------------------------------ 25. EasyEDA Pro & Standard holeOnly: true emits zero copper ring
{
  const p = A.project("HoleOnly"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "mech", name: "MECH", prefix: "H", value: "MECH",
    footprint: {
      name: "MECH", shapes: [],
      pads: [
        {number: "1", x: 0, y: 0, w: 4.0, h: 4.0, drill: 2.0, plated: false, holeOnly: true, shape: "round", layer: "Multi"},
        {number: "2", x: 6, y: 0, w: 3.4, h: 1.4, drill: 1.0, slotLength: 3.0, plated: false, holeOnly: true, shape: "oval", layer: "Multi"}
      ]
    }
  });
  b.items.push({id: "h1", kind: "part", def: "mech", ref: "H1", value: "MECH", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {}});
  for (const edition of ["standard", "pro"]) {
    const exp = WaffleEasyEDAExport.export(p, {edition});
    const re = importFiles(exp.files).model;
    const pads = re.library[0].footprint.pads;
    for (const pad of pads) {
      assert.equal(pad.plated, false, edition + " holeOnly pad stays unplated");
      const maxLand = pad.slotLength > pad.drill ? pad.slotLength : pad.drill;
      assert.ok(pad.w <= maxLand + 0.02 && pad.h <= pad.drill + 0.02, edition + " holeOnly pad has zero fabricated copper annular ring: " + pad.w + "x" + pad.h + " vs drill=" + pad.drill);
    }
  }
}

// ------------------------------------------------------------------ 26. EasyEDA Standard bijective net sanitizer prevents net shorting
{
  const p = A.project("NetCollision"), s = A.sheet("schematic", "Sch"), b = A.sheet("pcb", "Board");
  p.documents = [s, b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "r", name: "R", prefix: "R", value: "1k",
    symbol: {shapes: [], pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}]},
    footprint: {name: "R", shapes: [], pads: [{number: "1", x: -1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top"}, {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top"}]}
  });
  s.items = [
    {id: "sr1", kind: "part", def: "r", ref: "R1", value: "1k", x: 0, y: 0, angle: 0},
    {id: "sr2", kind: "part", def: "r", ref: "R2", value: "1k", x: 20.32, y: 0, angle: 0},
    {id: "sw1", kind: "wire", points: [[-2.54, 0], [-5.08, 0]], net: "~{RESET}"},
    {id: "sw2", kind: "wire", points: [[17.78, 0], [15.24, 0]], net: " {RESET}"}
  ];
  b.items = [
    {id: "br1", kind: "part", def: "r", ref: "R1", value: "1k", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {1: "~{RESET}", 2: "SIG~1"}},
    {id: "br2", kind: "part", def: "r", ref: "R2", value: "1k", x: 15, y: 5, angle: 0, layer: "Top", pinNets: {1: " {RESET}", 2: "SIG 1"}}
  ];
  const exp = WaffleEasyEDAExport.export(p, {edition: "standard"});
  const re = importFiles(exp.files).model;
  const reB = pcbOf(re);
  const n1 = reB.items.find(i => i.ref === "R1").pinNets, n2 = reB.items.find(i => i.ref === "R2").pinNets;
  assert.notEqual(n1["1"], n2["1"], "'~{RESET}' and ' {RESET}' stay electrically distinct");
  assert.notEqual(n1["2"], n2["2"], "'SIG~1' and 'SIG 1' stay electrically distinct");
}

// ------------------------------------------------------------------ 27. EasyEDA Pro & Standard: footprint-owned vias & 4-layer stackup preservation
{
  const p = A.project("ViaAndStack"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  b.stackup = WaffleStackup.build(["Signal", "Signal", "Signal", "Signal"]);
  p.library.push({
    id: "qfn", name: "QFN", prefix: "U", value: "QFN",
    footprint: {
      name: "QFN", shapes: [],
      pads: [
        {number: "1", x: 0, y: 0, w: 2, h: 2, drill: 0, shape: "rect", layer: "Top"},
        {kind: "via", x: -0.5, y: -0.5, diameter: 0.6, drill: 0.3, w: 0.6, h: 0.6, fromLayer: "Top", toLayer: "Bottom", net: "GND", tent: {top: true, bottom: true}},
        {kind: "via", x: 0.5, y: 0.5, diameter: 0.6, drill: 0.3, w: 0.6, h: 0.6, fromLayer: "Top", toLayer: "Bottom", net: "GND", tent: {top: true, bottom: true}}
      ]
    }
  });
  b.items = [
    {id: "u1", kind: "part", def: "qfn", ref: "U1", value: "QFN", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {1: "GND"}},
    {id: "tr1", kind: "track", layer: "Inner 1", net: "SIG", width: 0.2, points: [[2, 2], [8, 2]]}
  ];
  for (const edition of ["standard", "pro"]) {
    const exp = WaffleEasyEDAExport.export(p, {edition});
    const re = importFiles(exp.files).model, reB = pcbOf(re);
    assert.equal(reB.items.filter(i => i.kind === "via").length, 2, edition + " exports footprint-owned thermal vias as board vias");
    assert.equal(re.library[0].footprint.pads.length, 1, edition + " does not turn thermal vias into component pads");
    assert.equal(WaffleStackup.copperLayers(reB).length, 4, edition + " preserves 4-layer stackup even when Inner 2 has no tracks");
  }
}

// ------------------------------------------------------------------ 28. EasyEDA Standard & Pro set pcbDrawing.sourceFill = 'pour' for DRC connectivity
{
  const stdPcb = {
    head: {docType: "3"},
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~10~mil~1~45~visible~0.5~0~0~0~yes",
    shape: [
      "TRACK~1~10~~0 0 100 0 100 100 0 100 0 0~o1~0",
      "PAD~RECT~20~20~10~10~1~GND~1~0~~0~gge1~0~~Y~0~0~0~0~0",
      "PAD~RECT~80~80~10~10~1~GND~2~0~~0~gge2~0~~Y~0~0~0~0~0",
      "COPPERAREA~1~1~GND~M 5 5 L 95 5 L 95 95 L 5 95 Z~1~solid~none~direct~yes~gge3"
    ]
  };
  const sMod = importFiles([fileOf("pour-drc.json", JSON.stringify(stdPcb))]).model;
  assert.equal(pcbOf(sMod).pcbDrawing?.sourceFill, "pour", "Standard import sets sourceFill='pour'");
  const proExp = WaffleEasyEDAExport.export(sMod, {edition: "pro"});
  const pMod = importFiles(proExp.files).model;
  assert.equal(pcbOf(pMod).pcbDrawing?.sourceFill, "pour", "Pro import sets sourceFill='pour'");
  // Adopt & verify DRC sees 0 UnRoutedNet on both
  for (const [label, mod] of [["Standard", sMod], ["Pro", pMod]]) {
    const d = pcbOf(mod), defs = defsOf(mod);
    WafflePolygonPour.adopt(d, defs, {project: mod});
    const drc = WaffleRules.drc(d, defs, WaffleRules.stored(d, mod), {project: mod});
    const unrouted = (drc.violations || drc || []).filter(v => v.rule === "unrouted" || v.kind === "UnRoutedNet" || /unrouted/i.test(v.type || v.code || ""));
    assert.equal(unrouted.length, 0, label + " imported pour connects both GND pads with 0 UnRoutedNet");
  }
}

// ------------------------------------------------------------------ 29. EasyEDA Pro & Standard preserve native circular copper ARCs & Pro preserves rules
{
  const p = A.project("ArcsAndRules"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  b.rules = WaffleRules.migrate(WaffleImportFormats.rulesFrom({clearance: 0.1, trackWidth: 0.12, viaDrill: 0.2}, {}));
  const arc = WaffleGeometry.arcFromChord([5, 5], [10, 10], 90);
  const fa = A.fileArc(arc);
  b.items.push({id: "a1", kind: "track", layer: "Top", net: "SIG", width: 0.2, arc: fa, points: A.arcProjection(fa)});
  for (const edition of ["standard", "pro"]) {
    const exp = WaffleEasyEDAExport.export(p, {edition});
    if (edition === "standard") {
      assert.match(exp.files[0].text, /"ARC~/, "Standard emits native ARC record for circular copper arc");
    } else {
      const epcbOut = dec.decode([...WaffleZip.unzip(exp.files[0].bytes).entries()].find(([k]) => k.endsWith(".epcb"))[1]);
      assert.match(epcbOut, /\["ARC",/, "Pro emits native ARC record for circular copper arc");
      assert.match(epcbOut, /\["RULE","1"/, "Pro emits RULE clearance record");
    }
    const re = importFiles(exp.files).model, reB = pcbOf(re);
    const reArcTrack = reB.items.find(i => i.kind === "track" && Waffle.pathArc(i));
    assert.ok(reArcTrack, edition + " round-trips circular copper track as native arc");
    assert.ok(near(Math.abs(Waffle.arcSweep(Waffle.pathArc(reArcTrack))), 90, 0.5), edition + " arc sweep ~90 deg");
    if (edition === "pro") {
      const cl = WaffleRules.stored(reB, re)?.list?.find(r => r.type === "clearance");
      assert.ok(cl && near(cl.gap, 0.1, 1e-3), "Pro round-trips 0.1 mm clearance rule");
    }
  }
}

// ------------------------------------------------------------------ 30. Multi-instance hierarchical sheets expand in Eagle, EasyEDA Pro & EasyEDA Standard
{
  const p = A.project("MultiInstance");
  const root = A.sheet("schematic", "Root"), child = A.sheet("schematic", "Channel");
  p.documents = [root, child];
  p.library.push({
    id: "res", name: "RES", prefix: "R", value: "10k",
    symbol: {shapes: [], pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}]}
  });
  const ch1 = {id: "ss1", kind: "sheetsymbol", x: 0, y: 0, w: 10, h: 10, name: "CH1", file: child.id, sheet: child.id, pins: [{id: "sp1", name: "IN", x: 0, y: 5, side: "left"}]};
  const ch2 = {id: "ss2", kind: "sheetsymbol", x: 20, y: 0, w: 10, h: 10, name: "CH2", file: child.id, sheet: child.id, pins: [{id: "sp2", name: "IN", x: 20, y: 5, side: "left"}]};
  root.items = [ch1, ch2];
  const {instances} = WaffleHierarchy.instances(p);
  const childInsts = instances.filter(i => i.doc.id === child.id);
  assert.equal(childInsts.length, 2, "hierarchy produces 2 child instances");
  child.items = [
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 5.08, y: 0, angle: 0, instanceRefs: {[childInsts[0].id]: "R101", [childInsts[1].id]: "R201"}},
    {id: "pt1", kind: "port", x: 0, y: 0, text: "IN"},
    {id: "w1", kind: "wire", points: [[0, 0], [2.54, 0]]}
  ];
  for (const [label, exporter] of [
    ["Eagle", () => eagleExport(p, {})],
    ["EasyEDA Standard", () => WaffleEasyEDAExport.export(p, {edition: "standard"})],
    ["EasyEDA Pro", () => WaffleEasyEDAExport.export(p, {edition: "pro"})]
  ]) {
    const exp = exporter();
    const re = importFiles(exp.files).model;
    const refs = re.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part").map(i => i.ref)).sort();
    assert.deepEqual(refs, ["R101", "R201"], label + " expands multi-instance hierarchical sheet refs");
  }
}

// ------------------------------------------------------------------ 31. Inactive inner layers in EasyEDA Standard & Pro do not fabricate phantom copper layers
{
  const disabledStdLayers = [
    "1~TopLayer~#FF0000~true~true~true~",
    "2~BottomLayer~#0000FF~true~false~true~",
    "10~BoardOutLine~#FF00FF~true~false~true~",
    ...Array.from({length: 32}, (_, i) => (21 + i) + "~Inner" + (i + 1) + "~#800080~false~false~false~")
  ];
  const std2L = {
    head: {docType: "3"},
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~10~mil~1~45~visible~0.5~0~0~0~yes",
    shape: [
      "TRACK~1~10~~0 0 100 0 100 100 0 100 0 0~o1~0",
      "TRACK~1~1~SIG~10 10 90 10~t1~0"
    ],
    layers: disabledStdLayers
  };
  const s2 = importFiles([fileOf("std-2l-disabled.json", JSON.stringify(std2L))]).model, s2Doc = pcbOf(s2);
  assert.deepEqual(WaffleStackup.copperLayers(s2Doc), ["Top", "Bottom"], "Standard 2-layer board with disabled 21..52 stays 2 copper layers");
  const s2Gerbers = [...fabFiles(s2, s2Doc).keys()].filter(k => /\.G\d+$/i.test(k));
  assert.deepEqual(s2Gerbers, [], "Standard 2-layer board emits 0 phantom .G* inner Gerbers");

  // Active Inner1+Inner2 with disabled Inner3..32 becomes a 4-layer board
  const std4L = {
    ...std2L,
    layers: disabledStdLayers.map(l => /^2[12]~/.test(l) ? l.replace(/false~false~false~$/, "true~false~true~") : l)
  };
  const s4Doc = pcbOf(importFiles([fileOf("std-4l-mixed.json", JSON.stringify(std4L))]).model);
  assert.equal(WaffleStackup.copperLayers(s4Doc).length, 4, "Standard 4-layer board with 2 active + 30 disabled inner slots imports as 4 copper layers");

  // EasyEDA Pro 2-layer board listing disabled LAYER 15..46 with flags=0
  const proDisabled = [
    ["DOCTYPE", "PCB", "1.8"],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["LAYER", 2, "BOTTOM", "BottomLayer", 3, "#0000ff", 1, "#777777", 0.5],
    ["LAYER", 11, "OUTLINE", "BoardOutLine", 3, "#ff00ff", 1, "#777777", 0.5],
    ...Array.from({length: 32}, (_, i) => ["LAYER", 15 + i, "INNER_" + (i + 1), "Inner" + (i + 1), 0, "#800080", 1, "#777777", 0.5]),
    ["POLY", "o1", 0, "", 11, 5, [0, 0, "L", 400, 0, 400, 400, 0, 400, 0, 0], 0],
    ["LINE", "t1", 0, "SIG", 1, 50, 50, 350, 50, 10]
  ].map(r => JSON.stringify(r)).join("\n");
  const p2 = importFiles([fileOf("pro-2l-disabled.epcb", proDisabled)]).model, p2Doc = pcbOf(p2);
  assert.deepEqual(WaffleStackup.copperLayers(p2Doc), ["Top", "Bottom"], "Pro 2-layer board with flags=0 LAYER 15..46 stays 2 copper layers");
  const p2Gerbers = [...fabFiles(p2, p2Doc).keys()].filter(k => /\.G\d+$/i.test(k));
  assert.deepEqual(p2Gerbers, [], "Pro 2-layer board emits 0 phantom .G* inner Gerbers");

  // Pro board with 2 active inner layers (flags=3) and 30 disabled (flags=0) imports as 4 copper layers
  const pro4L = proDisabled.replace('"INNER_1","Inner1",0', '"INNER_1","Inner1",3').replace('"INNER_2","Inner2",0', '"INNER_2","Inner2",3');
  const p4Doc = pcbOf(importFiles([fileOf("pro-4l-mixed.epcb", pro4L)]).model);
  assert.equal(WaffleStackup.copperLayers(p4Doc).length, 4, "Pro 4-layer board with 2 active + 30 disabled inner layers imports as 4 copper layers");
}

// ------------------------------------------------------------------ 32. Eagle mixed hidden + visible smashed attributes preserve both visibility states
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/>
    </package></packages></library></libraries>
    <elements><element name="R1" library="L" package="P" x="10" y="10" value="4.7k" smashed="yes">
      <attribute name="VALUE" x="10" y="12" size="1.0" layer="27" display="off"/>
      <attribute name="VALUE" x="10" y="8" size="1.0" layer="21" display="value"/>
      <attribute name="NAME" x="10" y="14" size="1.0" layer="25" display="value"/>
      <attribute name="NAME" x="10" y="6" size="1.0" layer="51" display="off"/>
    </element></elements>
    <signals/>`);
  const {model} = importFiles([fileOf("mixed-smashed.brd", xml)]);
  const r1 = pcbOf(model).items.find(i => i.ref === "R1");
  assert.notEqual(r1.showValue, false, "mixed hidden+visible VALUE does not set showValue=false");
  assert.notEqual(r1.showRef, false, "mixed visible+hidden NAME does not set showRef=false");
  assert.equal((r1.boardLabels || []).filter(l => l.field === "value").length, 1, "visible VALUE kept in boardLabels");
  assert.equal((r1.hiddenBoardLabels || []).filter(l => l.field === "value").length, 1, "hidden VALUE kept in hiddenBoardLabels");
  assert.equal((r1.boardLabels || []).filter(l => l.field === "ref").length, 1, "visible NAME kept in boardLabels");
  assert.equal((r1.hiddenBoardLabels || []).filter(l => l.field === "ref").length, 1, "hidden NAME kept in hiddenBoardLabels");
  // Round-trip via Eagle export preserves both display="value" and display="off" independently
  const exp = eagleExport(model, {});
  const brdXml = exp.files.find(f => f.name.endsWith(".brd")).text;
  assert.match(brdXml, /<attribute name="VALUE"[^>]*layer="21"[^>]*display="value"/, "visible layer-21 VALUE re-exports with display='value'");
  assert.match(brdXml, /<attribute name="VALUE"[^>]*layer="27"[^>]*display="off"/, "hidden layer-27 VALUE re-exports with display='off'");
  const re = importFiles(exp.files).model;
  const reR1 = pcbOf(re).items.find(i => i.ref === "R1");
  assert.notEqual(reR1.showValue, false, "round-tripped mixed VALUE stays visible");
  assert.equal((reR1.boardLabels || []).filter(l => l.field === "value").length, 1, "visible VALUE survives round-trip");
  assert.equal((reR1.hiddenBoardLabels || []).filter(l => l.field === "value").length, 1, "hidden VALUE survives round-trip");
}

// ------------------------------------------------------------------ 33. What the file does not give is Waffle's, and is not reported on export
{
  const {model} = importFiles([fileOf("census-pcb.json", fs.readFileSync(path.join(root, "tests/fixtures/census/easyeda/census-pcb.json")))]), report = [];
  assert.deepEqual(model.rules.list.filter(r => r.origin?.kind !== "default").map(r => r.type), [], "the rules of an imported board are the stock ones with the file's sizes");
  WaffleEasyEDAExport.export(model, {edition: "standard"}, {add(kind, status) { if (/^Board rule/.test(kind) && status !== "kept") report.push(kind + " " + status); }});
  assert.deepEqual(report, [], "no stock rule is named as lost");
  WaffleEasyEDAExport.export(model, {edition: "pro"}, {add(kind, status, ref, reason) { if (/minimum via diameter/.test(reason)) report.push(status); }});
  assert.deepEqual(report, ["dropped"], "a Pro file does not take the least via diameter");
}

// ------------------------------------------------------------------ 34. A value shown with its key is drawn from the part's value
{
  const {model} = importFiles([fileOf("census.epro", fs.readFileSync(path.join(root, "tests/fixtures/census/easyeda/census.epro")))]);
  const part = schOf(model).items.find(i => i.ref === "R1"), def = defsOf(model).get(part.def), shown = () => WaffleSchFields.list(part, def, {ref: part.refAt, value: part.valueAt}).filter(f => f.visible !== false).map(f => f.text);
  assert.ok(shown().some(t => /^Value.*10k$/.test(t)), "the value has its key: " + shown());
  part.value = "22k";
  assert.ok(shown().some(t => /^Value.*22k$/.test(t)) && !shown().some(t => /10k/.test(t)), "and follows an edit: " + shown());
}

// ------------------------------------------------------------------ 35. The sheets of a folder are ordered by their ids, whatever their names
{
  const folder = ["Demo.eprj3", "sch/Main/Input.esch2", "sch/Main/Amplifier.esch2"].map(n => fileOf(path.basename(n), fs.readFileSync(path.join(root, "tests/fixtures/import/eprj3", n)))), [index, ...sheets] = folder;
  const told = files => importFiles(files).report.notes.filter(n => /order of the selected files/.test(n)).length;
  const renamed = sheets.map((f, i) => ({...f, name: "Sheet " + i + ".esch2"})); // no title of the index names these files
  assert.deepEqual([told([index, ...sheets]), told([index, ...renamed]), told([index, ...renamed.slice().reverse()])], [0, 0, 1]);
}

// ------------------------------------------------------------------ 36. Texts of a board: a value without a label stays hidden, and bottom text is mirrored unless the file says 0
{
  const {model} = importFiles([fileOf("census-pcb.json", fs.readFileSync(path.join(root, "tests/fixtures/census/easyeda/census-pcb.json")))]), doc = pcbOf(model);
  const mirrored = text => A.pcbMirror.lettering(doc.items.find(i => i.text === text));
  assert.deepEqual(["BACK", "UNSAID", "CENSUS", "MIRRORED"].map(mirrored), [true, true, false, true]);
  const part = doc.items.find(i => i.ref === "J1");
  assert.deepEqual(part.boardLabels.map(l => l.field), ["ref"]);
  part.value = "10k";
  for (const edition of ["standard", "pro"]) {
    const back = pcbOf(importFiles(WaffleEasyEDAExport.export(model, {edition}, {add() {}}).files).model).items.find(i => i.ref === "J1");
    assert.deepEqual([back.value, back.showValue !== false && (!back.boardLabels || back.boardLabels.some(l => l.field === "value"))], ["10k", false], edition);
  }
}

// ------------------------------------------------------------------ 37. What an EasyEDA export cannot keep of a part is named, and nothing else is lost
{
  const model = A.project("Parts"), sheet = schOf(model), board = pcbOf(model), report = [];
  const symbol = (name, pin, shapes = []) => ({id: name, name, prefix: "U", footprint: {name: "FPX", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0, shape: "rect", layer: "Top"}], shapes: []},
    symbol: {pins: [{number: "1", name: "IN", electrical: 0, x: -5.08, y: 0, ...pin}], shapes: [{kind: "path", style: "body", points: [[-1, -1], [1, -1], [1, 1]], closed: true}, ...shapes]}});
  // A symbol saved before its pin text had a place of its own, and one whose pins keep no length.
  const pin = {number: "1", name: "IN", x: -5.08, y: 0, inverted: true}, art = A.pinArt(pin, [-1, 0], 2.54);
  const text = ["IN", "1"].map((text, i) => ({kind: "text", style: "body", text, x: -4 + i, y: .7, size: 2.032, pinArt: true}));
  // An old pin may keep one of its length and direction, and be no longer than its bubble.
  const old = [["SHORT", .5, {}], ["EVEN", 1, {}], ["LONG", 2.54, {length: 2.54}], ["SIDE", 2.54, {orientation: "left"}]];
  model.library = [{...symbol("OLD", {inverted: true}, [...art, ...text]), value: "10k", parameters: {Grade: "A", Contributor: "maker", Name: "nm"}},
    ...old.map(([name, length, own]) => symbol(name, {inverted: true, ...own}, A.pinArt(pin, [-1, 0], length)))];
  const part = {kind: "part", def: "OLD", ref: "U1", value: "10k", x: 20.32, y: 20.32, angle: 0, parameters: {package: "zz", Contributor: "me", Value: "10k", Note: "n"}};
  sheet.items = [{...part, id: "s"}, ...old.map(([def], i) => ({kind: "part", id: def, def, ref: "U" + (i + 2), value: "", x: 20.32, y: 40.64 + 20.32 * i, angle: 0})), {kind: "graphic", id: "g", points: [[1, 1], [9, 1]], dash: true}];
  board.items = [{...part, id: "b", value: undefined, layer: "Top", excludeFromBOM: true}]; // (its value is the library part's)
  const save = edition => { report.length = 0; return WaffleEasyEDAExport.export(model, {edition}, {add(kind, status, ref, reason) { if (status === "dropped") report.push(kind + ": " + reason); }}).files; };
  const files = save("standard"), names = report.filter(r => /^Part parameter/.test(r)).map(r => /"(.*)"/.exec(r)[1]).sort(), standard = importFiles(files).model;
  assert.deepEqual(names, ["Contributor", "Contributor", "package", "package"], "a name of EasyEDA's is not the part's, and the same value is no loss");
  assert.equal(report.filter(r => /^Part left out of the BOM/.test(r)).length, 1, "a board of EasyEDA Standard has no such setting");
  for (const doc of standard.documents) { const back = doc.items.find(i => i.ref === "U1"), def = defsOf(standard).get(back.def); assert.deepEqual([def.footprintName || def.footprint.name, back.parameters], ["FPX", {...doc.kind === "schematic" && {Grade: "A", Name: "nm"}, Note: "n"}], doc.kind); }
  assert.match(files.map(f => f.text || dec.decode(f.bytes)).join(), /PL~[^"]*~#880000~[^~"]*~1~none/, "a dashed line is written dashed");
  const pro = importFiles(save("pro")).model;
  assert.deepEqual(report.filter(r => /^Part parameter/.test(r)).map(r => /"(.*)"/.exec(r)[1]), ["Name"], "a library part's own, once");
  assert.equal(pcbOf(pro).items.find(i => i.ref === "U1").excludeFromBOM, true, "a part left out of the BOM needs no parameter to stay out");
  for (const p of [standard, pro]) {
    const def = defsOf(p).get(schOf(p).items.find(i => i.ref === "U1").def), [lead] = def.symbol.pins;
    assert.deepEqual([lead.length, lead.orientation, lead.inverted], [2.54, "left", true], "the drawn line says how long the pin is");
    assert.deepEqual(def.symbol.shapes.filter(s => s.kind === "text").map(s => s.text).sort(), ["1", "IN"], "the name and number are still drawn");
    for (const [i, [name, length]] of old.entries()) {
      const {pins: [lead]} = defsOf(p).get(schOf(p).items.find(part => part.ref === "U" + (i + 2)).def).symbol;
      assert.deepEqual([lead.length, lead.orientation, lead.inverted], [length, "left", true], name);
    }
  }
}

// ------------------------------------------------------------------ 38. A region says what became of its rings
{
  const notes = path => importFiles([fileOf("rings.json", JSON.stringify({head: {docType: "3"}, canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~0.5~mm~1~45~visible~0.5~0~0", shape: ["SOLIDREGION~1~~" + path + "~solid~gge1~~~~0"]}))]);
  const filled = r => [pcbOf(r.model).items.filter(i => i.fill).length, r.report.notes.filter(n => /filled region/.test(n)).map(n => /holes|no area/.exec(n)[0])];
  assert.deepEqual(filled(notes("M 0 0 L 40 0 L 40 40 L 0 40 Z M 0 0 L 20 0 L 40 0 L 40 40 L 0 40 Z")), [1, []], "a point on a side makes no other ring");
  assert.deepEqual(filled(notes("M 0 0 L 40 0 L 0 0 Z M 0 9 L 40 9 L 0 9 Z")), [1, ["no area"]]);
  // A hole that reaches every side of its outline leaves the four corners, also when the curves are too fine to have any.
  const curve = power => "M " + Array.from({length: 1500}, (_, i) => [Math.cos, Math.sin].map(f => { const v = f(i * Math.PI / 750); return 20 + 20 * Math.sign(v) * Math.abs(v) ** power; }).join(" ")).join(" L ") + " Z ";
  assert.deepEqual(filled(notes("M 0 0 L 40 0 L 40 40 L 0 40 Z M 20 0 L 40 20 L 20 40 L 0 20 Z")), [4, []]);
  assert.deepEqual(filled(notes(curve(1) + curve(.9))), [4, []]);
  assert.deepEqual(filled(notes(curve(1) + curve(1))), [1, []]);
}

console.log("PASS Eagle & EasyEDA systemic regression suite (all 38 scenarios)");
