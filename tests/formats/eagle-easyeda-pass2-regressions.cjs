"use strict";
// Pass 2 synthetic regression suite for Eagle & EasyEDA codecs (Track P2F6).
// Verifies all systemic fixes through real downstream consumers: polygon pours, DRC rules,
// Gerber/Excellon fab outputs, schematic hierarchy/netlists, and multi-hop fixed points.
const assert = require("node:assert/strict");
for (const m of [
  "model", "sch-objects", "sch-appearance", "hierarchy", "spatial", "net-intent", "signals",
  "altium-rules", "altium-ids", "component-classes", "query", "pcb-appearance", "pcb-draw",
  "pcb-pours", "board-shape", "board-shape-sources", "stackup", "viastack", "engine-core",
  "rules", "project-rules", "design-query-record", "polygon-pour", "drc-pours", "resolved-land", "mask-openings",
  "land-contours", "vectorize", "pcb-text-rich", "pcb-text", "designator-place", "rigid-flex",
  "flex-fold", "zip", "variants", "bom", "fab-outputs", "board-edit", "net-ties", "erc",
  "sexpr", "source-file", "pcb-import", "import-formats", "import-eagle", "import-easyeda-log",
  "import-easyeda", "import-easyeda-pro", "import-link", "io", "altium-rule-conversion", "import-rules",
  "translator-table", "translator-registry", "translator-provenance", "format-2-codec",
  "format-2-units", "format-2-values", "format-2-model", "translator-adapters", "translators",
  "export-eagle", "export-easyeda", "export-easyeda-standard", "export-easyeda-pro",
  "gerber-parse"
]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const A = Waffle, T = WaffleTranslators, enc = new TextEncoder();
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const fileOf = (name, text) => ({name, bytes: typeof text === "string" ? enc.encode(text) : text});
const importFiles = files => T.import(files.map(f => ({name: f.name, bytes: f.bytes || enc.encode(f.text)})), {source_rules: "use"});
const eagleExport = (model, opts = {}, sink = {add() {}}) => WaffleEagleExport.export(model, opts, sink);
const pcbOf = p => p.documents.find(d => d.kind === "pcb");
const defsOf = p => new Map((p.library || []).map(d => [d.id, d]));

function eagleBoard(inner, rules = "", plainExtra = "", layersXml = "") {
  return `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing>${layersXml}<board>
    <plain>
      <wire x1="0" y1="0" x2="20" y2="0" width="0.1" layer="20"/>
      <wire x1="20" y1="0" x2="20" y2="20" width="0.1" layer="20"/>
      <wire x1="20" y1="20" x2="0" y2="20" width="0.1" layer="20"/>
      <wire x1="0" y1="20" x2="0" y2="0" width="0.1" layer="20"/>
      ${plainExtra}
    </plain>
    <designrules name="default">${rules}</designrules>
    ${inner}
  </board></drawing></eagle>`;
}

function pourDoc(project, doc) {
  WafflePolygonPour.adopt(doc, defsOf(project), {project});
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

function pinNetMap(project) {
  const compiled = WaffleHierarchy.compile(project, {defs: defsOf(project)});
  const out = new Map();
  for (const net of compiled.nets) {
    for (const p of net.pins) out.set(p.ref + "." + p.pin.number, net.name);
  }
  return out;
}

// ------------------------------------------------------------------ 1. Eagle footprint inner-layer copper & SMD pads use boardCopper (srcInner) + package layer scan
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/>
      <smd name="2" x="2" y="0" dx="0.8" dy="0.8" layer="15"/>
      <polygon width="0.127" layer="15"><vertex x="-1" y="1"/><vertex x="1" y="1"/><vertex x="1" y="2"/><vertex x="-1" y="2"/></polygon>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
    <signals><signal name="S1"><wire x1="2" y1="2" x2="18" y2="2" width="0.2" layer="15"/></signal></signals>`,
    `<param name="layerSetup" value="(1*2*15*16)"/>
     <param name="mtCopper" value="0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm"/>
     <param name="mtIsolate" value="0.2mm 1.0mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm"/>`);
  const imp = importFiles([fileOf("inner-pkg.brd", xml)]);
  const e1 = eagleExport(imp.model, {provenance: imp.provenance});
  const e1Text = e1.files[0].text;
  assert.match(e1Text, /<smd name="2"[^>]*layer="15"/, "footprint inner SMD writes to layer 15, not contiguous layer 3");
  assert.match(e1Text, /<polygon[^>]*layer="15"/, "footprint inner copper polygon writes to layer 15, not layer 3");
  assert.doesNotMatch(e1Text, /layer="3"/, "no stray layer 3 created");
  const r1 = importFiles(e1.files).model;
  const r1Doc = pcbOf(r1);
  assert.ok(r1Doc.stackup, "re-imported 4-layer board retains its stackup");
  assert.equal(WaffleStackup.copperLayers(r1Doc, defsOf(r1)).length, 4, "re-imported board stays 4 copper layers");

  // Board whose ONLY inner copper is a footprint <wire> on Inner 1
  const p2 = A.project("InnerGraphicOnly"), b2 = A.sheet("pcb", "Board");
  p2.documents = [b2];
  b2.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p2.library.push({
    id: "fp1", name: "FP1", prefix: "U", value: "FP1",
    footprint: {name: "FP1", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0, shape: "rect", layer: "Top"}],
      shapes: [{kind: "path", points: [[-2, 0], [2, 0]], width: 0.2, layer: "Inner 1", closed: false, fill: false}]}
  });
  b2.items = [{id: "u1", kind: "part", def: "fp1", ref: "U1", value: "FP1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}}];
  const e2Text = eagleExport(p2, {}).files[0].text;
  assert.match(e2Text, /name="layerSetup" value="\(1\*2\*16\)"/, "footprint-only Inner 1 wire includes layer 2 in layerSetup");
}

// ------------------------------------------------------------------ 2. Eagle landRules() without provenance & mixed TMB fallback never shrink outer copper
{
  // Case A: Uniform TMB stack exported without provenance -> inferred zero-percent restring preserves outer lands
  const p = A.project("UniformTMB"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "fp", name: "FP", prefix: "J", value: "HDR",
    footprint: {name: "FP", shapes: [], pads: [
      {number: "1", x: 0, y: 0, w: 2.0, h: 2.0, drill: 0.8, shape: "round", layer: "Multi", stackMode: "tmb",
        padStack: {Top: {w: 2.0, h: 2.0}, Mid: {w: 0.8, h: 0.8}, Bottom: {w: 2.0, h: 2.0}}}
    ]}
  });
  b.items = [
    {id: "j1", kind: "part", def: "fp", ref: "J1", value: "HDR", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {1: "N1"}},
    {id: "v1", kind: "via", x: 12, y: 10, diameter: 0.7, drill: 0.3, layer: "Multi", net: "N1", stackMode: "tmb",
      padStack: {Top: {diameter: 0.7}, Mid: {diameter: 0.3}, Bottom: {diameter: 0.7}}}
  ];
  const eUniform = eagleExport(p, {});
  const reUniform = importFiles(eUniform.files).model;
  const rePad = defsOf(reUniform).get(pcbOf(reUniform).items.find(i => i.kind === "part").def).footprint.pads[0];
  const reVia = pcbOf(reUniform).items.find(i => i.kind === "via");
  assert.ok(near(rePad.w, 2.0, 1e-3), "uniform TMB pad outer land preserved without provenance: " + rePad.w);
  assert.ok(near(reVia.diameter, 0.7, 1e-3), "uniform TMB via outer land preserved without provenance: " + reVia.diameter);

  // Case B: Mixed TMB stacks where no single restring fits -> outer-layer lands preserved (never shrunk to drill+0.001)
  const pMix = A.project("MixedTMB"), bMix = A.sheet("pcb", "Board");
  pMix.documents = [bMix];
  bMix.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  pMix.library.push({
    id: "fp", name: "FP", prefix: "J", value: "HDR",
    footprint: {name: "FP", shapes: [], pads: [
      {number: "1", x: 0, y: 0, w: 2.0, h: 2.0, drill: 0.8, shape: "round", layer: "Multi", stackMode: "tmb",
        padStack: {Top: {w: 2.0, h: 2.0}, Mid: {w: 0.8, h: 0.8}, Bottom: {w: 2.0, h: 2.0}}},
      {number: "2", x: 3, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "round", layer: "Multi", stackMode: "tmb",
        padStack: {Top: {w: 1.6, h: 1.6}, Mid: {w: 0.8, h: 0.8}, Bottom: {w: 1.6, h: 1.6}}}
    ]}
  });
  bMix.items = [
    {id: "j1", kind: "part", def: "fp", ref: "J1", value: "HDR", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {}},
    {id: "v1", kind: "via", x: 10, y: 10, diameter: 0.7, drill: 0.3, layer: "Multi", net: "N1", stackMode: "tmb",
      padStack: {Top: {diameter: 0.7}, Mid: {diameter: 0.3}, Bottom: {diameter: 0.7}}},
    {id: "v2", kind: "via", x: 14, y: 10, diameter: 0.9, drill: 0.3, layer: "Multi", net: "N1", stackMode: "tmb",
      padStack: {Top: {diameter: 0.9}, Mid: {diameter: 0.3}, Bottom: {diameter: 0.9}}}
  ];
  const eMixXml = eagleExport(pMix, {}).files[0].text;
  assert.match(eMixXml, /<pad name="1"[^>]*diameter="2"/, "mixed TMB pad 1 preserves 2.0 mm outer diameter");
  assert.match(eMixXml, /<pad name="2"[^>]*diameter="1\.6"/, "mixed TMB pad 2 preserves 1.6 mm outer diameter");
  assert.match(eMixXml, /<via[^>]*drill="0\.3" diameter="0\.7"/, "mixed TMB via 1 preserves 0.7 mm outer diameter");
  assert.match(eMixXml, /<via[^>]*drill="0\.3" diameter="0\.9"/, "mixed TMB via 2 preserves 0.9 mm outer diameter");
}

// ------------------------------------------------------------------ 3. Eagle psFirst shape override & clean thermals="no" evidence when applied to pour
{
  for (const [psFirst, expectShape] of [["1", "round"], ["2", "octagon"], ["3", "rect"]]) {
    const xml = eagleBoard(`
      <libraries><library name="L"><packages><package name="P">
        <pad name="1" x="0" y="0" drill="0.8" diameter="1.6" shape="round" first="yes"/>
        <smd name="2" x="3" y="0" dx="1.2" dy="1.2" layer="1" thermals="no"/>
      </package></packages></library></libraries>
      <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
      <signals><signal name="GND">
        <contactref element="U1" pad="2"/>
        <polygon width="0.2" layer="1"><vertex x="2" y="2"/><vertex x="18" y="2"/><vertex x="18" y="18"/><vertex x="2" y="18"/></polygon>
      </signal></signals>`, `<param name="psFirst" value="${psFirst}"/>`);
    const imp = importFiles([fileOf("psfirst.brd", xml)]);
    const doc = pcbOf(imp.model), u1 = doc.items.find(i => i.ref === "U1");
    const pads = defsOf(imp.model).get(u1.def).footprint.pads;
    assert.equal(pads.find(p => p.number === "1").shape, expectShape, "psFirst=" + psFirst + " overrides first='yes' pad to " + expectShape);
    const poly = doc.items.find(i => i.kind === "polygon");
    assert.equal(poly.connectOverrides[u1.id + ":2"], "direct", "thermals='no' sets direct connectOverride");
    const smdKind = imp.report.kinds.find(r => r.kind === "smd");
    assert.ok(smdKind && smdKind.kept === 1 && smdKind.approximated === 0, "applied thermals='no' smd reports kept (no stale unkept warning): " + JSON.stringify(smdKind));
    const psKind = imp.report.kinds.find(r => r.kind === "param");
    assert.ok(psKind && psKind.dropped === 0 && (psKind.kept + psKind.approximated) >= 1, "psFirst designrule param marked used in evidence: " + JSON.stringify(psKind));
  }
}

// ------------------------------------------------------------------ 4. Eagle non-orthogonal/non-cardinal outline arcs reach 5-hop E1===E5 fixed point + equal-area cutouts deterministic
{
  const arcCase1 = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><board>
    <plain>
      <wire x1="-23" y1="-31" x2="-21" y2="-34" width="0" layer="20" curve="66.801409"/>
      <wire x1="-21" y1="-34" x2="0" y2="-34" width="0" layer="20"/>
      <wire x1="0" y1="-34" x2="0" y2="-20" width="0" layer="20"/>
      <wire x1="0" y1="-20" x2="-23" y2="-20" width="0" layer="20"/>
      <wire x1="-23" y1="-20" x2="-23" y2="-31" width="0" layer="20"/>
    </plain>
    <libraries/><elements/><signals/>
  </board></drawing></eagle>`;
  let cur = eagleExport(importFiles([fileOf("arc1.brd", arcCase1)]).model, {}).files[0].text;
  for (let hop = 2; hop <= 5; hop++) {
    const next = eagleExport(importFiles([fileOf("arc1.brd", cur)]).model, {}).files[0].text;
    assert.equal(next, cur, "non-orthogonal outline arc fixed point at hop " + hop);
    cur = next;
  }

  const arcCase2 = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><board>
    <plain>
      <wire x1="-5.157862" y1="20.524863" x2="-4.572078" y2="19.103763" width="0" layer="20" curve="-45.197312"/>
      <wire x1="-4.572078" y1="19.103763" x2="10" y2="19.103763" width="0" layer="20"/>
      <wire x1="10" y1="19.103763" x2="10" y2="25" width="0" layer="20"/>
      <wire x1="10" y1="25" x2="-5.157862" y2="25" width="0" layer="20"/>
      <wire x1="-5.157862" y1="25" x2="-5.157862" y2="20.524863" width="0" layer="20"/>
    </plain>
    <libraries/><elements/><signals/>
  </board></drawing></eagle>`;
  let cur2 = eagleExport(importFiles([fileOf("arc2.brd", arcCase2)]).model, {}).files[0].text;
  for (let hop = 2; hop <= 5; hop++) {
    const next2 = eagleExport(importFiles([fileOf("arc2.brd", cur2)]).model, {}).files[0].text;
    assert.equal(next2, cur2, "non-cardinal tangent outline arc fixed point at hop " + hop);
    cur2 = next2;
  }

  // Two equal-area cutouts (3.2x1.0 horizontal and 1.0x3.2 vertical)
  const equalCutouts = eagleBoard(`<libraries/><elements/><signals/>`, "", `
    <wire x1="3" y1="5" x2="6.2" y2="5" width="0" layer="46"/>
    <wire x1="6.2" y1="5" x2="6.2" y2="6" width="0" layer="46"/>
    <wire x1="6.2" y1="6" x2="3" y2="6" width="0" layer="46"/>
    <wire x1="3" y1="6" x2="3" y2="5" width="0" layer="46"/>
    <wire x1="12" y1="3" x2="13" y2="3" width="0" layer="46"/>
    <wire x1="13" y1="3" x2="13" y2="6.2" width="0" layer="46"/>
    <wire x1="13" y1="6.2" x2="12" y2="6.2" width="0" layer="46"/>
    <wire x1="12" y1="6.2" x2="12" y2="3" width="0" layer="46"/>`);
  const eq1 = eagleExport(importFiles([fileOf("eq.brd", equalCutouts)]).model, {}).files[0].text;
  const eq2 = eagleExport(importFiles([fileOf("eq.brd", eq1)]).model, {}).files[0].text;
  assert.equal(eq2, eq1, "equal-area cutouts preserve deterministic E1 === E2 order");
}

// ------------------------------------------------------------------ 5. Eagle tiny filled copper <circle> stays <circle> (never <polygon> pour)
{
  const xml = eagleBoard(`<libraries/><elements/><signals/>`, "",
    '<circle x="5" y="5" radius="0" width="0.05" layer="1"/><circle x="10" y="10" radius="0.03" width="0" layer="1"/>');
  const imp = importFiles([fileOf("tiny-circle.brd", xml)]);
  const exp = eagleExport(imp.model, {});
  const text = exp.files[0].text;
  assert.ok(!/<polygon\b/.test(text), "tiny filled copper circles export as <circle>, never <polygon>");
  assert.equal((text.match(/<circle\b/g) || []).length, 2, "both tiny circles exported as <circle>");
  const re = importFiles(exp.files).model;
  assert.equal(pcbOf(re).items.filter(i => i.kind === "polygon").length, 0, "0 copper pours created on re-import");
  assert.equal(pcbOf(re).items.filter(i => i.kind === "graphic" && i.fill && i.layer === "Top").length, 2, "2 filled copper graphics preserved");
}

// ------------------------------------------------------------------ 6. Eagle small rotated copper <rectangle> stays <rectangle> on round-trip
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="0.5" dy="0.5" layer="1"/>
      <rectangle x1="1" y1="1" x2="1.15" y2="1.08" layer="1" rot="R37"/>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="10" y="10"/></elements>
    <signals/>`, "", `<rectangle x1="5" y1="5" x2="5.15" y2="5.08" layer="1" rot="R37"/>`);
  const exp = eagleExport(importFiles([fileOf("small-rotrect.brd", xml)]).model, {});
  const text = exp.files[0].text;
  assert.ok(!/<polygon\b/.test(text), "small rotated copper rectangles never morph into <polygon> pours");
  const rects = [...text.matchAll(/<rectangle\b[^>]*rot="R([\d.]+)"/g)];
  assert.equal(rects.length, 2, "both plain and package 0.15x0.08 R37 rectangles stay <rectangle>");
  for (const m of rects) assert.ok(near(+m[1], 37, 1e-2), "rectangle rotation preserved near 37 deg: " + m[1]);
  const reDoc = pcbOf(importFiles(exp.files).model);
  assert.equal(reDoc.items.filter(i => i.kind === "polygon").length, 0, "0 polygon pours on re-import");
  assert.equal(reDoc.items.filter(i => i.kind === "graphic" && i.fill && i.layer === "Top").length, 1, "plain rotated rectangle remains graphic");
}

// ------------------------------------------------------------------ 7. Eagle multi-gate schematic with shared power gate reaches E1 === E2 without phantom wires
{
  const schXml = `<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><schematic>
    <libraries><library name="L">
      <packages><package name="SO8">
        <smd name="1" x="-2" y="1" dx="0.8" dy="0.5" layer="1"/><smd name="2" x="-2" y="-1" dx="0.8" dy="0.5" layer="1"/>
        <smd name="3" x="2" y="1" dx="0.8" dy="0.5" layer="1"/><smd name="4" x="2" y="-1" dx="0.8" dy="0.5" layer="1"/>
        <smd name="5" x="0" y="2" dx="0.8" dy="0.5" layer="1"/><smd name="6" x="0" y="-2" dx="0.8" dy="0.5" layer="1"/>
      </package></packages>
      <symbols>
        <symbol name="OP">
          <wire x1="-2.54" y1="-2.54" x2="2.54" y2="0" width="0.254" layer="94"/>
          <wire x1="2.54" y1="0" x2="-2.54" y2="2.54" width="0.254" layer="94"/>
          <wire x1="-2.54" y1="2.54" x2="-2.54" y2="-2.54" width="0.254" layer="94"/>
          <pin name="IN" x="-5.08" y="0" length="short" direction="in"/>
          <pin name="OUT" x="5.08" y="0" length="short" direction="out" rot="R180"/>
        </symbol>
        <symbol name="PWR">
          <pin name="V+" x="0" y="5.08" length="short" direction="pwr" rot="R270"/>
          <pin name="V-" x="0" y="-5.08" length="short" direction="pwr" rot="R90"/>
        </symbol>
      </symbols>
      <devicesets><deviceset name="DUALOP" prefix="U">
        <gates>
          <gate name="A" symbol="OP" x="0" y="0" addlevel="next"/>
          <gate name="B" symbol="OP" x="0" y="0" addlevel="next"/>
          <gate name="P" symbol="PWR" x="0" y="0" addlevel="request"/>
        </gates>
        <devices><device name="" package="SO8"><connects>
          <connect gate="A" pin="IN" pad="1"/><connect gate="A" pin="OUT" pad="2"/>
          <connect gate="B" pin="IN" pad="3"/><connect gate="B" pin="OUT" pad="4"/>
          <connect gate="P" pin="V+" pad="5"/><connect gate="P" pin="V-" pad="6"/>
        </connects><technologies><technology name=""/></technologies></device></devices>
      </deviceset></devicesets>
    </library></libraries>
    <parts><part name="U1" library="L" deviceset="DUALOP" device=""/></parts>
    <sheets><sheet><plain/>
      <instances>
        <instance part="U1" gate="A" x="10.16" y="10.16"/>
        <instance part="U1" gate="P" x="10.16" y="10.16"/>
        <instance part="U1" gate="B" x="30.48" y="10.16"/>
      </instances>
      <busses/>
      <nets>
        <net name="VCC"><segment><pinref part="U1" gate="P" pin="V+"/><wire x1="10.16" y1="15.24" x2="10.16" y2="20.32" width="0.1524" layer="91"/></segment></net>
        <net name="GND"><segment><pinref part="U1" gate="P" pin="V-"/><wire x1="10.16" y1="5.08" x2="10.16" y2="0" width="0.1524" layer="91"/></segment></net>
      </nets>
    </sheet></sheets>
  </schematic></drawing></eagle>`;
  const e1 = eagleExport(importFiles([fileOf("shared-pwr.sch", schXml)]).model, {}).files[0].text;
  const e2 = eagleExport(importFiles([fileOf("shared-pwr.sch", e1)]).model, {}).files[0].text;
  assert.equal(e2, e1, "shared power-gate multi-gate schematic reaches E1 === E2 fixed point");
  // Verify G$1/G$2 symbols only have the 3 triangle body wires each (0 phantom vertical power-pin wires)
  const symBlocks = [...e1.matchAll(/<symbol name="DUALOP-[12]">([\s\S]*?)<\/symbol>/g)].map(m => m[1]);
  assert.equal(symBlocks.length, 2, "two gate symbols emitted");
  for (const blk of symBlocks) {
    assert.equal((blk.match(/<wire\b/g) || []).length, 3, "gate symbol contains only its 3 body wires, 0 phantom power-pin wires");
  }
}

// ------------------------------------------------------------------ 8. Eagle blind/buried vias preserve drill-span brackets in layerSetup
{
  const xml = eagleBoard(`
    <libraries/><elements/>
    <signals><signal name="N1">
      <via x="4" y="4" extent="1-2" drill="0.15" diameter="0.35"/>
      <via x="6" y="4" extent="2-15" drill="0.2" diameter="0.45"/>
      <via x="8" y="4" extent="3-14" drill="0.2" diameter="0.45"/>
      <via x="10" y="4" extent="15-16" drill="0.15" diameter="0.35"/>
      <via x="12" y="4" extent="1-16" drill="0.3" diameter="0.6"/>
    </signal></signals>`,
    `<param name="layerSetup" value="([2:1+(2*(3+14)*15)+16:15])"/>
     <param name="mtCopper" value="0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm"/>
     <param name="mtIsolate" value="0.1mm 0.2mm 0.5mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.2mm 0.1mm"/>`);
  const imp = importFiles([fileOf("hdi.brd", xml)]);
  const e1 = eagleExport(imp.model, {provenance: imp.provenance}).files[0].text;
  assert.match(e1, /name="layerSetup" value="\(\[2:1\+\(2\*\(3\+14\)\*15\)\+16:15\]\)"/, "blind [2:...:15] and buried (2*...*15)/(3+14) drill spans preserved in layerSetup");
  const r1 = importFiles([fileOf("hdi.brd", e1)]).model;
  assert.ok(pcbOf(r1).stackup, "re-imported HDI board preserves stackup");
  assert.equal(pcbOf(r1).items.filter(i => i.kind === "via").length, 5, "all 5 blind/buried/through vias survive round-trip");
}

// ------------------------------------------------------------------ 9. Eagle open-stroke Milling (layer 46) routed slots preserved in boardShape.cutouts & GM1 Gerber
{
  const xml = eagleBoard(`
    <libraries><library name="L"><packages><package name="CONN">
      <smd name="1" x="-4" y="0" dx="1" dy="1" layer="1"/>
      <wire x1="-2" y1="0" x2="2" y2="0" width="0.8" layer="46"/>
    </package></packages></library></libraries>
    <elements><element name="J1" library="L" package="CONN" x="10" y="6"/></elements>
    <signals/>`, "", `<wire x1="5" y1="14" x2="11" y2="14" width="1.0" layer="46"/><wire x1="15" y1="12" x2="17" y2="14" width="0.6" layer="46" curve="90"/>`);
  const imp = importFiles([fileOf("slots.brd", xml)]);
  const doc = pcbOf(imp.model);
  assert.equal(doc.boardShape.cutouts.length, 3, "package straight, plain straight, and plain curved open layer-46 slots become closed boardShape cutouts");
  const gm1 = gerberText(fabFiles(imp.model, doc), ".GM1") || gerberText(fabFiles(imp.model, doc), ".GKO");
  assert.ok(gm1.length > 0, "board profile Gerber emitted with routed slots");
  const parsed = WaffleGerberParser.parseGerber(gm1);
  assert.ok(parsed.drawCount >= 12, "GM1 draws outer contour plus all 3 routed slot cutouts: draws=" + parsed.drawCount);
}

// ------------------------------------------------------------------ 10. Eagle single-layer flex board (layerSetup='(1)' and '(16)') preserves stackup & thicknesses
{
  for (const [setup, key] of [["(1)", "Top"], ["(16)", "Bottom"]]) {
    const xml = eagleBoard(`<libraries/><elements/><signals/>`,
      `<param name="layerSetup" value="${setup}"/>
       <param name="mtCopper" value="0.018mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.035mm 0.018mm"/>
       <param name="mtIsolate" value="0.05mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.15mm 0.05mm"/>`);
    const doc = pcbOf(importFiles([fileOf("flex1.brd", xml)]).model);
    assert.ok(doc.stackup, setup + " populates doc.stackup");
    assert.equal(doc.stackup.substacks?.length, 1, setup + " creates 1-layer substack");
    const sub = doc.stackup.substacks[0];
    const cu = sub.layers.find(WaffleStackup.isCopper), diel = sub.layers.find(l => l.type === "Dielectric");
    assert.equal(cu.key, key, setup + " substack copper is on " + key);
    assert.ok(near(cu.thickness, 0.018, 1e-4), setup + " copper thickness is 0.018 mm");
    assert.ok(near(diel.thickness, 0.05, 1e-4), setup + " dielectric thickness is 0.05 mm");
    assert.equal(doc.stackup.regions?.length, 1, setup + " attaches board region covering outline");
  }
}

// ------------------------------------------------------------------ 11. Eagle one-sided via tenting reports approximated
{
  const p = A.project("OneSideTent"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  b.items = [{id: "v1", kind: "via", x: 10, y: 10, diameter: 0.8, drill: 0.4, layer: "Multi", net: "GND", tent: {top: true, bottom: false}}];
  const rows = [];
  eagleExport(p, {}, {add(kind, status, ref, reason) { rows.push({kind, status, ref, reason}); }});
  const viaRow = rows.find(r => r.kind === "via");
  assert.equal(viaRow?.status, "approximated", "one-sided via tenting reports approximated, not kept");
  assert.match(viaRow?.reason || "", /symmetrically|one-sided/i);
}

// ------------------------------------------------------------------ 12. Eagle custom layer >= 200 remapped to 100+ does not inherit unrelated layer 100 attrs
{
  const layersXml = `<layers>
    <layer number="1" name="Top" color="4" fill="1" visible="yes" active="yes"/>
    <layer number="16" name="Bottom" color="1" fill="1" visible="yes" active="yes"/>
    <layer number="20" name="Dimension" color="24" fill="1" visible="yes" active="yes"/>
    <layer number="100" name="UnusedHidden" color="7" fill="1" visible="no" active="no"/>
    <layer number="200" name="CustomStiffener" color="12" fill="3" visible="yes" active="yes"/>
  </layers>`;
  const xml = eagleBoard(`<libraries/><elements/><signals/>`, "",
    `<wire x1="2" y1="2" x2="8" y2="2" width="0.2" layer="200"/>`, layersXml);
  const imp = importFiles([fileOf("custom200.brd", xml)]);
  const expText = eagleExport(imp.model, {provenance: imp.provenance}).files[0].text;
  assert.match(expText, /<layer number="100" name="CustomStiffener" color="12" fill="3" visible="yes" active="yes"\/>/,
    "remapped CustomStiffener keeps its own visible/active/color/fill rather than copying UnusedHidden layer 100");
}

// ------------------------------------------------------------------ 13. Eagle XML character reference decoder rejects NUL and lone surrogates
{
  const xml = eagleBoard(`
    <libraries/><elements/>
    <signals><signal name="NET&#0;1&#xD800;&#x1F600;"><wire x1="2" y1="2" x2="8" y2="2" width="0.2" layer="1"/></signal></signals>`, "",
    `<text x="1" y="1" size="1" layer="21">A&#0;B&#xD800;C&#x7;D</text>`);
  const doc = pcbOf(importFiles([fileOf("bad-charref.brd", xml)]).model);
  const lbl = doc.items.find(i => i.kind === "label"), trk = doc.items.find(i => i.kind === "track");
  for (const s of [lbl.text, trk.net]) {
    assert.ok(!s.includes("\u0000"), "NUL must not enter model string: " + JSON.stringify(s));
    assert.ok(!/[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), "lone surrogate must not enter model string");
  }
  assert.ok(!lbl.text.includes("\u0007"), "illegal XML 1.0 C0 control replaced");
  assert.ok(trk.net.includes("\u{1F600}"), "valid astral code point preserved");
}

// ------------------------------------------------------------------ 14. EasyEDA Pro .epcb with embedded DOCTYPE FOOTPRINT sections
{
  const epcb = [
    ["DOCTYPE", "FOOTPRINT", "1.8"],
    ["HEAD", {uuid: "pcb1_e24", title: "QFN_CUSTOM"}],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["PAD", "p1", 0, "", 1, "1", -20, 0, 0, null, ["RECT", 16, 16, 0], [], 0, 0, 0, 1, 0, null, null, null, null],
    ["PAD", "p2", 0, "", 1, "2", 20, 0, 0, null, ["RECT", 16, 16, 0], [], 0, 0, 0, 1, 0, null, null, null, null],
    ["DOCTYPE", "PCB", "1.8"],
    ["HEAD", {}],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["LAYER", 11, "OUTLINE", "BoardOutLine", 3, "#cc00cc", 1, "#777777", 0.5],
    ["POLY", "b1", 0, "", 11, 0, [0, 0, "L", 1000, 0, 1000, 1000, 0, 1000, 0, 0], 0],
    ["COMPONENT", "c1", 0, 1, 500, 500, 0, {}, 0],
    ["ATTR", "a1", 0, "c1", 3, 500, 520, "Designator", "U1", 0, 1],
    ["ATTR", "a2", 0, "c1", 3, 500, 480, "Footprint", "pcb1_e24", 0, 0],
    ["PAD_NET", "c1", "1", "VCC", "p1"],
    ["PAD_NET", "c1", "2", "GND", "p2"]
  ].map(r => JSON.stringify(r)).join("\n") + "\n";

  // Standalone .epcb
  const standalone = importFiles([fileOf("embedded.epcb", epcb)]).model;
  const sDoc = pcbOf(standalone);
  assert.equal(sDoc.items.filter(i => i.kind === "pad").length, 0, "0 stray board pads leaked to (0,0)");
  const u1 = sDoc.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(u1 && near(u1.x, 12.7, 1e-2) && near(u1.y, -12.7, 1e-2), "U1 placed at (12.7, -12.7) mm");
  const fp = defsOf(standalone).get(u1.def).footprint;
  assert.equal(fp.pads.length, 2, "U1 receives both pads from embedded DOCTYPE FOOTPRINT");
  assert.equal(u1.pinNets["1"], "VCC");
  assert.equal(u1.pinNets["2"], "GND");

  // Also inside .epro ZIP
  const epro = WaffleZip.create([
    {name: "project.json", data: JSON.stringify({pcbs: {main: "Main"}, footprints: {}, symbols: {}, devices: {}, boards: {}})},
    {name: "PCB/main.epcb", data: epcb}
  ]);
  const zipped = importFiles([fileOf("embedded.epro", epro)]).model;
  const zDoc = pcbOf(zipped);
  assert.equal(zDoc.items.filter(i => i.kind === "pad").length, 0, ".epro ZIP leaks 0 stray board pads to (0,0)");
  assert.equal(defsOf(zipped).get(zDoc.items.find(i => i.ref === "U1").def).footprint.pads.length, 2, ".epro ZIP resolves embedded DOCTYPE FOOTPRINT");
  // Damage is named: a line that is no record, and a project list that cannot be read.
  const cut = importFiles([fileOf("cut.epro", WaffleZip.create([{name: "project.json", data: "{"}, {name: "PCB/main.epcb", data: epcb + '\n["VIA","v'}]))]);
  assert.deepEqual([/project\.json\) is damaged/, /Damaged EasyEDA records/].map(what => cut.report.notes.filter(n => what.test(n)).length), [1, 1]);
  assert.ok(pcbOf(cut.model).items.some(i => i.ref === "U1"));
}

// ------------------------------------------------------------------ 15. EasyEDA Standard SOLIDREGION cutout: ignore Layer 100, keep single-layer copper fill cutout
{
  const stdPcb = {
    head: {docType: "3", editorVersion: "6.5.22"},
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~0.5~mil~1~45~visible~0.5~0~0~0~yes",
    layers: [
      "1~TopLayer~#FF0000~true~true~true~",
      "2~BottomLayer~#0000FF~true~true~true~",
      "10~BoardOutLine~#CC00CC~true~true~true~",
      "21~Inner1~#800000~true~true~true~",
      "22~Inner2~#008000~true~true~true~"
    ],
    shape: [
      "TRACK~1~10~~0 0 100 0 100 100 0 100 0 0~gge1~0",
      // 4 GND pours (25.4x25.4 mm), Top keeps islands (f[9]='yes') to verify filled cutout leaves 0 interior islands
      "COPPERAREA~1~1~GND~M 2 2 L 98 2 L 98 98 L 2 98 Z~0.8~solid~gge2~direct~yes~~0~~0~1~1~0~yes",
      "COPPERAREA~1~2~GND~M 2 2 L 98 2 L 98 98 L 2 98 Z~0.8~solid~gge3~direct~yes~~0~~0~1~1~0~yes",
      "COPPERAREA~1~21~GND~M 2 2 L 98 2 L 98 98 L 2 98 Z~0.8~solid~gge4~direct~yes~~0~~0~1~1~0~yes",
      "COPPERAREA~1~22~GND~M 2 2 L 98 2 L 98 98 L 2 98 Z~0.8~solid~gge5~direct~yes~~0~~0~1~1~0~yes",
      // Top-only cutout (~10.16 x 10.16 mm = ~103 mm^2)
      "SOLIDREGION~1~~M 30 30 L 70 30 L 70 70 L 30 70 Z~cutout~ko1~~~~0",
      // LIB footprint with cosmetic Layer 100 LeadShapeLayer cutout (must NOT punch through copper pours!)
      "LIB~80~80~package`IC1`~0~0~gge10~0~~~0~#@$PAD~RECT~80~80~4~4~1~GND~1~0~~0~gge11~0~~Y~0~~~#@$SOLIDREGION~100~~M 70 70 L 90 70 L 90 90 L 70 90 Z~cutout~lko1~~~~0"
    ]
  };
  const imp = importFiles([fileOf("std-cutout.json", JSON.stringify(stdPcb))]);
  const doc = pcbOf(imp.model);
  const fpShapes = defsOf(imp.model).get(doc.items.find(i => i.kind === "part").def).footprint.shapes;
  assert.equal(fpShapes.filter(s => s.layer === "Keepout" || s.keepout).length, 0, "Layer 100 LeadShapeLayer cutout is ignored, not turned into Keepout");
  const poured = pourDoc(imp.model, doc);
  const topA = pourArea(poured, "Top"), botA = pourArea(poured, "Bottom"), in1A = pourArea(poured, "Inner 1"), in2A = pourArea(poured, "Inner 2");
  // Inner 1, Inner 2, Bottom should all have full ~594 mm^2 area (unaffected by Top cutout or Layer 100)
  assert.ok(Math.abs(in1A - botA) < 1 && Math.abs(in2A - botA) < 1, "Inner 1, Inner 2, Bottom pours unaffected by Top cutout: " + [botA, in1A, in2A]);
  // Top pour should lose the full ~103-112 mm^2 interior of the 10.16x10.16 mm cutout (no interior copper island!)
  assert.ok(botA - topA > 95 && botA - topA < 130, "Top cutout clears entire interior with 0 islands: diff=" + (botA - topA));
}

// ------------------------------------------------------------------ 16. EasyEDA Pro V2 RULE (enabled flag + array holeClearance) & V3 .epcb2 RULE records
{
  const epcbV2 = [
    ["DOCTYPE", "PCB", "1.8"],
    ["HEAD", {}],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["LAYER", 11, "OUTLINE", "BoardOutLine", 3, "#cc00cc", 1, "#777777", 0.5],
    ["POLY", "b1", 0, "", 11, 0, [0, 0, "L", 500, 0, 500, 500, 0, 500, 0, 0], 0],
    ["RULE", "1", "copperThickness1oz", 1, ["mm", [[4]]]],
    ["RULE", "1", "disabledSmall", 0, ["mm", [[3]]]],
    ["RULE", "2", "otherClearance", 1, ["mm", 0, 0, 11.811]],
    ["RULE", "3", "copperThickness1oz", 1, ["mm", 4, 4, 100]],
    ["RULE", "3", "copperThickness2oz", 0, ["mm", 8, 10, 100]],
    ["RULE", "5", "viaSize", 1, {unit: "mm", minRadius: 11.811, minInner: 23.622}]
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  const impV2 = importFiles([fileOf("rules-v2.epcb", epcbV2)]);
  const docV2 = pcbOf(impV2.model);
  const rv2 = WaffleRules.stored(docV2, impV2.model);
  assert.ok(near(rv2.defaults.clearance, 0.1016, 1e-3), "V2 disabled RULE 1 ignored -> clearance=0.1016: " + rv2.defaults.clearance);
  assert.ok(near(rv2.defaults.trackWidth, 0.1016, 1e-3), "V2 disabled RULE 3 ignored -> trackWidth=0.1016: " + rv2.defaults.trackWidth);
  assert.ok(near(rv2.defaults.viaDrill, 0.3, 1e-3), "V2 RULE 5 viaSize sets viaDrill=0.3: " + rv2.defaults.viaDrill);
  const clV2 = rv2.list.find(r => r.type === "clearance");
  const holeKey = WaffleRules.clearanceKey("track", "hole");
  assert.ok(near(clV2.objects[holeKey], 0.3, 1e-3), "V2 array-form RULE 2 sets holeClearance=0.3: " + clV2.objects[holeKey]);

  // V3 .epcb2 record log
  const logLine = (head, data) => JSON.stringify(head) + "||" + JSON.stringify(data) + "|";
  const epcbV3 = [
    logLine({type: "DOCHEAD", id: "DOCHEAD", ticket: 1}, {docType: "PCB", uuid: "pcb-v3"}),
    logLine({type: "META", id: "META", ticket: 1}, {title: "BoardV3"}),
    logLine({type: "LAYER", id: '["LAYER",1]', ticket: 1}, {layerId: 1, layerType: "TOP", layerName: "Top", use: true}),
    logLine({type: "LAYER", id: '["LAYER",11]', ticket: 1}, {layerId: 11, layerType: "OUTLINE", layerName: "Outline", use: true}),
    logLine({type: "POLY", id: "b1", ticket: 1}, {layerId: 11, width: 0, path: [0, 0, "L", 500, 0, 500, 500, 0, 500, 0, 0]}),
    logLine({type: "RULE", id: '["RULE","SAFE","Default"]', ticket: 1}, {ruleState: "DEFAULT", ruleContext: {unit: "mm", safeSpacing: [{layerId: 0, isOpen: true, content: [[4]]}]}}),
    logLine({type: "RULE", id: '["RULE","OTHER","otherClearance"]', ticket: 1}, {ruleState: "DEFAULT", ruleContext: {unit: "mm", holeClearance: 11.811}}),
    logLine({type: "RULE", id: '["RULE","TRACK","Default"]', ticket: 1}, {ruleState: "DEFAULT", ruleContext: {unit: "mm", track: {isOpen: true, content: [{layerId: 0, stroMin: 4, stroDef: 6, stroMax: 100}]}}}),
    logLine({type: "RULE", id: '["RULE","TRACK","Disabled2oz"]', ticket: 1}, {ruleState: "DEFAULT", ruleContext: {unit: "mm", track: {isOpen: false, content: [{layerId: 0, stroMin: 8, stroDef: 10, stroMax: 100}]}}}),
    logLine({type: "RULE", id: '["RULE","RADIUS","viaSize"]', ticket: 1}, {ruleState: "DEFAULT", ruleContext: {unit: "mm", minRadius: 11.811, minInner: 23.622}})
  ].join("\n") + "\n";
  const impV3 = importFiles([fileOf("rules-v3.epcb2", epcbV3)]);
  const docV3 = pcbOf(impV3.model);
  const rv3 = WaffleRules.stored(docV3, impV3.model);
  assert.ok(near(rv3.defaults.clearance, 0.1016, 1e-3), "V3 SAFE RULE sets clearance=0.1016: " + rv3.defaults.clearance);
  assert.ok(near(rv3.defaults.trackWidth, 0.1016, 1e-3), "V3 TRACK RULE sets trackWidth=0.1016: " + rv3.defaults.trackWidth);
  assert.ok(near(rv3.defaults.viaDrill, 0.3, 1e-3), "V3 RADIUS RULE sets viaDrill=0.3: " + rv3.defaults.viaDrill);
  assert.ok(near(rv3.list.find(r => r.type === "clearance").objects[holeKey], 0.3, 1e-3), "V3 OTHER RULE sets holeClearance=0.3");
}

// ------------------------------------------------------------------ 17. EasyEDA Pro single-sided SMD pad mask/paste suppression when top != bottom
{
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["HEAD", {}],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["LAYER", 2, "BOTTOM", "BottomLayer", 3, "#0000ff", 1, "#777777", 0.5],
    ["LAYER", 11, "OUTLINE", "BoardOutLine", 3, "#cc00cc", 1, "#777777", 0.5],
    ["POLY", "b1", 0, "", 11, 0, [0, 0, "L", 500, 0, 500, 500, 0, 500, 0, 0], 0],
    // Top SMD: top mask/paste = -3937, bottom = 0
    ["PAD", "p1", 0, "N1", 1, "1", 100, 100, 0, null, ["RECT", 40, 40, 0], [], 0, 0, 0, 1, 0, -3937, 0, -3937, 0],
    // Bottom SMD: top = 0, bottom mask/paste = -3937
    ["PAD", "p2", 0, "N2", 2, "2", 200, 100, 0, null, ["RECT", 40, 40, 0], [], 0, 0, 0, 1, 0, 0, -3937, 0, -3937]
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  const imp = importFiles([fileOf("smd-mask.epcb", epcb)]);
  const files = fabFiles(imp.model, pcbOf(imp.model));
  for (const ext of [".GTS", ".GBS", ".GTP", ".GBP"]) {
    const g = gerberText(files, ext);
    const parsed = g ? WaffleGerberParser.parseGerber(g) : {flashCount: 0};
    assert.equal(parsed.flashCount, 0, ext + " emits 0 flashes for mask/paste-suppressed single-sided SMD pads");
  }
}

// ------------------------------------------------------------------ 18. EasyEDA Standard HOLE emits 0 copper/mask flashes and 1 NPTH drill hit
{
  const stdPcb = {
    head: {docType: "3", editorVersion: "6.5.22"},
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~0.5~mil~1~45~visible~0.5~0~0~0~yes",
    shape: [
      "TRACK~1~10~~0 0 100 0 100 100 0 100 0 0~gge1~0",
      "HOLE~50~50~5~h1~0",
      "LIB~25~25~package`MTG`~0~0~gge2~0~~~0~#@$HOLE~25~25~5~h2~0"
    ]
  };
  const imp = importFiles([fileOf("holes.json", JSON.stringify(stdPcb))]);
  const files = fabFiles(imp.model, pcbOf(imp.model));
  for (const ext of [".GTL", ".GBL", ".GTS", ".GBS"]) {
    const g = gerberText(files, ext);
    const parsed = g ? WaffleGerberParser.parseGerber(g) : {flashCount: 0};
    assert.equal(parsed.flashCount, 0, ext + " emits 0 flashes for EasyEDA Standard HOLE records");
  }
  const npth = [...files.entries()].find(([k]) => /NonPlated/i.test(k))?.[1] || "";
  assert.match(npth, /T\d+C2\.54/, "NonPlated.TXT contains 2.54 mm NPTH drill tool");
  assert.equal((npth.match(/^X-?[\d.]+Y-?[\d.]+/gm) || []).length, 2, "NonPlated.TXT contains both board and footprint HOLE hits");
}

// ------------------------------------------------------------------ 19. EasyEDA Pro FPC_FILL inside library footprints (Top & Bottom placement)
{
  const efoo = [
    ["DOCTYPE", "FOOTPRINT", "1.8"],
    ["HEAD", {title: "FLEX_CONN"}],
    ["PAD", "p1", 0, "", 1, "1", 0, 0, 0, null, ["RECT", 20, 40, 0], [], 0, 0, 0, 1, 0, null, null, null, null],
    ["FPC_FILL", "e1", 0, 59, "Polyimide", 0.2, [["R", -100, 50, 200, 100, 0, 0]], 0]
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  const epcb = [
    ["DOCTYPE", "PCB", "1.8"],
    ["HEAD", {}],
    ["LAYER", 1, "TOP", "TopLayer", 3, "#ff0000", 1, "#777777", 0.5],
    ["LAYER", 2, "BOTTOM", "BottomLayer", 3, "#0000ff", 1, "#777777", 0.5],
    ["LAYER", 11, "OUTLINE", "BoardOutLine", 3, "#cc00cc", 1, "#777777", 0.5],
    ["POLY", "b1", 0, "", 11, 0, [0, 0, "L", 1000, 0, 1000, 1000, 0, 1000, 0, 0], 0],
    ["COMPONENT", "c1", 0, 1, 300, 500, 0, {}, 0],
    ["ATTR", "a1", 0, "c1", 3, 300, 520, "Designator", "J1", 0, 1],
    ["ATTR", "a2", 0, "c1", 3, 300, 480, "Footprint", "fp_conn", 0, 0],
    ["COMPONENT", "c2", 0, 2, 700, 500, 0, {}, 0],
    ["ATTR", "a3", 0, "c2", 4, 700, 520, "Designator", "J2", 0, 1],
    ["ATTR", "a4", 0, "c2", 4, 700, 480, "Footprint", "fp_conn", 0, 0]
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  const epro = WaffleZip.create([
    {name: "project.json", data: JSON.stringify({pcbs: {main: "Flex"}, footprints: {fp_conn: {title: "FLEX_CONN"}}, symbols: {}, devices: {}, boards: {}})},
    {name: "FOOTPRINT/fp_conn.efoo", data: efoo},
    {name: "PCB/main.epcb", data: epcb}
  ]);
  const imp = importFiles([fileOf("flex-stiff.epro", epro)]);
  const doc = pcbOf(imp.model), defs = defsOf(imp.model);
  const j1Shape = defs.get(doc.items.find(i => i.ref === "J1").def).footprint.shapes.find(s => s.fill);
  const j2Shape = defs.get(doc.items.find(i => i.ref === "J2").def).footprint.shapes.find(s => s.fill);
  assert.ok(j1Shape && j2Shape, "both Top and Bottom footprints retain FPC_FILL stiffener shapes");
  assert.match(doc.layerNames[j1Shape.layer] || "", /Bottom Stiffener/i, "Top-placed footprint keeps Bottom Stiffener Layer");
  assert.match(doc.layerNames[j2Shape.layer] || "", /Top Stiffener/i, "Bottom-placed footprint flips stiffener to Top Stiffener Layer");
  assert.ok(doc.notes.some(n => /Polyimide 0\.2 mm/i.test(n)), "doc.notes reports Polyimide 0.2 mm stiffener");
}

// ------------------------------------------------------------------ 20. EasyEDA export rejects NaN/Infinity even with WaffleTranslatorProvenance loaded
{
  const p = A.project("BadCoords"), b = A.sheet("pcb", "Board");
  p.documents = [b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  b.items = [
    {id: "t1", kind: "track", layer: "Top", width: 0.2, net: "N1", points: [[0, 0], [NaN, 5]]},
    {id: "p1", kind: "pad", number: "1", x: Infinity, y: 5, w: 1, h: 1, drill: 0, shape: "rect", layer: "Top", net: "N1"}
  ];
  assert.throws(() => WaffleEasyEDAExport.export(p, {edition: "standard"}), /non-finite coordinate/i, "Standard export throws on NaN/Infinity");
  assert.throws(() => WaffleEasyEDAExport.export(p, {edition: "pro"}), /non-finite coordinate/i, "Pro export throws on NaN/Infinity");
}

// ------------------------------------------------------------------ 21. Single-instance hierarchical export to Eagle, EasyEDA Standard, EasyEDA Pro
{
  const p = A.project("SingleHier");
  p.rules = {list: [{id: "scope", type: "ercNetScope", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), netScope: "hierarchical"}]};
  p.library.push({
    id: "r3", name: "R3", prefix: "R", value: "10k",
    symbol: {shapes: [], pins: [
      {number: "1", name: "1", x: -5.08, y: 0, electrical: 4, orientation: "left", length: 2.54},
      {number: "2", name: "2", x: 5.08, y: 0, electrical: 4, orientation: "right", length: 2.54},
      {number: "3", name: "3", x: 0, y: 5.08, electrical: 4, orientation: "down", length: 2.54}
    ]}
  });
  const root = A.sheet("schematic", "Root"), chA = A.sheet("schematic", "ChanA"), chB = A.sheet("schematic", "ChanB");
  root.items = [
    {id: "symA", kind: "sheetsymbol", name: "ChanA", sheet: chA.id, x: 0, y: 0, w: 20.32, h: 20.32, entries: [
      {id: "eA1", name: "OUT", side: "right", offset: 5.08},
      {id: "eA2", name: "P_A", side: "right", offset: 15.24}
    ]},
    {id: "symB", kind: "sheetsymbol", name: "ChanB", sheet: chB.id, x: 40.64, y: 0, w: 20.32, h: 20.32, entries: [
      {id: "eB1", name: "OUT", side: "right", offset: 5.08},
      {id: "eB2", name: "P_B", side: "left", offset: 15.24}
    ]},
    {id: "rw1", kind: "wire", points: [[20.32, 5.08], [30.48, 5.08]]},
    {id: "rl1", kind: "netlabel", x: 30.48, y: 5.08, text: "M0_OUT"},
    {id: "rw2", kind: "wire", points: [[60.96, 5.08], [71.12, 5.08]]},
    {id: "rl2", kind: "netlabel", x: 71.12, y: 5.08, text: "M1_OUT"},
    {id: "rw3", kind: "wire", points: [[20.32, 15.24], [40.64, 15.24]]}
  ];
  chA.items = [
    {id: "r1", kind: "part", def: "r3", ref: "R1", value: "10k", x: 20.32, y: 20.32, angle: 0},
    {id: "aw1", kind: "wire", points: [[15.24, 20.32], [10.16, 20.32]]},
    {id: "al1", kind: "netlabel", x: 10.16, y: 20.32, text: "LOCAL_NODE"},
    {id: "aw2", kind: "wire", points: [[25.4, 20.32], [30.48, 20.32]]},
    {id: "ap1", kind: "port", x: 30.48, y: 20.32, text: "OUT"},
    {id: "aw3", kind: "wire", points: [[20.32, 25.4], [20.32, 30.48]]},
    {id: "ap2", kind: "port", x: 20.32, y: 30.48, text: "P_A"}
  ];
  chB.items = [
    {id: "r2", kind: "part", def: "r3", ref: "R2", value: "10k", x: 20.32, y: 20.32, angle: 0},
    {id: "bw1", kind: "wire", points: [[15.24, 20.32], [10.16, 20.32]]},
    {id: "bl1", kind: "netlabel", x: 10.16, y: 20.32, text: "LOCAL_NODE"},
    {id: "bw2", kind: "wire", points: [[25.4, 20.32], [30.48, 20.32]]},
    {id: "bp1", kind: "port", x: 30.48, y: 20.32, text: "OUT"},
    {id: "bw3", kind: "wire", points: [[20.32, 25.4], [20.32, 30.48]]},
    {id: "bp2", kind: "port", x: 20.32, y: 30.48, text: "P_B"}
  ];
  p.documents = [root, chA, chB];
  for (const [label, files] of [
    ["eagle", eagleExport(p, {}).files],
    ["easyeda-standard", WaffleEasyEDAExport.export(p, {edition: "standard"}).files],
    ["easyeda-pro", WaffleEasyEDAExport.export(p, {edition: "pro"}).files]
  ]) {
    const re = importFiles(files).model;
    const nets = pinNetMap(re);
    assert.notEqual(nets.get("R1.1"), nets.get("R2.1"), label + ": distinct subsheet LOCAL_NODE nets must not short");
    assert.equal(nets.get("R1.2"), "M0_OUT", label + ": ChanA.OUT maps to root M0_OUT");
    assert.equal(nets.get("R2.2"), "M1_OUT", label + ": ChanB.OUT maps to root M1_OUT");
    assert.ok(nets.get("R1.3") && nets.get("R1.3") === nets.get("R2.3"), label + ": cross-sheet wired ports P_A <-> P_B stay connected");
  }
}

// ------------------------------------------------------------------ 22. EasyEDA Standard active-low ~{RESET} stays scalar & connected on schematic + PCB
{
  const p = A.project("ActiveLow"), s = A.sheet("schematic", "Sch"), b = A.sheet("pcb", "Board");
  p.documents = [s, b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  p.library.push({
    id: "r", name: "R", prefix: "R", value: "1k",
    symbol: {shapes: [], pins: [{number: "1", name: "1", x: -2.54, y: 0, electrical: 4}, {number: "2", name: "2", x: 2.54, y: 0, electrical: 4}]},
    footprint: {name: "R0603", shapes: [], pads: [
      {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top"},
      {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top"}
    ]}
  });
  s.items = [
    {id: "sr1", kind: "part", def: "r", ref: "R1", value: "1k", x: 10.16, y: 10.16, angle: 0},
    {id: "sr2", kind: "part", def: "r", ref: "R2", value: "1k", x: 30.48, y: 10.16, angle: 0},
    {id: "sw1", kind: "wire", points: [[12.7, 10.16], [17.78, 10.16]]},
    {id: "sl1", kind: "netlabel", x: 17.78, y: 10.16, text: "~{RESET}"},
    {id: "sw2", kind: "wire", points: [[27.94, 10.16], [22.86, 10.16]]},
    {id: "sl2", kind: "netlabel", x: 22.86, y: 10.16, text: "~{RESET}"}
  ];
  b.items = [
    {id: "br1", kind: "part", def: "r", ref: "R1", value: "1k", x: 5, y: 10, angle: 0, layer: "Top", pinNets: {2: "~{RESET}"}},
    {id: "br2", kind: "part", def: "r", ref: "R2", value: "1k", x: 15, y: 10, angle: 0, layer: "Top", pinNets: {1: "~{RESET}"}}
  ];
  const exp = WaffleEasyEDAExport.export(p, {edition: "standard"});
  const re = importFiles(exp.files).model;
  const schNets = pinNetMap(re);
  const r1Net = schNets.get("R1.2"), r2Net = schNets.get("R2.1");
  assert.ok(r1Net && r1Net === r2Net, "active-low ~{RESET} stays connected on schematic: " + [r1Net, r2Net]);
  assert.ok(!WaffleSchObjects.isBus(r1Net), "sanitized net is not misclassified as a bus group: " + r1Net);
  const rePcb = pcbOf(re);
  assert.equal(rePcb.items.find(i => i.ref === "R1").pinNets["2"], r1Net, "PCB R1.2 net matches schematic");
  assert.equal(rePcb.items.find(i => i.ref === "R2").pinNets["1"], r1Net, "PCB R2.1 net matches schematic");
}

// ------------------------------------------------------------------ 23. Multi-sheet multi-unit IC with per-sheet library defs in Eagle export & EasyEDA Standard import
{
  const p = A.project("MultiSheetIC"), s1 = A.sheet("schematic", "Sheet1"), s2 = A.sheet("schematic", "Sheet2"), b = A.sheet("pcb", "Board");
  p.documents = [s1, s2, b];
  b.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  const sym = {
    parts: 2,
    shapes: [
      {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54], [-2.54, -2.54]], closed: true, part: 1},
      {kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54], [-2.54, -2.54]], closed: true, part: 2}
    ],
    pins: [
      {number: "1", name: "A1", x: -5.08, y: 0, electrical: 0, orientation: "left", length: 2.54, part: 1},
      {number: "2", name: "Y1", x: 5.08, y: 0, electrical: 2, orientation: "right", length: 2.54, part: 1},
      {number: "3", name: "A2", x: -5.08, y: 0, electrical: 0, orientation: "left", length: 2.54, part: 2},
      {number: "4", name: "Y2", x: 5.08, y: 0, electrical: 2, orientation: "right", length: 2.54, part: 2}
    ]
  };
  const fp = {
    name: "SOIC4", shapes: [],
    pads: [1, 2, 3, 4].map(n => ({number: String(n), x: (n - 2.5) * 2, y: 0, w: 0.8, h: 1.2, drill: 0, shape: "rect", layer: "Top"}))
  };
  // Two distinct per-sheet library definitions (as KiCad multi-sheet import produces)
  p.library.push(
    {id: "defA", name: "DUAL_IC", prefix: "U", value: "DUAL_IC", symbol: JSON.parse(JSON.stringify(sym)), footprint: JSON.parse(JSON.stringify(fp)), footprintName: "SOIC4"},
    {id: "defB", name: "DUAL_IC", prefix: "U", value: "DUAL_IC", symbol: JSON.parse(JSON.stringify(sym)), footprint: JSON.parse(JSON.stringify(fp)), footprintName: "SOIC4"}
  );
  s1.items = [{id: "u1a", kind: "part", def: "defA", ref: "U1", value: "DUAL_IC", unit: 1, link: "l-U1", x: 10.16, y: 10.16, angle: 0}];
  s2.items = [{id: "u1b", kind: "part", def: "defB", ref: "U1", value: "DUAL_IC", unit: 2, link: "l-U1", x: 10.16, y: 10.16, angle: 0}];
  b.items = [{id: "bu1", kind: "part", def: "defA", ref: "U1", value: "DUAL_IC", link: "l-U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}}];

  // (1) Eagle export: single <part name="U1"/> (no U1_2)
  const eOut = eagleExport(p, {});
  const schText = eOut.files.find(f => f.name.endsWith(".sch")).text;
  const partNames = [...schText.matchAll(/<part name="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(partNames, ["U1"], "Eagle export merges per-sheet defs of U1 into one <part name='U1'>");
  const eRe = importFiles(eOut.files).model;
  const eSchParts = eRe.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part"));
  assert.deepEqual(eSchParts.map(i => [i.ref, i.unit]).sort((a, b) => a[1] - b[1]), [["U1", 1], ["U1", 2]], "Eagle re-import keeps U1 units 1 and 2");

  // (2) EasyEDA Standard export -> multi-file re-import: Sheet 1 unit 1 and Sheet 2 unit 2 both have ref='U1' and share one 2-unit def
  const stdOut = WaffleEasyEDAExport.export(p, {edition: "standard"});
  const stdRe = importFiles(stdOut.files).model;
  const stdParts = stdRe.documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part")).sort((a, b) => (a.unit || 0) - (b.unit || 0));
  assert.deepEqual(stdParts.map(i => [i.ref, i.unit, i.link]), [["U1", 1, "easyeda-U1"], ["U1", 2, "easyeda-U1"]], "EasyEDA Standard multi-sheet re-import links U1 unit 1 and unit 2");
  assert.equal(stdParts[0].def, stdParts[1].def, "EasyEDA Standard multi-sheet re-import merges both gates into one shared definition");
  assert.equal(defsOf(stdRe).get(stdParts[0].def).symbol.parts, 2, "merged EasyEDA Standard definition has 2 parts");
}

// ------------------------------------------------------------------ 24. EasyEDA svgPath() throws on relative and smooth Bezier reflection overflows
{
  for (const bad of [
    "M 1e308 0 l 1e308 0",
    "M 1e308 0 h 1e308",
    "M 0 1e308 v 1e308",
    "M 0 0 C -1e308 0 1e308 0 1e308 0 S 1e308 0 1e308 0",
    "M 0 0 Q -1e308 0 1e308 0 T 1e308 0"
  ]) {
    assert.throws(() => WaffleEasyEDAImport.svgPath(bad), /Invalid EasyEDA path/i, "svgPath rejects overflow: " + bad);
  }
}

console.log("PASS Eagle & EasyEDA Pass 2 systemic regression suite (all 24 test groups / 26 findings)");
