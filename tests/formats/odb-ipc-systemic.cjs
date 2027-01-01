"use strict";
// Systemic regression suite for ODB++ 8.1, IPC-2581 (Rev B/C), and IPC-D-356A.
// Covers profile notch cutouts, huge-radius arcs, sub-grid quantization, zero-area
// contours, surface winding, NPTH cadnet lands, clear-polarity FID exclusion,
// non-mirrored dual-side CMP/PKG transforms, non-copper/coincident pads, PKG PIN fhs,
// boundary angles/dielectric decimals, IPC-2581 multi-pad/duplicate-ref/pinless nets,
// XML control sanitization, custom Package pins, DNP BOM quantities, and IPC-D-356
// rigid-flex outer inner layers, dual backdrill, 307 LxxLyy spans, net ties, and custom pad bounds.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of [
  "uuid-v7", "model", "parts", "spatial", "net-intent", "signals", "net-ties",
  "altium-rules", "component-classes", "connectivity", "pcb-pours", "pcb-appearance",
  "pcb-draw", "zip", "vectorize", "pcb-text-rich", "pcb-text", "designator-place",
  "stackup", "impedance", "rules", "project-rules", "viastack", "board-shape",
  "board-shape-sources", "board-shape-editing", "rigid-flex", "polygon-pour",
  "drc-pours", "bom", "netlist", "variants", "fab-outputs", "board-edit", "panel",
  "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "ipc2581", "ipc356"
]) require(appFile(name + ".js"));

const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
const R = isNode ? require("../support/odb-read.cjs") : null;
const G = globalThis, A = G.Waffle, S = G.WaffleBoardShape, F = G.WaffleFabOutputs;
const ODB = G.WaffleODB, X = G.WaffleIPC2581, I356 = G.WaffleIPC356;
const date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

function buildODB(project, boardId, options = {}) {
  const data = G.WaffleODBData;
  let captured = null;
  G.WaffleODBData = {
    ...data,
    electrical(...args) {
      const writer = data.electrical(...args);
      return {
        ...writer,
        write(out, root) {
          const stats = writer.write(out, root);
          captured = out;
          return stats;
        }
      };
    }
  };
  let built;
  try {
    built = ODB.build(project, boardId, {date, origin: "absolute", ...options});
  } finally {
    G.WaffleODBData = data;
  }
  if (R) {
    const parsed = R.read(built.bytes);
    return {...built, files: captured, parsed};
  }
  return {...built, files: captured, parsed: null};
}

function makeBoard(name, w = 30, h = 20, layers = null) {
  const project = A.project(name, []);
  const board = project.documents.find(d => d.kind === "pcb");
  board.outline = [[0, 0], [w, 0], [w, h], [0, h]];
  if (layers) board.stackup = {version: 1, layers};
  return {project, board};
}

const allXml = (node, name, out = []) => {
  if (!node) return out;
  if (node.name === name) out.push(node);
  for (const c of node.children || []) allXml(c, name, out);
  return out;
};
const childXml = (node, name) => (node?.children || []).find(c => c.name === name);

// Strict ODB++ 8.1 surface contour winding verifier (Y-up shoelace area):
// OB ... I must be CW (area < 0), OB ... H must be CCW (area > 0).
function assertStrictOdbWinding(text, label) {
  const rows = String(text || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let kind = null, pts = null, checked = 0;
  const arcPts = (p0, p1, c, rot) => {
    const r1 = Math.hypot(p0[0] - c[0], p0[1] - c[1]), r2 = Math.hypot(p1[0] - c[0], p1[1] - c[1]);
    const a = Math.atan2(p0[1] - c[1], p0[0] - c[0]), b = Math.atan2(p1[1] - c[1], p1[0] - c[0]);
    const dir = rot === "Y" ? -1 : 1;
    const same = p0[0] === p1[0] && p0[1] === p1[1];
    const sw = same ? 2 * Math.PI : ((dir * (b - a)) + 2 * Math.PI) % (2 * Math.PI);
    const steps = Math.max(8, Math.ceil(sw / 0.1));
    const out = [];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, rad = r1 + (r2 - r1) * t, ang = a + dir * sw * t;
      out.push([c[0] + rad * Math.cos(ang), c[1] + rad * Math.sin(ang)]);
    }
    return out;
  };
  for (const row of rows) {
    const [op, ...args] = row.split(";")[0].trim().split(/\s+/);
    if (op === "OB") {
      kind = args[2];
      pts = [[Number(args[0]), Number(args[1])]];
    } else if (op === "OS" && pts) {
      pts.push([Number(args[0]), Number(args[1])]);
    } else if (op === "OC" && pts) {
      const end = [Number(args[0]), Number(args[1])], ctr = [Number(args[2]), Number(args[3])];
      pts.push(...arcPts(pts[pts.length - 1], end, ctr, args[4]));
    } else if (op === "OE" && pts) {
      let twice = 0;
      for (let i = 1; i < pts.length; i++) twice += pts[i - 1][0] * pts[i][1] - pts[i][0] * pts[i - 1][1];
      assert.ok(Math.abs(twice) > 1e-12, label + ": contour has zero area");
      if (kind === "I") assert.ok(twice < 0, label + ": island OB I must be CW (area < 0), got " + twice);
      else assert.ok(twice > 0, label + ": hole OB H must be CCW (area > 0), got " + twice);
      checked++;
      kind = null;
      pts = null;
    }
  }
  return checked;
}

// =============================================================================
// 1. ODB++ notched board outline with redundant cutouts inside concave notch
// =============================================================================
{
  const {project, board} = makeBoard("NotchedCutoutODB", 30, 20);
  // Board outline with an L-shaped notch on the top-right [20..30, 0..8] and an indented pocket on left [0..4, 6..14].
  const outline = [[0, 0], [20, 0], [20, 8], [30, 8], [30, 20], [0, 20], [0, 14], [4, 14], [4, 6], [0, 6]];
  const poly = pts => S.polySegments(pts, true);
  board.outline = outline;
  board.boardShape = S.normalize({
    version: 1,
    contour: poly(outline),
    cutouts: [
      poly([[22, 1], [28, 1], [28, 6], [22, 6]]),     // wholly inside L-shaped exterior notch
      poly([[0, 7], [4, 7], [4, 13], [0, 13]]),       // flush inside left indented notch (0 interior overlap)
      poly([[10, 10], [14, 10], [14, 14], [10, 14]])  // genuine interior cutout
    ],
    sig: S.signature(outline)
  });
  const res = buildODB(project, board.id);
  assert.equal(res.stats.steps.pcb.droppedCutouts, 2, "two redundant exterior-notch cutouts dropped from step profile");
  assert.ok(res.warnings.some(w => /outside the board outline.*omitted from the ODB\+\+ step profile/.test(w)), "non-fatal warning recorded");
  const profile = res.files.get("steps/pcb/profile");
  assert.equal((profile.match(/^OB .* I$/gm) || []).length, 1);
  assert.equal((profile.match(/^OB .* H$/gm) || []).length, 1, "genuine interior cutout retained as H");
  assertStrictOdbWinding(profile, "notched profile");

  // Control: genuinely stray cutout outside a convex rectangle STILL throws.
  const {project: cp, board: cb} = makeBoard("StrayCutoutODB", 20, 12);
  cb.boardShape = S.normalize({
    version: 1,
    contour: poly(cb.outline),
    cutouts: [poly([[25, 2], [28, 2], [28, 6], [25, 6]])],
    sig: S.signature(cb.outline)
  });
  assert.throws(() => ODB.build(cp, cb.id, {date}), /An ODB\+\+ profile cutout must be inside the board outline/);
}

// =============================================================================
// 2. ODB++ huge-radius / ultra-shallow arcs (center beyond +-2450 mm)
// =============================================================================
{
  const {project, board} = makeBoard("HugeRadiusArcsODB", 20, 20);
  // Shallow silkscreen arc: radius 4000 mm, center at (10, 4005), chord inside [8..12, 5].
  const r1 = 4000, c1 = [10, 4005], half1 = Math.asin(2 / r1) * 180 / Math.PI;
  const silkArc = {kind: "arc", c: c1, r: r1, start: 90 - half1, end: 90 + half1, ccw: true};
  board.items.push({
    id: "g-silk-arc", kind: "graphic", layer: "Silk", width: 0.15, fill: false, closed: false,
    points: [A.arcPoint(silkArc, silkArc.start), A.arcPoint(silkArc, silkArc.end)],
    arc: silkArc
  });
  // Near-collinear copper track arc with radius 3.2e6 mm (center at [10, -3199994]).
  const r2 = 3.2e6, c2 = [10, 6 - r2], half2 = Math.asin(8 / r2) * 180 / Math.PI;
  const cuArc = {kind: "arc", c: c2, r: r2, start: -90 + half2, end: -90 - half2, ccw: false};
  board.items.push({
    id: "t-shallow", kind: "track", layer: "Top", width: 0.2, net: "SIG",
    points: [A.arcPoint(cuArc, cuArc.start), A.arcPoint(cuArc, cuArc.end)],
    arc: cuArc
  });
  // Filled region whose top edge is a huge-radius shallow arc.
  const regContour = [
    S.line([4, 15], [16, 15]),
    S.line([16, 15], [16, 10]),
    {kind: "arc", c: [10, 4010], r: 4000, start: 90 - Math.asin(6 / 4000) * 180 / Math.PI, end: 90 + Math.asin(6 / 4000) * 180 / Math.PI, ccw: true},
    S.line([4, 10], [4, 15])
  ];
  const regPts = S.flattenContour(regContour);
  board.items.push({
    id: "r-shallow", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, net: "SIG",
    points: regPts,
    regionShape: {version: 1, contour: regContour, cutouts: [], sig: S.signature(regPts)}
  });
  const res = buildODB(project, board.id);
  const silk = res.files.get("steps/pcb/layers/silk_top/features");
  const top = res.files.get("steps/pcb/layers/top/features");
  assert.ok(/^L /m.test(silk), "huge-radius silkscreen arc linearized into L records");
  assert.ok(!/^A /m.test(silk), "huge-radius silkscreen arc emits no out-of-range A record");
  assert.ok(/^L /m.test(top), "huge-radius copper track arc linearized into L records");
  assert.ok(!/^A /m.test(top), "huge-radius copper track arc emits no out-of-range A record");
  assertStrictOdbWinding(top, "huge-radius region");
}

// =============================================================================
// 3. ODB++ cadnet/netlist preserves NPTH copper lands & blind-pad unreached layers
// =============================================================================
{
  const {project, board} = makeBoard("NPTHCadnetODB", 30, 20, G.WaffleStackup.preset("4").layers);
  board.items.push(
    {id: "npth1", kind: "pad", layer: "Multi", x: 10, y: 10, w: 5, h: 5, drill: 3.2, shape: "circle", plated: false, net: "GND"},
    {id: "smd1", kind: "pad", layer: "Top", x: 20, y: 10, w: 1.2, h: 1.2, shape: "rect", net: "GND"},
    {id: "blind1", kind: "pad", layer: "Multi", x: 15, y: 15, w: 1.4, h: 1.4, drill: 0.5, shape: "circle", plated: true, fromLayer: "Top", toLayer: "Inner 1", net: "VCC"}
  );
  const res = buildODB(project, board.id);
  const cadRows = res.files.get("steps/pcb/netlists/cadnet/netlist").trimEnd().split("\n");
  const netTable = new Map(cadRows.filter(r => r.startsWith("$")).map(r => r.slice(1).split(" ")));
  const pts = cadRows.slice(cadRows.indexOf("# Netlist points") + 1).map(r => {
    const [net, rad, x, y, side, end, exp] = r.split(" ");
    return {net: netTable.get(net), rad: Number(rad), x: Number(x), y: Number(y), side, end, exp};
  });
  const npthPts = pts.filter(p => Math.abs(p.x - 10) < 1e-4 && Math.abs(p.y + 10) < 1e-4);
  assert.ok(npthPts.some(p => p.net === "GND" && p.side === "T"), "NPTH Top copper land preserved in cadnet");
  assert.ok(npthPts.some(p => p.net === "GND" && p.side === "D"), "NPTH Bottom copper land preserved in cadnet");
  assert.ok(pts.some(p => p.net === "GND" && Math.abs(p.x - 20) < 1e-4 && p.side === "T"), "SMD pad present");
  const blindPts = pts.filter(p => Math.abs(p.x - 15) < 1e-4 && Math.abs(p.y + 15) < 1e-4);
  assert.equal(blindPts.length, 1, "blind plated pad emits single T barrel contact without duplicating spanned Top/Inner 1 surface pads");
  assert.equal(blindPts[0].side, "T");
  assert.equal(blindPts[0].net, "VCC");
}

// =============================================================================
// 4. ODB++ sub-grid aperture quantization guard (no r0, rect...x0, ...xc0)
// =============================================================================
{
  const {project, board} = makeBoard("SubGridODB", 20, 20);
  board.items.push(
    {id: "p-thin", kind: "pad", layer: "Top", x: 4, y: 4, w: 0.51, h: 0.000002, shape: "rect", net: "N1"},
    {id: "p-rr-tiny", kind: "pad", layer: "Top", x: 8, y: 4, w: 1.0, h: 1.0, shape: "roundrect", roundrectRadiusRatio: 1e-8, net: "N1"},
    {id: "p-rr-full", kind: "pad", layer: "Top", x: 12, y: 4, w: 1.0, h: 1.0, shape: "roundrect", roundrectRadiusRatio: 0.4999999, net: "N1"},
    {id: "p-oct-tiny", kind: "pad", layer: "Top", x: 16, y: 4, w: 0.00004, h: 0.00004, shape: "octagon", net: "N1"},
    {id: "t-tiny", kind: "track", layer: "Top", width: 0.00001, net: "N1", points: [[2, 10], [18, 10]]},
    {id: "p-ok", kind: "pad", layer: "Top", x: 10, y: 15, w: 1.2, h: 0.8, shape: "rect", net: "N1"}
  );
  const res = buildODB(project, board.id, {units: "in"});
  for (const [filePath, content] of res.files) {
    if (!filePath.endsWith("/features")) continue;
    for (const line of String(content).split("\n")) {
      if (!line.startsWith("$")) continue;
      assert.doesNotMatch(line, /^\$\d+\s+(?:r0|s0|rect[^\s]*x0(?:\s|$)|rect0x|oval[^\s]*x0(?:\s|$)|oval0x|[^\s]*x[rc]0(?:\s|$))/,
        "Illegal zero-sized ODB++ symbol in " + filePath + ": " + line);
    }
  }
}

// =============================================================================
// 5. ODB++ zero-area surface contours dropped (no 'Empty feature polygon')
// =============================================================================
{
  const {project, board} = makeBoard("ZeroAreaODB", 20, 20);
  board.items.push(
    {id: "bowtie", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, net: "GND",
      points: [[5, 5], [10, 5], [5, 10], [10, 10]]},
    {id: "ok-pad", kind: "pad", layer: "Top", x: 15, y: 15, w: 1, h: 1, shape: "rect", net: "GND"}
  );
  const res = buildODB(project, board.id);
  const top = res.files.get("steps/pcb/layers/top/features");
  assert.ok(!/^S /m.test(top), "zero-area bowtie graphic emits no empty surface record");
}

// =============================================================================
// 6. ODB++ clear-polarity ('N') copper cutouts/strokes excluded from eda/data FID C
// =============================================================================
{
  const {project, board} = makeBoard("ClearPolarityEdaODB", 25, 20);
  project.library.push({
    id: "fp-clear", name: "FP_CLEAR", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "FP_CLEAR",
      pads: [{number: "1", x: -4, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}],
      shapes: [
        {kind: "path", layer: "Top", fill: true, closed: true, width: 0, points: [[0, -3], [6, -3], [6, 3], [0, 3]]},
        {kind: "path", layer: "Top", fill: true, closed: true, width: 0, polarity: "clear", points: [[1, -1], [3, -1], [3, 1], [1, 1]]},
        {kind: "path", layer: "Top", fill: false, closed: false, width: 0.25, polarity: "clear", points: [[4, -2], [5, 2]]}
      ]
    }
  });
  board.items.push({id: "u1", kind: "part", def: "fp-clear", ref: "U1", value: "V", x: 10, y: 10, layer: "Top", pinNets: {"1": "SIG"}});
  const res = buildODB(project, board.id);
  const eda = res.files.get("steps/pcb/eda/data").trimEnd().split("\n");
  const lyrNames = eda.find(r => r.startsWith("LYR ")).split(" ").slice(1);
  const topIdx = lyrNames.indexOf("top");
  const topLines = res.files.get("steps/pcb/layers/top/features").trimEnd().split("\n");
  // Parse feature records in order from top/features to know each feature index's polarity.
  const polarities = [];
  for (let i = 0; i < topLines.length; i++) {
    const r = topLines[i];
    if (/^[PLA] /.test(r)) {
      const toks = r.split(";")[0].split(/\s+/);
      polarities.push(r[0] === "P" ? toks[4] : r[0] === "L" ? toks[6] : toks[8]);
    } else if (r.startsWith("S ")) {
      polarities.push(r.split(/\s+/)[1]);
      while (i < topLines.length && topLines[i] !== "SE") i++;
    }
  }
  assert.ok(polarities.includes("N"), "clear-polarity features exist on top layer");
  for (const row of eda) {
    if (!row.startsWith("FID C ")) continue;
    const [, , layerNum, featIdx] = row.split(" ");
    if (Number(layerNum) === topIdx) {
      assert.equal(polarities[Number(featIdx)], "P", "FID C must never point to negative-polarity clear feature #" + featIdx);
    }
  }
}

// =============================================================================
// 7. Non-mirrored asymmetric definition placed on BOTH Top and Bottom (ODB++ & IPC-2581)
// =============================================================================
{
  const {project, board} = makeBoard("AsymBothSides", 40, 20);
  project.library.push({
    id: "asym-th", name: "ASYM_TH", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
    footprint: {
      name: "ASYM_TH",
      pads: [
        {number: "1", x: -2, y: -1, w: 1.4, h: 1.4, drill: 0.8, shape: "rect", layer: "Multi"},
        {number: "2", x: 3, y: -1, w: 1.4, h: 1.4, drill: 0.8, shape: "circle", layer: "Multi"}
      ],
      shapes: []
    }
  }, {
    id: "sym-smd", name: "SYM_SMD", prefix: "R",
    symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
    footprint: {
      name: "SYM_SMD",
      pads: [
        {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
        {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}
      ],
      shapes: []
    }
  });
  board.items.push(
    {id: "u1", kind: "part", def: "asym-th", ref: "U1", value: "T", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "N1", "2": "N2"}},
    {id: "u2", kind: "part", def: "asym-th", ref: "U2", value: "B", x: 25, y: 10, angle: 0, layer: "Bottom", pinNets: {"1": "N1", "2": "N2"}},
    {id: "r1", kind: "part", def: "sym-smd", ref: "R1", value: "10k", x: 10, y: 16, angle: 0, layer: "Top", pinNets: {"1": "N1", "2": "N2"}},
    {id: "r2", kind: "part", def: "sym-smd", ref: "R2", value: "10k", x: 25, y: 16, angle: 0, layer: "Bottom", pinNets: {"1": "N1", "2": "N2"}}
  );

  // ODB++: CMP transform (rotate CW then mirror X if M) applied to PKG PIN 1 must match TOP & copper.
  const odbRes = buildODB(project, board.id);
  const edaRows = odbRes.files.get("steps/pcb/eda/data").trimEnd().split("\n");
  const pkgs = [];
  for (const r of edaRows) {
    if (r.startsWith("PKG ")) pkgs.push({name: r.split(" ")[1], pins: []});
    else if (r.startsWith("PIN ")) {
      const a = r.split(" ");
      pkgs.at(-1).pins.push({name: a[1], x: Number(a[3]), y: Number(a[4]), fhs: Number(a[5])});
    }
  }
  // Symmetric SYM_SMD shares 1 package; asymmetric ASYM_TH gets 2 packages (Top vs Bottom).
  assert.equal(pkgs.filter(p => p.name.startsWith("SYM_SMD")).length, 1, "symmetric footprint shares one PKG across Top/Bottom");
  assert.equal(pkgs.filter(p => p.name.startsWith("ASYM_TH")).length, 2, "asymmetric non-mirrored footprint uses distinct Top/Bottom PKGs");

  const botRows = odbRes.files.get("steps/pcb/layers/comp_+_bot/components").trimEnd().split("\n");
  const u2Idx = botRows.findIndex(r => /^CMP .* U2 /.test(r));
  const [, pkgNum, cx, cy, rotDeg, mir] = botRows[u2Idx].split(" ");
  const u2Top1 = botRows.slice(u2Idx + 1).find(r => r.startsWith("TOP 0 ")).split(" ");
  const pin1 = pkgs[Number(pkgNum)].pins[0];
  const rad = -Number(rotDeg) * Math.PI / 180, k = mir === "M" ? -1 : 1;
  const tx = Number(cx) + k * (pin1.x * Math.cos(rad) - pin1.y * Math.sin(rad));
  const ty = Number(cy) + (pin1.x * Math.sin(rad) + pin1.y * Math.cos(rad));
  assert.ok(Math.abs(tx - Number(u2Top1[2])) < 1e-4 && Math.abs(ty - Number(u2Top1[3])) < 1e-4,
    `ODB++ U2 CMP+PKG PIN 1 (${tx},${ty}) must match TOP (${u2Top1[2]},${u2Top1[3]})`);
  assert.ok(Math.abs(tx - 23) < 1e-4 && Math.abs(ty - (-9)) < 1e-4, "U2 PIN 1 lands at (23, -9), not Y-flipped (23, -11)");

  // IPC-2581: Component Xform applied to Package Pin 1 must also match copper Pad location (23, -9).
  const ipcRes = X.build(project, board, {date, origin: "absolute"});
  assert.deepEqual(X.check(ipcRes.content).errors, []);
  const t = X.parse(ipcRes.content);
  const pkgMap = new Map(allXml(t, "Package").map(p => [p.attrs.name, allXml(p, "Pin")]));
  const u2Comp = allXml(t, "Component").find(c => c.attrs.refDes === "U2");
  const u2Pin1 = pkgMap.get(u2Comp.attrs.packageRef).find(p => p.attrs.number === "1");
  const pLoc = childXml(u2Pin1, "Location").attrs, cLoc = childXml(u2Comp, "Location").attrs;
  const xf = childXml(u2Comp, "Xform")?.attrs || {};
  const iRad = Number(xf.rotation || 0) * Math.PI / 180, ik = xf.mirror === "true" ? -1 : 1;
  const ix = Number(cLoc.x) + ik * (Number(pLoc.x) * Math.cos(iRad) - Number(pLoc.y) * Math.sin(iRad));
  const iy = Number(cLoc.y) + (Number(pLoc.x) * Math.sin(iRad) + Number(pLoc.y) * Math.cos(iRad));
  assert.ok(Math.abs(ix - 23) < 1e-4 && Math.abs(iy - (-9)) < 1e-4,
    `IPC-2581 U2 Component+Package Pin 1 (${ix},${iy}) must match copper (23,-9)`);
}

// =============================================================================
// 8. ODB++ 8.1 strict contour winding across pours, regions, custom symbols & PKG PIN CT
// =============================================================================
{
  const {project, board} = makeBoard("WindingODB", 30, 20);
  // Custom-polygon pad whose Y-down vertices are CW (and another CCW).
  project.library.push({
    id: "fp-poly", name: "FP_POLY", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
    footprint: {
      name: "FP_POLY",
      pads: [
        {number: "1", x: 0, y: 0, w: 2, h: 2, shape: "custom", layer: "Top",
          poly: [[-1, -1], [-1, 1], [1, 1], [1, 0], [0, 0], [0, -1]]},
        {number: "2", x: 4, y: 0, w: 2, h: 2, shape: "custom", layer: "Top",
          poly: [[-1, -1], [0, -1], [0, 0], [1, 0], [1, 1], [-1, 1]]}
      ],
      shapes: []
    }
  });
  board.items.push(
    {id: "u1", kind: "part", def: "fp-poly", ref: "U1", value: "L", x: 8, y: 10, layer: "Top", pinNets: {"1": "SIG", "2": "GND"}},
    {id: "p-void", kind: "pad", layer: "Top", x: 20, y: 10, w: 2, h: 2, shape: "rect", net: "OTHER"},
    {id: "poly-pour", kind: "polygon", layer: "Top", net: "GND", clearance: 0.3,
      points: [[15, 3], [27, 3], [27, 17], [15, 17]]},
    // Filled graphic region in both Y-down CW and CCW winding with a hole.
    {id: "reg-ccw", kind: "graphic", layer: "Silk", fill: true, closed: true, width: 0,
      points: [[2, 2], [2, 6], [6, 6], [6, 2]]}
  );
  G.WafflePolygonPour.apply(board, new Map(project.library.map(d => [d.id, d])), {project, reuse: false});
  const res = buildODB(project, board.id);
  let totalChecked = 0;
  for (const [filePath, content] of res.files) {
    if (filePath.endsWith("/features") || filePath.endsWith("/profile") || filePath.endsWith("/eda/data")) {
      totalChecked += assertStrictOdbWinding(content, filePath);
    }
  }
  assert.ok(totalChecked >= 5, "verified winding on >= 5 ODB++ surface contours (got " + totalChecked + ")");
}

// =============================================================================
// 9. ODB++ non-copper pads excluded from PKG/TOP/SNT TOP; coincident dual-sided pads bind own FIDs
// =============================================================================
{
  const {project, board} = makeBoard("NonCuAndCoincidentODB", 30, 20);
  project.library.push(
    {
      id: "r-with-paste", name: "R_PASTE", prefix: "R",
      symbol: {pins: [{number: "1", name: "1", x: -2.54, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
      footprint: {
        name: "R_PASTE",
        pads: [
          {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
          {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
          {number: "", x: -1, y: 0, w: 0.7, h: 0.7, shape: "rect", layer: "Top paste"},
          {number: "", x: 1, y: 0, w: 0.7, h: 0.7, shape: "rect", layer: "Top paste"},
          {number: "", x: 0, y: 2, w: 1.2, h: 1.2, drill: 1.2, shape: "circle", layer: "Multi", plated: false}
        ],
        shapes: []
      }
    },
    {
      id: "edge-conn", name: "EDGE_CONN", prefix: "J",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {
        name: "EDGE_CONN",
        pads: [
          {number: "1", x: 0, y: 0, w: 1.0, h: 3.0, shape: "rect", layer: "Top"},
          {number: "1", x: 0, y: 0, w: 1.0, h: 3.0, shape: "rect", layer: "Bottom"}
        ],
        shapes: []
      }
    }
  );
  board.items.push(
    {id: "r1", kind: "part", def: "r-with-paste", ref: "R1", value: "10k", x: 8, y: 10, layer: "Top", pinNets: {"1": "A", "2": "B"}},
    {id: "j1", kind: "part", def: "edge-conn", ref: "J1", value: "EDGE", x: 20, y: 10, layer: "Top", pinNets: {"1": "SIG"}}
  );
  const res = buildODB(project, board.id);
  const eda = res.files.get("steps/pcb/eda/data").trimEnd().split("\n");
  const lyrNames = eda.find(r => r.startsWith("LYR ")).split(" ").slice(1);
  const topLayerIdx = lyrNames.indexOf("top"), botLayerIdx = lyrNames.indexOf("bottom");

  // Parse PKG blocks
  const pkgs = new Map();
  let curPkg = null;
  for (const r of eda) {
    if (r.startsWith("PKG ")) { curPkg = r.split(" ")[1]; pkgs.set(curPkg, []); }
    else if (r.startsWith("PIN ") && curPkg) pkgs.get(curPkg).push(r);
  }
  assert.equal(pkgs.get("R_PASTE").length, 2, "paste-only pads and landless NPTH pegs do not emit phantom PKG PINs");
  assert.equal(pkgs.get("EDGE_CONN").length, 2, "edge connector retains Top and Bottom pins");

  // Verify every SNT TOP subnet has >= 1 FID C, and J1's two coincident pins bind Top and Bottom separately!
  const sntTops = [];
  for (let i = 0; i < eda.length; i++) {
    if (eda[i].startsWith("SNT TOP ")) {
      const refs = [];
      for (let j = i + 1; j < eda.length && eda[j].startsWith("FID "); j++) refs.push(eda[j]);
      sntTops.push({header: eda[i], refs});
    }
  }
  assert.equal(sntTops.length, 4, "2 pins on R1 + 2 pins on J1 = 4 SNT TOP subnets");
  for (const s of sntTops) assert.ok(s.refs.length > 0, "no empty SNT TOP subnet: " + s.header);
  const j1Pin0 = sntTops.find(s => s.header === "SNT TOP T 1 0");
  const j1Pin1 = sntTops.find(s => s.header === "SNT TOP T 1 1");
  assert.equal(j1Pin0.refs.length, 1);
  assert.equal(j1Pin1.refs.length, 1);
  assert.equal(Number(j1Pin0.refs[0].split(" ")[2]), topLayerIdx, "J1 pin 0 bound to Top copper");
  assert.equal(Number(j1Pin1.refs[0].split(" ")[2]), botLayerIdx, "J1 pin 1 bound to Bottom copper");
}

// =============================================================================
// 10. ODB++ PKG PIN finished hole size (fhs) & boundary angles & dielectric decimals
// =============================================================================
{
  const {project, board} = makeBoard("FhsAngleDecimalODB", 25, 20, G.WaffleStackup.preset("2").layers);
  const core = board.stackup.layers.find(l => l.type === "Dielectric");
  core.dk = 4.25;
  core.df = 1e-7;
  project.library.push({
    id: "th-1", name: "TH_1", prefix: "J",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}, {number: "2", name: "2", x: 2.54, y: 0}], shapes: []},
    footprint: {
      name: "TH_1",
      pads: [
        {number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8, shape: "circle", layer: "Multi"},
        {number: "2", x: 2.54, y: 0, w: 1.0, h: 1.0, drill: 0, shape: "rect", layer: "Top"}
      ],
      shapes: []
    }
  });
  board.items.push(
    {id: "j1", kind: "part", def: "th-1", ref: "J1", value: "HDR", x: 10, y: 10, angle: -1e-7, layer: "Top", pinNets: {"1": "N1", "2": "N2"}},
    {id: "p-ang1", kind: "pad", layer: "Top", x: 18, y: 6, w: 1.2, h: 0.6, shape: "rect", angle: -1e-7, net: "N1"},
    {id: "p-ang2", kind: "pad", layer: "Top", x: 18, y: 12, w: 1.2, h: 0.6, shape: "rect", angle: 359.9999999, net: "N2"}
  );
  const mmRes = buildODB(project, board.id, {units: "mm"});
  const inRes = buildODB(project, board.id, {units: "in"});

  const mmPins = mmRes.files.get("steps/pcb/eda/data").split("\n").filter(r => r.startsWith("PIN "));
  assert.equal(mmPins[0].split(" ")[5], "0.8", "TH pin fhs is 0.8 mm");
  assert.equal(mmPins[1].split(" ")[5], "0", "SMD pin fhs is 0");
  const inPins = inRes.files.get("steps/pcb/eda/data").split("\n").filter(r => r.startsWith("PIN "));
  assert.equal(inPins[0].split(" ")[5], "0.031496", "TH pin fhs is 0.031496 in");

  // No angle rounds to 360 in features or components.
  const topFeat = mmRes.files.get("steps/pcb/layers/top/features");
  assert.doesNotMatch(topFeat, /^P .* 8 360\b/m, "pad boundary angle wraps to 0, never 360");
  const topComp = mmRes.files.get("steps/pcb/layers/comp_+_top/components");
  assert.doesNotMatch(topComp, /^(?:CMP|TOP) (?:\S+ ){3}360 /m, "component/toeprint boundary angle wraps to 0, never 360");

  // Dielectric attrlist uses fixed decimal without scientific notation.
  const matAttr = [...mmRes.files.entries()].find(([k]) => /layers\/material_\d+\/attrlist$/.test(k))?.[1] || "";
  assert.match(matAttr, /^\.dielectric_constant=4\.25$/m);
  assert.match(matAttr, /^\.loss_tangent=0\.0000001$/m, "small df formatted without scientific notation");
  assert.doesNotMatch(matAttr, /e-/i);
}

// =============================================================================
// 11. IPC-2581 multi-pad pins, duplicate/blank refs, sub-grid dims, XML control chars,
//     custom/roundrect Package pins, pinless LogicalNets, and DNP BOM quantities
// =============================================================================
{
  // 11a. Multi-pad MOSFET 'S' + custom polygon & roundrect Package pins + duplicate closing vertex
  const {project, board} = makeBoard("IPC2581MultiPadAndCustom", 40, 25);
  project.library.push(
    {
      id: "mosfet-multi", name: "MOSFET_M", prefix: "Q",
      symbol: {pins: [{number: "S", name: "S", x: 0, y: 0}, {number: "G", name: "G", x: 0, y: 2.54}, {number: "D", name: "D", x: 5.08, y: 0}], shapes: []},
      footprint: {
        name: "MOSFET_M",
        pads: [
          {number: "S", x: -2, y: -1, w: 0.8, h: 0.6, shape: "rect", layer: "Top"},
          {number: "S", x: -2, y: 0, w: 0.8, h: 0.6, shape: "rect", layer: "Top"},
          {number: "S", x: -2, y: 1, w: 0.8, h: 0.6, shape: "rect", layer: "Top"},
          {number: "G", x: 2, y: -1, w: 0.8, h: 0.6, shape: "roundrect", roundrectRadiusRatio: 0.25, layer: "Top"},
          // Closed L-shaped custom polygon repeating the first vertex at the end
          {number: "D", x: 2, y: 1, w: 0.4, h: 0.4, shape: "custom", layer: "Top",
            poly: [[-1, -1], [1, -1], [1, 0], [0, 0], [0, 1], [-1, 1], [-1, -1]]}
        ],
        shapes: []
      }
    },
    {
      id: "r-dup-2", name: "R2", prefix: "R",
      symbol: {pins: [], shapes: []},
      footprint: {name: "R2", pads: [{number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}, {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}], shapes: []}
    },
    {
      id: "q-dup-4", name: "Q4", prefix: "R",
      symbol: {pins: [], shapes: []},
      footprint: {name: "Q4", pads: [
        {number: "A", x: -1, y: -1, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
        {number: "B", x: 1, y: -1, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
        {number: "C", x: -1, y: 1, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
        {number: "D", x: 1, y: 1, w: 0.6, h: 0.6, shape: "rect", layer: "Top"}
      ], shapes: []}
    }
  );
  board.items.push(
    {id: "q1", kind: "part", def: "mosfet-multi", ref: "Q1", value: "NMOS", x: 8, y: 8, layer: "Top", pinNets: {S: "GND", G: "GATE", D: "DRAIN"}},
    // Duplicate designator 'R1' (different footprints/pin numbering)
    {id: "r1a", kind: "part", def: "r-dup-2", ref: "R1", value: "10k", x: 20, y: 6, layer: "Top", pinNets: {"1": "GND", "2": "GATE"}},
    {id: "r1b", kind: "part", def: "q-dup-4", ref: "R1", value: "4P", x: 30, y: 6, layer: "Top", pinNets: {A: "GND", B: "GATE", C: "DRAIN", D: "AUX"}},
    // Two blank-ref components (renamed UNNAMED and UNNAMED_2)
    {id: "b1", kind: "part", def: "r-dup-2", ref: "", value: "10k", x: 20, y: 16, layer: "Top", pinNets: {"1": "GND", "2": "AUX"}},
    {id: "b2", kind: "part", def: "r-dup-2", ref: "", value: "10k", x: 30, y: 16, layer: "Top", pinNets: {"1": "GATE", "2": "DRAIN"}, dnp: true}
  );
  const res = X.build(project, board, {date, origin: "absolute"});
  const chk = X.check(res.content);
  assert.deepEqual(chk.errors, [], "IPC-2581 check errors: " + chk.errors.join("; "));
  const t = X.parse(res.content);

  // Multi-pad MOSFET 'S': LogicalNet GND lists S, S', S'' AND copper Pads emit distinct PinRefs S, S', S''.
  const mosPkg = allXml(t, "Package").find(p => p.attrs.name === "MOSFET_M");
  const mosPins = allXml(mosPkg, "Pin");
  assert.deepEqual(mosPins.map(p => p.attrs.number), ["S", "S'", "S''", "G", "D"]);
  const gPinRef = childXml(mosPins.find(p => p.attrs.number === "G"), "StandardPrimitiveRef").attrs.id;
  const dPinRef = childXml(mosPins.find(p => p.attrs.number === "D"), "StandardPrimitiveRef").attrs.id;
  assert.match(gPinRef, /^RECTROUND_/, "Package Pin preserves RectRound shape");
  assert.match(dPinRef, /^CONTOUR_/, "Package Pin preserves custom Contour shape");

  // Custom Contour entry must not duplicate closing vertex.
  const contourEntry = allXml(t, "EntryStandard").find(e => e.attrs.id === dPinRef);
  const polySteps = allXml(contourEntry, "Polygon")[0].children;
  for (let i = 1; i < polySteps.length; i++) {
    assert.ok(polySteps[i].attrs.x !== polySteps[i - 1].attrs.x || polySteps[i].attrs.y !== polySteps[i - 1].attrs.y,
      "custom Contour has no consecutive duplicate vertices at step " + i);
  }
  assert.equal(polySteps.length, 7, "6-vertex L-polygon = PolyBegin + 6 PolyStepSegments (no redundant 7th closing segment)");

  const gndNet = allXml(t, "LogicalNet").find(n => n.attrs.name === "GND");
  const q1GndPins = allXml(gndNet, "PinRef").filter(p => p.attrs.componentRef === "Q1").map(p => p.attrs.pin);
  assert.deepEqual(q1GndPins, ["S", "S'", "S''"], "LogicalNet GND includes all 3 multi-pad Source pins");

  const topFeat = allXml(t, "LayerFeature").find(l => l.attrs.layerRef === "TOP");
  const topPinRefs = allXml(topFeat, "Pad").map(p => childXml(p, "PinRef")?.attrs).filter(Boolean);
  assert.deepEqual(topPinRefs.filter(p => p.componentRef === "Q1" && p.pin.startsWith("S")).map(p => p.pin).sort(), ["S", "S'", "S''"]);
  assert.deepEqual(topPinRefs.filter(p => p.componentRef === "R1_2").map(p => p.pin).sort(), ["A", "B", "C", "D"], "renamed duplicate R1_2 retains all 4 copper Pad PinRefs");
  assert.deepEqual(topPinRefs.filter(p => p.componentRef === "UNNAMED").map(p => p.pin).sort(), ["1", "2"]);
  assert.deepEqual(topPinRefs.filter(p => p.componentRef === "UNNAMED_2").map(p => p.pin).sort(), ["1", "2"]);

  // DNP BOM quantity: R1, UNNAMED (populated) + UNNAMED_2 (DNP) share R2 10k BomItem -> quantity = 2 (not 3)!
  const r2Bom = allXml(t, "BomItem").find(b => allXml(b, "RefDes").some(r => r.attrs.name === "UNNAMED_2"));
  assert.equal(r2Bom.attrs.quantity, "2", "BomItem quantity counts only populated components");
  assert.equal(allXml(r2Bom, "RefDes").length, 3, "BomItem retains all 3 RefDes entries including populate='false'");
  assert.equal(allXml(r2Bom, "RefDes").find(r => r.attrs.name === "UNNAMED_2").attrs.populate, "false");
}

{
  // 11b. Sub-grid dimensions + XML control chars & lone surrogates + pinless nets
  const {project, board} = makeBoard("IPC2581Hardening", 30, 20, G.WaffleStackup.preset("4").layers);
  project.library.push({
    id: "ctrl-fp", name: "CTRL", prefix: "U",
    symbol: {pins: [], shapes: []},
    footprint: {
      name: "CTRL",
      pads: [
        {number: "\u0001", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "2", x: 3, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "3", x: 6, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "4", x: 9, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}
      ],
      shapes: []
    }
  });
  board.items.push(
    {id: "u1", kind: "part", def: "ctrl-fp", ref: "\u0001", value: "\u0001", x: 5, y: 5, layer: "Top",
      pinNets: {"\u0001": "\u0001", "2": "NET_CTRL", "3": "NET_CTRL\u0001", "4": "\udc00\udc00\ud800"}},
    // Sub-grid features
    {id: "p-rr0", kind: "pad", layer: "Top", x: 15, y: 5, w: 1, h: 1, shape: "roundrect", roundrectRadiusRatio: 1e-8, net: "FREE_PAD_NET"},
    {id: "p-tiny", kind: "pad", layer: "Top", x: 18, y: 5, w: 1e-7, h: 1e-7, shape: "rect", net: "FREE_PAD_NET"},
    {id: "t-tiny", kind: "track", layer: "Top", width: 1e-7, net: "TRACK_ONLY_NET", points: [[2, 12], [8, 12]]},
    {id: "t-ok", kind: "track", layer: "Top", width: 0.2, net: "TRACK_ONLY_NET", points: [[2, 14], [8, 14]]},
    {id: "v-tiny", kind: "via", layer: "Multi", x: 22, y: 5, diameter: 0.5, drill: 1e-7, net: "FREE_PAD_NET"},
    // Buried-via-only net (no components!)
    {id: "bv1", kind: "via", layer: "Multi", x: 15, y: 15, diameter: 0.5, drill: 0.2, fromLayer: "Inner 1", toLayer: "Inner 2", net: "BURIED_ONLY_NET"},
    {id: "bv2", kind: "via", layer: "Multi", x: 20, y: 15, diameter: 0.5, drill: 0.2, fromLayer: "Inner 1", toLayer: "Inner 2", net: "BURIED_ONLY_NET"},
    {id: "bt1", kind: "track", layer: "Inner 1", width: 0.15, net: "BURIED_ONLY_NET", points: [[15, 15], [20, 15]]}
  );
  for (const units of ["mm", "in"]) {
    const res = X.build(project, board, {date, origin: "absolute", units, comment: "\u0001"});
    const chk = X.check(res.content);
    assert.deepEqual(chk.errors, [], units + " IPC-2581 check errors: " + chk.errors.join("; "));
    const t = X.parse(res.content);
    const logicalNames = allXml(t, "LogicalNet").map(n => n.attrs.name);
    assert.ok(logicalNames.includes("FREE_PAD_NET"), units + ": pinless free-pad net gets LogicalNet");
    assert.ok(logicalNames.includes("TRACK_ONLY_NET"), units + ": pinless track-only net gets LogicalNet");
    assert.ok(logicalNames.includes("BURIED_ONLY_NET"), units + ": pinless buried-via net gets LogicalNet");
    assert.ok(logicalNames.includes("NET_CTRL") && logicalNames.includes("NET_CTRL_2"), units + ": colliding control-char net disambiguated");
    assert.equal(new Set(logicalNames).size, logicalNames.length, units + ": all LogicalNet names unique");
    // Verify NetKeyRef check catches dangling net references if a LogicalNet is removed.
    const broken = res.content.replace(/<LogicalNet name="TRACK_ONLY_NET"\/>/, "");
    assert.equal(X.check(broken).ok, false, "check() rejects dangling Set/@net missing LogicalNet");
  }
}

// =============================================================================
// 12. IPC-D-356 rigid-flex exposed inner-layer SMD pads, dual backdrill,
//     307 LxxLyy spans, WaffleNetTies, and custom polygon padDimsOf
// =============================================================================
{
  // 12a. Rigid-flex 4L board with 2L flex substack ['Inner 1', 'Inner 2']
  const {project, board} = makeBoard("RigidFlexIPC356", 90, 60);
  const full4 = G.WaffleStackup.preset("4").layers;
  const flex2 = G.WaffleStackup.flexLayers(["Inner 1", "Inner 2"], full4);
  board.stackup = {
    version: 1,
    layers: full4,
    substacks: [{id: "flex", name: "Flex Tail", flex: true, layers: flex2}],
    regions: [
      {id: "reg-rigid", name: "Rigid", stack: "main", points: [[0, 0], [40, 0], [40, 60], [0, 60]]},
      {id: "reg-flex", name: "Flex", stack: "flex", points: [[40, 10], [80, 10], [80, 50], [40, 50]]}
    ]
  };
  board.items.push(
    {id: "p-flex-top", kind: "pad", layer: "Inner 1", x: 55, y: 25, w: 1.5, h: 0.8, shape: "rect", net: "FLEX_SIG"},
    {id: "p-flex-bot", kind: "pad", layer: "Inner 2", x: 65, y: 25, w: 1.5, h: 0.8, shape: "rect", net: "FLEX_GND"},
    {id: "p-rigid-inner", kind: "pad", layer: "Inner 1", x: 15, y: 25, w: 1.0, h: 1.0, shape: "rect", net: "BURIED_RIGID"}
  );
  const rfRes = I356.build(project, board, {date, origin: "absolute"});
  const rfChk = I356.check(rfRes.content);
  assert.deepEqual(rfChk.errors, [], "rigid-flex IPC-D-356 check errors: " + rfChk.errors.join("; "));
  const rfRecs = rfChk.parsed.records;
  const flexTop = rfRecs.find(r => r.net === "FLEX_SIG");
  const flexBot = rfRecs.find(r => r.net === "FLEX_GND");
  assert.ok(flexTop && flexTop.code === "327" && flexTop.access === "A01", "exposed flex Inner 1 pad emitted as 327 A01");
  assert.ok(flexBot && flexBot.code === "327" && flexBot.access === "A02", "exposed flex Inner 2 pad emitted as 327 A02");
  assert.equal(rfRecs.some(r => r.net === "BURIED_RIGID"), false, "buried rigid Inner 1 pad not emitted as 327");
}

{
  // 12b. Dual-side back-drilled through-via + distinct 307 blind/buried LxxLyy + custom padDimsOf + WaffleNetTies
  const {project, board} = makeBoard("IPC356BackdrillAndTies", 60, 40, G.WaffleStackup.preset("4").layers);
  const tieDef = G.WaffleNetTies.make({id: "nt-2", width: 0.25, pad: 0.6, gap: 0.5, layer: "Top"});
  project.library.push(tieDef, {
    id: "custom-pad-fp", name: "CUSTOM_PAD", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "CUSTOM_PAD",
      pads: [{
        number: "1", x: 0, y: 0, w: 0.4, h: 0.4, shape: "custom", layer: "Top",
        poly: [[-1.5, -0.75], [1.5, -0.75], [1.5, 0.75], [-1.5, 0.75]]
      }],
      shapes: []
    }
  });
  board.items.push(
    // Through-via back-drilled from BOTH top (to Inner 1) and bottom (to Inner 2) -> 307 A03 S3 L02L03
    {id: "v-dual-bd", kind: "via", x: 30, y: 20, diameter: 0.6, drill: 0.3, layer: "Multi", net: "DIFF_P",
      tent: {top: false, bottom: false},
      backdrill: [
        {from: "top", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.5},
        {from: "bottom", toLayer: "Inner 2", stubMax: 0.15, diameter: 0.5}
      ]},
    // Two distinct blind vias from Top: Top->Inner 1 (L01L02) and Top->Inner 2 (L01L03)
    {id: "v-b1", kind: "via", x: 10, y: 10, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 1", net: "SIG1"},
    {id: "v-b2", kind: "via", x: 15, y: 10, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 2", net: "SIG1"},
    // Buried via Inner 1 -> Inner 2 (L02L03)
    {id: "v-bur", kind: "via", x: 20, y: 10, diameter: 0.5, drill: 0.2, fromLayer: "Inner 1", toLayer: "Inner 2", net: "SIG1"},
    // Net Tie bridging GND and AGND
    {id: "nt1", kind: "part", def: "nt-2", ref: "NT1", value: "Net Tie", x: 10, y: 30, layer: "Top", pinNets: {"1": "GND", "2": "AGND"}},
    {id: "p-gnd", kind: "pad", layer: "Top", x: 20, y: 30, w: 1, h: 1, shape: "rect", net: "GND"},
    {id: "p-agnd", kind: "pad", layer: "Top", x: 25, y: 30, w: 1, h: 1, shape: "rect", net: "AGND"},
    // Custom polygon pad (anchor 0.4x0.4 inside 3.0x1.5 polygon)
    {id: "u-cust", kind: "part", def: "custom-pad-fp", ref: "U1", value: "C", x: 45, y: 15, layer: "Top", pinNets: {"1": "SIG1"}}
  );

  const res = I356.build(project, board, {date, origin: "absolute"});
  const chk = I356.check(res.content);
  assert.deepEqual(chk.errors, [], "IPC-D-356 check errors: " + chk.errors.join("; "));
  const recs = chk.parsed.records;

  // Dual backdrill: 307, A03 (never A02!), S3, L02L03
  const dualBd = recs.find(r => r.isVia && Math.abs(r.x.mm - 30) < 0.01 && Math.abs(r.y.mm + 20) < 0.01);
  assert.ok(dualBd);
  assert.equal(dualBd.code, "307", "dual-side backdrilled through-via emits 307");
  assert.equal(dualBd.access, "A03", "dual-side backdrilled through-via emits internal A03, never A02");
  assert.equal(dualBd.mask, "S3");
  assert.equal(dualBd.raw.slice(74, 80), "L02L03");
  assert.equal(dualBd.startLayer, 2);
  assert.equal(dualBd.endLayer, 3);

  // Distinct 307 blind/buried LxxLyy spans in cols 75-80
  const b1 = recs.find(r => r.isVia && Math.abs(r.x.mm - 10) < 0.01);
  const b2 = recs.find(r => r.isVia && Math.abs(r.x.mm - 15) < 0.01);
  const bur = recs.find(r => r.isVia && Math.abs(r.x.mm - 20) < 0.01);
  assert.equal(b1.raw.slice(74, 80), "L01L02");
  assert.equal(b2.raw.slice(74, 80), "L01L03");
  assert.equal(bur.raw.slice(74, 80), "L02L03");

  // check() rejects blank cols 75-80 on 307 and rejects L01L02 on 327.
  assert.equal(I356.check(res.content.replace(/L01L02/, "      ")).ok, false, "check() rejects blank cols 75-80 on 307");
  assert.equal(I356.check(res.content.replace(/^(327.{71})      /m, "$1L01L02")).ok, false, "check() rejects non-blank cols 75-80 on 327");

  // Net tie merged by default + C-record comment + warning
  const nt1 = recs.find(r => r.ref === "NT1" && r.pin === "1");
  const nt2 = recs.find(r => r.ref === "NT1" && r.pin === "2");
  const pGnd = recs.find(r => r.code === "327" && Math.abs(r.x.mm - 20) < 0.01 && Math.abs(r.y.mm + 30) < 0.01);
  const pAgnd = recs.find(r => r.code === "327" && Math.abs(r.x.mm - 25) < 0.01 && Math.abs(r.y.mm + 30) < 0.01);
  assert.equal(nt1.net, "AGND");
  assert.equal(nt2.net, "AGND");
  assert.equal(pGnd.net, "AGND", "bare-board net tie merges GND into canonical AGND");
  assert.equal(pAgnd.net, "AGND");
  assert.ok(chk.parsed.comments.some(c => /Net tie NT1 bridges AGND, GND/.test(c.text)), "C-record comment notes net tie bridge");
  assert.ok(res.warnings.some(w => /Net tie NT1 bridges AGND, GND/.test(w)), "warning notes net tie bridge");

  // Opt-out mergeNetTies: false keeps nets separate while still emitting C-record and warning.
  const sepRes = I356.build(project, board, {date, origin: "absolute", mergeNetTies: false});
  const sepChk = I356.check(sepRes.content);
  assert.deepEqual(sepChk.errors, []);
  assert.equal(sepChk.parsed.records.find(r => r.ref === "NT1" && r.pin === "1").net, "GND");
  assert.equal(sepChk.parsed.records.find(r => r.ref === "NT1" && r.pin === "2").net, "AGND");
  assert.ok(sepRes.warnings.some(w => /Net tie NT1 bridges AGND, GND \(kept separate\)/.test(w)));

  // Custom polygon padDimsOf uses polygon bounding box 3.0 x 1.5 mm (X3000Y1500), not 0.4 x 0.4 mm.
  const cust = recs.find(r => r.ref === "U1" && r.pin === "1");
  assert.equal(cust.padX.raw, 3000, "custom polygon pad width is 3.000 mm");
  assert.equal(cust.padY.raw, 1500, "custom polygon pad height is 1.500 mm");
}

// =============================================================================
// 13. Reviewer follow-up regressions:
//     (a) IPC-D-356 net-tie merging on 2-up (with mirrored cell) and mixed 2-board panels
//     (b) ODB++ sub-grid drill stats.drills & plottedFeature(hit, false) fidelity
//     (c) ODB++ parcel/component-loop sync when a same-number pad has a null outline
//     (d) ODB++ isElectricalPad excludes copper layers absent from stored stackup
//     (e) IPC-D-356 padDimsOf uses polygon bounds even when smaller than nominal w/h
// =============================================================================
{
  // 13a. Panel IPC-D-356 net-tie merging (2-up with mirrored cell + mixed 2-board panel)
  const {project, board: b1} = makeBoard("PanelTieSingle", 20, 15);
  const tieDef = G.WaffleNetTies.make({id: "nt-panel", width: 0.25, pad: 0.6, gap: 0.5, layer: "Top"});
  project.library.push(tieDef);
  b1.items.push(
    {id: "nt1", kind: "part", def: "nt-panel", ref: "NT1", value: "NT", x: 6, y: 7, layer: "Top", pinNets: {"1": "GND", "2": "AGND"}},
    {id: "p1", kind: "pad", layer: "Top", x: 12, y: 7, w: 1, h: 1, shape: "rect", net: "GND"},
    {id: "p2", kind: "pad", layer: "Top", x: 15, y: 7, w: 1, h: 1, shape: "rect", net: "AGND"}
  );
  const panel1 = G.WafflePanel.create(project, {board: b1.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}});
  project.documents.push(panel1);
  const pModel1 = G.WafflePanel.analyse(project, panel1.id, {date});
  const pRes1 = I356.build(project, pModel1.doc, {date, model: pModel1});
  const pChk1 = I356.check(pRes1.content);
  assert.deepEqual(pChk1.errors, [], "2-up panel net-tie check errors: " + pChk1.errors.join("; "));
  const pNets1 = new Set(pChk1.parsed.records.map(r => r.net).filter(Boolean));
  assert.ok(pNets1.has("B1_AGND") && !pNets1.has("B1_GND"), "panel cell 1 merges B1_GND into B1_AGND");
  assert.ok(pNets1.has("B2_AGND") && !pNets1.has("B2_GND"), "mirrored panel cell 2 merges B2_GND into B2_AGND");
  assert.ok(pRes1.warnings.some(w => /NT1_1 bridges B1_AGND, B1_GND/.test(w)), "warning names NT1_1 and B1 nets");
  assert.ok(pRes1.warnings.some(w => /NT1_2 bridges B2_AGND, B2_GND/.test(w)), "warning names NT1_2 and B2 nets");
  assert.ok(!pRes1.warnings.some(w => /NT1 bridges AGND, GND/.test(w)), "no false unprefixed NT1/AGND warning");

  // Mixed 2-board panel: board A has no net tie, board B has a net tie.
  const {project: mp, board: bA} = makeBoard("PanelTieMixed", 20, 15);
  mp.library.push(tieDef);
  bA.items.push({id: "pa", kind: "pad", layer: "Top", x: 10, y: 7, w: 1, h: 1, shape: "rect", net: "SIG"});
  const bB = {
    id: "board-b", kind: "pcb", name: "Board B", grid: 1,
    outline: [[0, 0], [20, 0], [20, 15], [0, 15]],
    items: [
      {id: "ntb", kind: "part", def: "nt-panel", ref: "NT2", value: "NT", x: 6, y: 7, layer: "Top", pinNets: {"1": "GND", "2": "AGND"}},
      {id: "pb1", kind: "pad", layer: "Top", x: 12, y: 7, w: 1, h: 1, shape: "rect", net: "GND"},
      {id: "pb2", kind: "pad", layer: "Top", x: 15, y: 7, w: 1, h: 1, shape: "rect", net: "AGND"}
    ]
  };
  mp.documents.push(bB);
  const panelMix = G.WafflePanel.create(mp, {board: bA.id, rows: 1, cols: 2, cells: {"0,1": {board: bB.id}}});
  mp.documents.push(panelMix);
  const pModelMix = G.WafflePanel.analyse(mp, panelMix.id, {date});
  const pResMix = I356.build(mp, pModelMix.doc, {date, model: pModelMix});
  const pChkMix = I356.check(pResMix.content);
  assert.deepEqual(pChkMix.errors, []);
  const pNetsMix = new Set(pChkMix.parsed.records.map(r => r.net).filter(Boolean));
  assert.ok(pNetsMix.has("B2_AGND") && !pNetsMix.has("B2_GND"), "mixed panel merges board-2 net tie B2_GND into B2_AGND");
  assert.ok(pResMix.warnings.some(w => /NT2_2 bridges B2_AGND, B2_GND/.test(w)), "mixed panel emits warning for board-2 net tie");
}

{
  // 13b. ODB++ sub-grid drill accounting & plottedFeature fidelity
  const {project, board} = makeBoard("SubGridDrillODB", 20, 20);
  board.items.push(
    {id: "d-tiny", kind: "pad", layer: "Multi", x: 5, y: 5, w: 0.5, h: 0.5, drill: 1e-6, shape: "circle", plated: true, net: "N1"},
    {id: "d-ok", kind: "pad", layer: "Multi", x: 12, y: 5, w: 1.0, h: 1.0, drill: 0.5, shape: "circle", plated: true, net: "N1"}
  );
  const drillReports = [];
  const res = buildODB(project, board.id, {
    plottedFeature(f, ok, layer) {
      if (f.d != null && /^drill_/.test(layer)) drillReports.push({d: f.d, ok});
    }
  });
  assert.equal(res.stats.steps.pcb.drills, 1, "stats.drills counts only plotted non-zero drills");
  assert.deepEqual(drillReports.sort((a, b) => a.d - b.d), [{d: 1e-6, ok: false}, {d: 0.5, ok: true}],
    "plottedFeature reports false for skipped sub-grid drill and true for emitted drill");
}

{
  // 13c & 13d. ODB++ null-outline pad skip stays synced in component loop & off-stack inner pad excluded
  const {project, board} = makeBoard("ParcelSyncAndOffStackODB", 30, 20, G.WaffleStackup.preset("2").layers);
  project.library.push({
    id: "sync-fp", name: "SYNC_FP", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "SYNC_FP",
      pads: [
        // Pad #0: zero-area bowtie custom polygon numbered "1" at x=-3 -> skipped by parcel()!
        {number: "1", x: -3, y: 0, w: 2, h: 2, shape: "custom", layer: "Top", poly: [[0, 0], [1, 0], [0, 1], [1, 1]]},
        // Pad #1: valid rectangle numbered "1" at x=+3 -> kept as PKG PIN 1!
        {number: "1", x: 3, y: 0, w: 1.2, h: 1.0, shape: "rect", layer: "Top"},
        // Pad #2: sub-grid circle numbered "2" where xy.dimension(w) > 0 but xy.dimension(w/2) === "0" -> skipped!
        {number: "2", x: -4, y: 2, w: 9e-7, h: 9e-7, shape: "circle", layer: "Top"},
        // Pad #3: valid rect numbered "2" at x=+4, y=+2 -> kept as PKG PIN 2!
        {number: "2", x: 4, y: 2, w: 1.2, h: 1.0, shape: "rect", layer: "Top"},
        // Pad #4: pad drawn on Inner 1 on a stored 2-layer board -> excluded by model.stack check!
        {number: "3", x: 0, y: -3, w: 1.0, h: 1.0, shape: "rect", layer: "Inner 1"}
      ],
      shapes: []
    }
  });
  board.items.push({id: "u1", kind: "part", def: "sync-fp", ref: "U1", value: "V", x: 15, y: 10, layer: "Top", pinNets: {"1": "SIG1", "2": "SIG2", "3": "OFFSTACK"}});
  const res = buildODB(project, board.id);
  const eda = res.files.get("steps/pcb/eda/data").trimEnd().split("\n");
  const topComp = res.files.get("steps/pcb/layers/comp_+_top/components").trimEnd().split("\n");
  const pins = eda.filter(r => r.startsWith("PIN "));
  assert.equal(pins.length, 2, "only the 2 valid in-stack pads emit PKG PINs (zero-area, sub-grid circle, and off-stack Inner 1 skipped)");
  const tops = topComp.filter(r => r.startsWith("TOP ")).map(r => r.split(" "));
  assert.equal(tops.length, 2);
  assert.ok(Math.abs(Number(tops[0][2]) - 18) < 1e-4 && Math.abs(Number(tops[0][3]) - (-10)) < 1e-4,
    "TOP 0 uses kept pad #1 at x=18 (not skipped pad #0 at x=12), got " + tops[0][2]);
  assert.ok(Math.abs(Number(tops[1][2]) - 19) < 1e-4 && Math.abs(Number(tops[1][3]) - (-12)) < 1e-4,
    "TOP 1 uses kept pad #3 at (19,-12) (not skipped sub-grid circle #2 at (11,-12)), got " + tops[1][2] + "," + tops[1][3]);
  const sntTops = [];
  for (let i = 0; i < eda.length; i++) {
    if (eda[i].startsWith("SNT TOP ")) {
      const refs = [];
      for (let j = i + 1; j < eda.length && eda[j].startsWith("FID "); j++) refs.push(eda[j]);
      sntTops.push({header: eda[i], refs});
    }
  }
  assert.equal(sntTops.length, 2);
  assert.ok(sntTops.every(s => s.refs.length === 1), "both kept SNT TOP subnets receive their copper FID C");
  // SIG1 (bowtie skipped in both features and PKG) must have zero SNT TRC leakage.
  const sig1Start = eda.indexOf("NET SIG1"), sig1End = eda.findIndex((r, idx) => idx > sig1Start && (r.startsWith("NET ") || r.startsWith("PKG ")));
  const sig1Block = eda.slice(sig1Start, sig1End < 0 ? eda.length : sig1End);
  assert.ok(!sig1Block.includes("SNT TRC"), "valid copper pad #1 binds to SNT TOP and does not leak to SNT TRC");
}

{
  // 13e. IPC-D-356 padDimsOf reports smaller custom polygon bbox instead of stale larger nominal w/h
  const {project, board} = makeBoard("SmallCustomPadIPC356", 20, 20);
  project.library.push({
    id: "small-custom-fp", name: "SM_CUST", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "SM_CUST",
      pads: [{
        number: "1", x: 0, y: 0, w: 2.0, h: 2.0, shape: "custom", layer: "Top",
        poly: [[-0.3, -0.2], [0.3, -0.2], [0.3, 0.2], [-0.3, 0.2]]
      }],
      shapes: []
    }
  });
  board.items.push({id: "u1", kind: "part", def: "small-custom-fp", ref: "U1", value: "S", x: 10, y: 10, layer: "Top", pinNets: {"1": "SIG"}});
  const res = I356.build(project, board, {date, origin: "absolute"});
  const chk = I356.check(res.content);
  assert.deepEqual(chk.errors, []);
  const rec = chk.parsed.records.find(r => r.ref === "U1" && r.pin === "1");
  assert.equal(rec.padX.raw, 600, "custom polygon smaller than nominal w reports 0.600 mm (X0600)");
  assert.equal(rec.padY.raw, 400, "custom polygon smaller than nominal h reports 0.400 mm (Y0400)");
}

// A surface finish of unknown thickness (imported) is not in either stack-up, and both say so.
for (const thickness of [0, .003]) {
  const [top, ...rest] = G.WaffleStackup.build(["Signal", "Signal"]).layers, at = rest.findIndex(l => G.WaffleStackup.isCopper(l)) + 1;
  const finish = {type: "Surface Finish", name: "Finish", material: "ENIG", thickness};
  const layers = top.key === "Top" ? [finish, top, ...rest.slice(0, at), finish, ...rest.slice(at)] : [top, ...rest].flatMap(l => l.key === "Top" ? [finish, l] : l.key === "Bottom" ? [l, finish] : [l]);
  const {project, board} = makeBoard("Finish", 30, 20, layers), odb = buildODB(project, board.id), ipc = X.build(project, board, {date, origin: "absolute"});
  const said = [odb, ipc].map(r => r.warnings.filter(w => /thickness of the surface finish \(ENIG\) is not known/.test(w)).length);
  assert.deepEqual(said, thickness ? [0, 0] : [1, 1]);
  assert.equal(/SURFACE_FINISH_TOP/.test(ipc.content), thickness > 0);
  assert.equal([...odb.files].some(([name, text]) => /stackup\.xml$/.test(name) && /ENIG/.test(String(text))), thickness > 0);
}

console.log("PASS odb-ipc-systemic: all ODB++, IPC-2581, and IPC-D-356 systemic regressions passed.");
