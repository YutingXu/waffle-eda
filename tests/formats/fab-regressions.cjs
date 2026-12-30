"use strict";
// Regression tests for the fabrication-output review:
// H1-H3, M1-M6, L1/F12 and L2, with every module loaded as in the app.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "vectorize", "pcb-text-rich", "pcb-text", "stackup", "impedance", "rigid-flex", "rules", "viastack", "board-shape", "board-shape-editing", "polygon-pour", "drc-pours", "bom", "fab-outputs", "output-jobs"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const {check} = require("./gerber-check.cjs");
const {compareLayer, compareOutlines, parseExcellon, parseGerber, rasterize} = require("./gerber-compare.cjs");
const A = Waffle, F = WaffleFabOutputs, PP = WafflePolygonPour, date = new Date(2026, 10, 18, 10, 30, 0);
function board(name) {
  const p = A.project(name, WaffleParts.catalogue), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = name; pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  return {p, pcb, defs: () => new Map(p.library.map(d => [d.id, d]))};
}
const file = (out, suffix) => out.files.find(f => f.name.endsWith(suffix))?.content;
const ff = text => /%TF\.FileFunction,([^*]*)\*%/.exec(text)?.[1] ?? /TF\.FileFunction,(.*)/.exec(text)?.[1];

// ---- H1: the copper stack comes from the layer stack ------------------------
{
  const {p, pcb} = board("H1");
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  pcb.items.push({id: "v", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "GND"}, {id: "t", kind: "track", layer: "Top", width: .2, points: [[1, 1], [4, 4]]});
  const out = F.build(p, pcb, {date});
  assert.deepEqual(out.files.filter(f => f.kind === "gerber" && /\.(G\w\w|G\d)$/.test(f.name) && /Copper/.test(ff(f.content))).map(f => [f.name.split(".").pop(), ff(f.content)]),
    [["GTL", "Copper,L1,Top,Signal"], ["G1", "Copper,L2,Inr,Plane"], ["G2", "Copper,L3,Inr,Plane"], ["GBL", "Copper,L4,Bot,Signal"]], "empty plane layers are plotted");
  assert.equal(check(file(out, ".G1")).issues.length, 0);
  assert.equal(check(file(out, ".G1")).fs[1], 6);
  assert.equal(ff(file(out, "-Plated.TXT")), "Plated,1,4,PTH");
  assert.equal(out.model.stack.length, 4);
  // 6-layer stack with only Inner 3 used: Inner 3 is L4, every layer plotted.
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("6").layers};
  pcb.items.push({id: "t3", kind: "track", layer: "Inner 3", width: .2, points: [[10, 10], [20, 10]]},
    {id: "b", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, net: "A", fromLayer: "Top", toLayer: "Inner 3"});
  const six = F.build(p, pcb, {date});
  assert.equal(ff(file(six, ".G3")), "Copper,L4,Inr,Signal");
  assert.ok(["G1", "G2", "G3", "G4"].every(e => file(six, "." + e)));
  assert.equal(ff(file(six, "-Plated.TXT")), "Plated,1,6,PTH");
  assert.equal(ff(file(six, "-Plated-TOP-IN3.TXT")), "Plated,1,4,Blind");
  // Objects on a layer the stack lacks are reported.
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  const lost = F.build(p, pcb, {date});
  assert.ok(lost.warnings.some(w => /missing from the layer stack \(Inner 3\)/.test(w)));
  // No stored stack: Top, Inner 1 .. deepest used, Bottom; the type is omitted.
  delete pcb.stackup;
  const derived = F.build(p, pcb, {date});
  assert.deepEqual(derived.model.stack, ["Top", "Inner 1", "Inner 2", "Inner 3", "Bottom"]);
  assert.equal(ff(file(derived, ".G3")), "Copper,L4,Inr");
}

// ---- H2 and H3: pours ---------------------------------------------------------
{
  const {p, pcb, defs} = board("H2");
  pcb.rules = {format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: .2, trackWidth: .15, viaDrill: .3}, nets: {}};
  const poly = PP.make([[0, 0], [50, 0], [50, 40], [0, 40]], {net: "GND", layer: "Top"});
  const v = {id: "v1", kind: "via", x: 25, y: 20, diameter: .6, drill: .3, layer: "Multi", net: "SIG"};
  pcb.items.push(v, poly, {id: "v2", kind: "via", x: 10, y: 30, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
  PP.apply(pcb, defs());
  const plain = F.build(p, pcb, {date});
  assert.ok(!/%LPC\*%\n%ADD|LPC\*%\nX/.test(file(plain, ".GTL")), "no knockouts for plain vias");
  // A via stack with a 1.2 mm top land inside a pour cleared for 0.6 mm.
  v.stackMode = "tmb"; v.padStack = {Top: {diameter: 1.2}, Mid: {diameter: .6}, Bottom: {diameter: .6}};
  PP.apply(pcb, defs());
  const out = F.build(p, pcb, {date}), gtl = file(out, ".GTL");
  // Root fix: the pour itself now clears the 1.2 mm stack land, so no overlap and no safety-net knockout.
  assert.ok(!out.warnings.some(w => /overlapped copper pours of another net/.test(w)), "pour clears the stack land");
  assert.ok(!/%ADD(\d+)C,1\.6\*%/.test(gtl), "no knockout needed");
  const ring = pcb.pcbDrawing?.pours || [];
  void ring;
  assert.deepEqual(check(gtl).issues, []);
  // H3: a polygon setting change makes the stored pours stale.
  delete v.stackMode; delete v.padStack;
  PP.apply(pcb, defs());
  assert.equal(F.pourStatus(pcb, defs()), "current");
  poly.clearance = 1;
  assert.equal(F.pourStatus(pcb, defs()), "stale");
  // Stale copper is never plotted and never left out: the outputs carry the exact fill, made on a copy.
  const before = JSON.stringify(pcb), stale = F.build(p, pcb, {date});
  assert.equal(JSON.stringify(pcb), before, "the design is not changed by making outputs");
  assert.ok(stale.warnings.some(w => /filled again for these outputs/.test(w)), stale.warnings.join("\n"));
  const fixed = JSON.parse(before);
  PP.apply(fixed, defs());
  const strip = t => t.replace(/^%TF\.CreationDate.*$/m, "");
  assert.equal(strip(file(stale, ".GTL")), strip(file(F.build({...p, documents: p.documents.map(d => d === pcb ? fixed : d)}, fixed, {date}), ".GTL")), "the exact fill of the edited board");
  assert.ok(/G36/.test(file(stale, ".GTL")));
}

// ---- M1: mask and paste expansion from rules and pad overrides --------------
{
  const {p, pcb} = board("M1");
  pcb.items.push({id: "p1", kind: "pad", number: "1", x: 10, y: 5, w: 1, h: 1, shape: "rect", layer: "Top", net: "A", maskExpansion: 0, pasteExpansion: -.1},
    {id: "p2", kind: "pad", number: "2", x: 20, y: 5, w: 1, h: 1, shape: "rect", layer: "Top", net: "B"});
  const out = F.build(p, pcb, {date});
  assert.deepEqual(file(out, ".GTS").match(/%ADD\d+[^*]*\*%/g), ["%ADD10R,1X1*%", "%ADD11R,1.2032X1.2032*%"], "own 0, rule default 0.1016");
  assert.deepEqual(file(out, ".GTP").match(/%ADD\d+[^*]*\*%/g), ["%ADD10R,0.8X0.8*%", "%ADD11R,1X1*%"]);
  const over = F.build(p, pcb, {date, overrideExpansions: true, maskExpansion: .05});
  assert.deepEqual(file(over, ".GTS").match(/%ADD\d+[^*]*\*%/g), ["%ADD10R,1X1*%", "%ADD11R,1.1X1.1*%"], "override replaces rules, not pad values");
}

// ---- M1b: the opening of filled copper is a region, with a stroke along it where it grows ----
{
  const area = o => { const {p, pcb} = board("M1b"); pcb.items.push({id: "f", kind: "graphic", layer: "Top", net: "A", fill: true, closed: true, width: 0, points: [[10, 5], [12, 5], [12, 7], [10, 7]], ...o}); return F.build(p, pcb, {date}); };
  const grown = file(area({maskExpansion: .1}), ".GTS"), exact = file(area({maskExpansion: 0}), ".GTS");
  assert.match(grown, /G36\*/); assert.match(grown, /%ADD\d+C,0\.2\*%/);
  assert.match(exact, /G36\*/); assert.doesNotMatch(exact, /%ADD/);
  assert.doesNotMatch(file(area({}), ".GTS") || "", /G36/);
}

// ---- M2: Gerber format ------------------------------------------------------
{
  const {p, pcb} = board("M2");
  pcb.items.push({id: "t", kind: "track", layer: "Top", width: .2, points: [[1.234567, 1], [4, 4]]});
  const mm = F.build(p, pcb, {date}), inch = F.build(p, pcb, {date, units: "in"});
  assert.equal(mm.options.format, "4:6"); assert.equal(inch.options.format, "2:6");
  assert.match(file(mm, ".GTL"), /%FSLAX46Y46\*%/); assert.match(file(inch, ".GTL"), /%FSLAX26Y26\*%/);
  assert.match(file(mm, ".GTL"), /X1234567Y39000000D02\*/);
  assert.equal(F.build(p, pcb, {date, format: "9:9"}).options.format, "4:6");
  assert.match(file(F.build(p, pcb, {date, format: "4:4"}), "Readme.txt"), /format 4:4 \(legacy/);
}

// A profile aperture change affects both outline filenames and preserves their centerlines.
for (const [name, units, profileWidth] of [["Rectangular profile", "mm", .254], ["Arc profile", "in", .0254]]) {
  const {p, pcb} = board(name), S = WaffleBoardShape;
  const outline = width => {
    if (units === "mm") pcb.outline = [[0, 0], [width, 0], [width, 10], [0, 10]];
    else S.apply(pcb, S.addCutout(S.circle(width, [8, 8]), S.circle(2, [8, 8]).contour));
  };
  outline(12);
  pcb.items.push({id: "profile-test-via", kind: "via", layer: "Multi", x: 5, y: 5, diameter: .8, drill: .4});
  const opts = {date, units, origin: "absolute", layers: {GKO: true}};
  const plain = F.build(p, pcb, opts);
  pcb.layerNames = {"Mechanical 1": "Board Shape"};
  pcb.items.push({id: "nearby-art", kind: "graphic", layer: "Mechanical 1", width: .381, closed: true,
    points: pcb.outline.map(([x, y]) => [x + .04, y + .04])});
  const before = F.build(p, pcb, opts);
  const wide = F.build(p, pcb, {...opts, profileWidth});
  outline(13);
  const moved = F.build(p, pcb, {...opts, profileWidth});
  for (const ext of [".GM1", ".GKO"]) {
    assert.equal(file(before, ext), file(plain, ext), "a nearby mechanical loop is not a profile aperture setting");
    const changed = compareLayer(file(before, ext), file(wide, ext), {vector: false});
    assert.ok(changed.raw.xorArea > .1, "a changed pen is visible in the raw image");
    assert.ok(compareOutlines(changed.ref, changed.out).maxDev < 1e-9);
    assert.ok(changed.out.draws.every(d => Math.abs(d.width - profileWidth) < 1e-8));
    const movedEdge = compareLayer(file(wide, ext), file(moved, ext), {vector: false});
    assert.ok(movedEdge.raw.xorArea > .1);
    assert.ok(compareOutlines(movedEdge.ref, movedEdge.out).maxDev > .4, "the same pen detects a moved centerline");
    assert.equal(compareOutlines(movedEdge.ref, movedEdge.out).refWidth, compareOutlines(movedEdge.ref, movedEdge.out).outWidth);
    if (units === "in") assert.equal(changed.out.draws.length, 4, "two semicircles each for the edge and cutout");
  }
  const elsewhere = f => !/\.GM1$|\.GKO$|Readme\.txt$/.test(f.name);
  assert.deepEqual(wide.files.filter(elsewhere), before.files.filter(elsewhere));
  assert.ok(file(wide, "Readme.txt").includes("Gerber profile stroke width: " + profileWidth + " mm."));
  assert.equal(before.options.profileWidth, .1);
  for (const invalid of ["0.1", NaN, Infinity, -1, 0, 1e-20, 1e30]) assert.throws(() => F.build(p, pcb, {...opts, profileWidth: invalid}), /profile stroke width/i);
}

// ---- M3: region holes use horizontal cut-ins ------------------------------------
{
  const {p, pcb} = board("M3");
  pcb.items.push({id: "k1", kind: "label", text: "OAB8", x: 5, y: 20, size: 2, inverted: true, margin: .4, layer: "Silk"},
    {id: "k2", kind: "label", text: "PCB 08", x: 5, y: 10, size: 2, inverted: true, margin: .4, angle: 30, layer: "Silk"},
    {id: "k3", kind: "label", text: "B8", x: 30, y: 30, size: 2, inverted: true, margin: .4, angle: 90, layer: "Top"});
  const out = F.build(p, pcb, {date});
  for (const ext of [".GTO", ".GTL"]) {
    const r = check(file(out, ext));
    assert.deepEqual(r.issues, [], ext);
    assert.ok(r.cutIns >= 2, ext + " has cut-ins");
  }
  assert.ok(!/LPC/.test(file(out, ".GTO")), "no clear-polarity fallback needed");
  // Direct: a square hole joins the outer ring through one horizontal cut-in.
  const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const c = F.cutIns(sq(0, 0, 100, 100), [sq(20, 20, 40, 40), sq(60, 50, 80, 70)]);
  assert.deepEqual(c.failed, []);
  const t = "%FSLAX46Y46*%\n%MOMM*%\nG01*\nG36*\n" + [...c.ring, c.ring[0]].map((q, i) => "X" + q[0] + "Y" + q[1] + (i ? "D01*" : "D02*")).join("\n") + "\nG37*\nM02*\n";
  assert.deepEqual(check(t).issues, []); assert.equal(check(t).cutIns, 2);
  // A hole whose ray starts on the outer edge cannot take a cut-in.
  assert.equal(F.cutIns(sq(0, 0, 100, 100), [[[50, 10], [100, 50], [50, 90]]]).failed.length, 1);
}

// ---- M4: board origin ------------------------------------------------------
{
  const {p, pcb} = board("M4");
  pcb.items.push({id: "v", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "A"});
  assert.match(file(F.build(p, pcb, {date}), "-Plated.TXT"), /^X5\.0Y35\.0$/m);
  pcb.origin = [10, 30];
  const out = F.build(p, pcb, {date});
  assert.match(file(out, "-Plated.TXT"), /^X-5\.0Y25\.0$/m);
  assert.match(file(out, "-Plated.TXT"), /;ORIGIN=board origin/);
  assert.match(file(out, ".GTL"), /X-5000000Y25000000D03\*/);
  assert.match(file(out, "Readme.txt"), /board origin \(Edit > Origin\)/);
  assert.match(file(F.build(p, pcb, {date, origin: "outline"}), "-Plated.TXT"), /^X5\.0Y35\.0$/m);
  assert.match(file(F.build(p, pcb, {date, origin: "absolute"}), "-Plated.TXT"), /^X5\.0Y-5\.0$/m);
}

// ---- M5 and L2: drill tools --------------------------------------------------
{
  const {p, pcb} = board("M5");
  pcb.items.push({id: "v1", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "A", ipc4761: "VII"},
    {id: "v2", kind: "via", x: 6, y: 5, diameter: 1.2, drill: .8, layer: "Multi", net: "A"},
    {id: "p1", kind: "pad", number: "1", x: 10, y: 5, w: 1.6, h: 1.6, drill: .8, layer: "Multi", net: "B"},
    {id: "p3", kind: "pad", number: "3", x: 14, y: 5, w: 1.6, h: 1.6, drill: .8004, layer: "Multi", net: "B"});
  const drill = file(F.build(p, pcb, {date}), "-Plated.TXT"), tools = drill.split("\n").filter(l => /^; #@! TA|^T\d+C/.test(l));
  assert.deepEqual(tools, ["; #@! TA.AperFunction,ViaDrill,VII", "T01C0.300", "; #@! TA.AperFunction,ViaDrill", "T02C0.800", "; #@! TA.AperFunction,ComponentDrill", "T03C0.800"]);
  assert.match(drill, /^T03\nX10\.0Y35\.0\nX14\.0Y35\.0$/m, "0.8 and 0.8004 share the printed tool");
  // Untagged files merge equal printed sizes.
  delete pcb.items[0].ipc4761;
  const plain = file(F.build(p, pcb, {date, drillUnits: "in"}), "-Plated.TXT");
  assert.deepEqual(plain.split("\n").filter(l => /^T\d+C/.test(l)), ["T01C0.0118", "T02C0.0315"]);
  assert.ok(!/AperFunction/.test(plain));
}

// ---- M6, L1 and F12: pick and place ------------------------------------------
{
  const {p, pcb} = board("=HYPERLINK(\"http://x\")");
  p.library.push({id: "fp", name: "T", footprint: {name: "FP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []}});
  pcb.items.push({id: "u1", kind: "part", def: "fp", ref: "U1", value: "-2+3", x: 10, y: 10, angle: 0, layer: "Top"},
    {id: "u2", kind: "part", def: "fp", ref: "U2", value: "-5", x: 12, y: 10, angle: 0, layer: "Top"},
    {id: "u4", kind: "part", def: "fp", ref: "U4", value: "10k", x: 30, y: 22, angle: 0, layer: "Top", dnp: true},
    {id: "u5", kind: "part", def: "fp", ref: "U5", value: "10k DNP", x: 32, y: 22, angle: 0, layer: "Top"});
  const out = F.build(p, pcb, {date}), lines = file(out, ".csv").split("\r\n");
  assert.equal(lines[1], "\"'=HYPERLINK(\"\"http://x\"\")\"", "board name is a guarded, quoted cell");
  assert.ok(lines.some(l => l.startsWith("\"U1\",\"'-2+3\"")), "leading minus is guarded");
  assert.ok(lines.some(l => l.startsWith("\"U2\",\"-5\"")), "plain numbers are not");
  assert.ok(!lines.some(l => /^"U[45]"/.test(l)), "DNP parts are not placed");
  assert.ok(out.warnings.some(w => /pick and place file: U4, U5\./.test(w)));
  assert.match(file(out, "Readme.txt"), /U4, U5/);
  const bom = WaffleBOM.collect(p, {source: "pcb", board: pcb.id});
  assert.deepEqual(bom.dnp.map(e => e.ref).sort(), ["U4", "U5"], "the BOM marks the same parts DNP");
  // Without bom.js the kernel's one rule (notFittedParts, #681) gives the same parts, a DNP marked in the value included.
  const keep = globalThis.WaffleBOM; globalThis.WaffleBOM = undefined;
  try { assert.deepEqual([...F.analyse(p, pcb).dnp].map(i => i.ref), ["U4", "U5"]); } finally { globalThis.WaffleBOM = keep; }
}
// ---- Rigid-flex: coverlay/stiffener Gerbers and per-substack drill files -----
{
  const S = WaffleStackup, RF = WaffleRigidFlex;
  const p = A.project("Flex", []), doc = p.documents.find(d => d.kind === "pcb");
  doc.name = "Flex"; doc.outline = [[0, 0], [60, 0], [60, 20], [0, 20]];
  const st = S.preset(4); delete st.derived;
  const cu = st.layers.filter(S.isCopper);
  st.substacks = [{id: "flex", name: "Flex 2L", flex: true, layers: S.flexLayers(["Top", "Bottom"], cu)},
    {id: "flex-stiff", name: "Flex + stiffener", flex: true, layers: [...S.flexLayers(["Top", "Bottom"], cu), {type: "Stiffener", name: "Bottom Stiffener", material: "FR-4", thickness: .3}]}];
  doc.stackup = JSON.parse(JSON.stringify(st));
  S.splitRegion(doc, {a: [20, 0], b: [20, 20]}); S.splitRegion(doc, [[40, -1], [40, 21]]);
  const regs = RF.regions(doc);
  S.assignStack(doc, regs.find(g => RF.geometry.inside([30, 10], g.points)).id, "flex");
  S.assignStack(doc, regs.find(g => RF.geometry.inside([50, 10], g.points)).id, "flex-stiff");
  doc.items.push({id: "v1", kind: "via", x: 30, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "S"},
    {id: "v2", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "S"});
  const out = F.build(p, doc, {date}), names = out.files.map(f => f.name);
  assert.deepEqual(names.filter(n => /\.TXT$/.test(n) && !/Readme/.test(n)), ["Flex-Plated.TXT", "Flex-Plated-Flex2L.TXT"]);
  assert.match(file(out, "-Plated-Flex2L.TXT"), /^;SUBSTACK=Flex 2L \(copper Top, Bottom\)$/m);
  assert.match(file(out, "-Plated-Flex2L.TXT"), /^X30\.0Y10\.0$/m); assert.doesNotMatch(file(out, "-Plated-Flex2L.TXT"), /^X10\.0/m);
  // A through hole in a flex region is a through drill (PTH) of its substack, not a blind one.
  assert.match(file(out, "-Plated-Flex2L.TXT"), /^;DRILL_PAIR=.* \(through\)$/m);
  assert.equal(ff(file(out, "-Plated-Flex2L.TXT")), "Plated,1,4,PTH");
  assert.match(file(out, "-DrillReport.txt"), /File: Flex-Plated-Flex2L\.TXT\r\n  X2 file function: Plated,1,4,PTH\r\n/);
  // Its non-plated holes are a mechanical drill and sort after the plated files.
  doc.items.push({id: "m1", kind: "pad", number: "", x: 32, y: 10, w: 1, h: 1, shape: "round", drill: 1, layer: "Multi", plated: false},
    {id: "m2", kind: "pad", number: "", x: 12, y: 10, w: 1, h: 1, shape: "round", drill: 1, layer: "Multi", plated: false});
  const mixed = F.build(p, doc, {date});
  assert.deepEqual(mixed.files.map(f => f.name).filter(n => /\.TXT$/.test(n) && !/Readme/.test(n)),
    ["Flex-Plated.TXT", "Flex-Plated-Flex2L.TXT", "Flex-NonPlated.TXT", "Flex-NonPlated-Flex2L.TXT"]);
  assert.equal(ff(file(mixed, "-NonPlated-Flex2L.TXT")), "NonPlated,1,4,NPTH");
  assert.deepEqual(["GCT", "GCB", "GSTB", "GM15"].map(e => ff(file(out, "." + e))), ["Other,CoverlayTop", "Other,CoverlayBot", "Other,StiffenerBot", "OtherDrawing,BoardRegions"]);
  for (const f of out.files.filter(f => f.kind === "gerber")) assert.deepEqual(check(f.content).issues, [], f.name);
  // The drill report measures a flex region's holes through its own stack.
  assert.match(file(out, "-DrillReport.txt"), /Flex-Plated\.TXT[^]*?aspect ratio 5\.33:1 over 1\.6 mm\.[^]*Flex-Plated-Flex2L\.TXT[^]*?aspect ratio 0\.65:1 over 0\.195 mm\./);
  // Artwork on Mechanical 15 keeps its file and the region drawing takes the next free one, which the notes and the file list name.
  const mech = (id, layer) => ({id, kind: "graphic", layer, width: .2, points: [[1, 1], [9, 1]]});
  doc.items.push(mech("m15", "Mechanical 15"), mech("m16", "Mechanical 16"));
  const busy = F.build(p, doc, {date}), titles = Object.fromEntries(busy.files.map(f => [f.name, f.title]));
  assert.equal(titles["Flex.GM15"], "Mechanical 15 (GM15)"); assert.equal(titles["Flex.GM16"], "Mechanical 16 (GM16)");
  assert.match(titles["Flex.GM17"], /board regions and bend lines/); assert.match(file(busy, "-Fabrication-Readme.txt"), /Mechanical 17 \(GM17\) shows the region outlines/);
  assert.equal(ff(file(busy, ".GM17")), "OtherDrawing,BoardRegions");
  const types = require("../../app/shell/project-io-staging/export-types.json");
  assert.deepEqual(busy.files.map(f => f.name).filter(n => !types.includes(n.slice(n.lastIndexOf(".")).toLowerCase())), [], "the desktop hosts save each file on its own");
  doc.items.splice(-2);
  // Footprint artwork there is plotted on request only: the region drawing keeps its name and the request does not meet it.
  p.library.push({id: "cy", name: "CY", footprint: {pads: [], shapes: [{layer: "Mechanical 15", width: .1, points: [[0, 0], [2, 0]]}]}});
  doc.items.push({id: "u1", kind: "part", def: "cy", ref: "U1", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {}});
  const courtyard = F.build(p, doc, {date}), ticked = F.build(p, doc, {date, layers: {GM16: true}});
  assert.match(courtyard.files.find(f => f.name === "Flex.GM15").title, /board regions/); assert.ok(!file(courtyard, ".GM16"));
  assert.equal(ff(file(ticked, ".GM16")), "Other,Mechanical15"); assert.equal(ff(file(ticked, ".GM15")), "OtherDrawing,BoardRegions");
  doc.items.pop(); p.library.pop();
  // Two substacks of one name have a drill file each.
  const twins = JSON.parse(JSON.stringify(doc)); twins.stackup.substacks[1].name = "Flex2L";
  twins.items.push({id: "v3", kind: "via", x: 50, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "S"});
  assert.deepEqual(F.build({...p, documents: [twins]}, twins, {date}).files.map(f => f.name).filter(n => /-Plated.*TXT$/.test(n)), ["Flex-Plated.TXT", "Flex-Plated-Flex2L.TXT", "Flex-Plated-Flex2L-2.TXT"]);
  // A name the stroke font cannot draw is reported.
  assert.ok(!out.warnings.some(w => /stroke font/.test(w)));
  const named = JSON.parse(JSON.stringify(doc)); named.stackup.regions[0].name = "\u67d4\u6027";
  assert.ok(F.build({...p, documents: [named]}, named, {date}).warnings.some(w => /^Characters missing from the stroke font/.test(w)));
  // A stack that can't be read says so and keeps the regions that can be; a shape that can't be used is counted.
  const newer = JSON.parse(JSON.stringify(doc)); newer.stackup.version = 99;
  const derived = F.build({...p, documents: [newer]}, newer, {date});
  assert.ok(derived.warnings.some(w => /saved by a newer version of Waffle\. These outputs use a stack derived from the board\.$/.test(w)), derived.warnings.join("\n"));
  assert.ok(file(derived, ".GM15"));
  const odd = JSON.parse(JSON.stringify(doc)); odd.stackup.bends = [...odd.stackup.bends || [], {id: "bx", name: "BX", a: [1, 1], angle: 90, radius: 1}];
  assert.ok(F.build({...p, documents: [odd]}, odd, {date}).warnings.includes("Saved without a usable shape and not plotted: 1 bend line."));
  assert.ok(!out.warnings.some(w => /derived from the board|usable shape/.test(w)));
  // The notes stand under the board, flush left and no wider than it.
  const block = out.model.layers.get("Rigid-flex regions").filter(f => f.text && f.points[0][1] > 21).flatMap(f => f.points);
  assert.ok(block.length > 1000 && Math.min(...block.map(q => q[0])) >= -.1 && Math.max(...block.map(q => q[0])) <= 60);
}
// ---- A flex board without a solder mask has no mask file; asked for one, it shows the coverlay openings. ----
{
  const S = WaffleStackup, {p, pcb} = board("FPC"), cu = S.preset(2).layers.filter(S.isCopper);
  pcb.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], cu)});
  pcb.items.push({id: "p1", kind: "pad", number: "1", x: 5, y: 6, w: 1.2, h: .8, shape: "rect", layer: "Top", net: "A"},
    {id: "win", kind: "graphic", layer: "Top mask", width: .5, points: [[20, 10], [30, 10]]}, {id: "word", kind: "label", layer: "Top mask", text: "GND", x: 20, y: 20, size: 1});
  const out = F.build(p, pcb, {date}), readme = file(out, "-Fabrication-Readme.txt");
  assert.ok(!file(out, ".GTS") && !file(out, ".GBS") && file(out, ".GCT") && file(out, ".GCB"));
  assert.match(readme, /No solder mask on top and bottom: no solder mask file is supplied/); assert.doesNotMatch(readme, /Solder mask and paste expansion|Vias tented/);
  assert.ok(out.warnings.some(w => /Text on a solder mask layer is not cut into the coverlay/.test(w)));
  const asked = F.build(p, pcb, {date, coverlayMask: true}), mask = parseGerber(file(asked, ".GTS"));
  assert.ok(file(asked, ".GBS")); assert.deepEqual(check(file(asked, ".GTS")).issues, []);
  assert.match(file(asked, "-Fabrication-Readme.txt"), /the solder mask files show the coverlay openings/);
  assert.equal(asked.model.flex.coverOpenings.Top.length, 2, "the pad and the drawn window"); assert.ok(mask);
  // One side may have a mask and the other a coverlay.
  pcb.stackup = {...pcb.stackup, layers: [...pcb.stackup.layers.slice(0, -1), {type: "Solder Mask", name: "Bottom Solder", material: "PSR", thickness: .01}]};
  const half = F.build(p, pcb, {date});
  assert.ok(!file(half, ".GTS") && file(half, ".GBS") && file(half, ".GCT") && !file(half, ".GCB"));
  // Rigid boards keep both files.
  delete pcb.stackup; assert.ok(["GTS", "GBS"].every(e => file(F.build(p, pcb, {date, coverlayMask: true}), "." + e)));
}
// ---- What drawn solder mask artwork does to a coverlay: nothing beside a solder mask, an opening without one. ----
{
  const S = WaffleStackup, {p, pcb} = board("Cover"), cu = S.preset(4).layers.filter(S.isCopper), st = S.preset(4); delete st.derived;
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], shape = (id, points, layer = "Top mask") => ({id, kind: "graphic", layer, points, closed: true, fill: true, width: 0});
  p.library.push({id: "win", name: "WIN", footprint: {pads: [], shapes: [{layer: "Top mask", points: rect(-1, -1, 1, 1), closed: true, fill: true, width: 0}]}});
  pcb.stackup = S.normalize({...st, main: {name: "Rigid"}, substacks: [{id: "f", name: "Flex", flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], cu)}],
    regions: [{id: "r", name: "Body", stack: "main", points: rect(0, 0, 20, 40)}, {id: "t", name: "Tail", stack: "f", points: rect(20, 0, 50, 40)}]});
  // The shape that keeps solder mask off the flex, a pad and a footprint with an opening of its own.
  pcb.items.push(shape("off", rect(20, -1, 51, 41)), {id: "p1", kind: "pad", number: "1", x: 30, y: 6, w: 1, h: 1, shape: "rect", layer: "Top", net: "A"},
    {id: "w1", kind: "part", def: "win", ref: "W1", x: 40, y: 20, angle: 0, layer: "Top", pinNets: {}});
  const covered = (out, key) => out.model.flex.layers.find(l => l.key === key).features.reduce((sum, f) => sum + f.rings.reduce((t, r, i) => {
    let a = 0; for (let k = 0; k < r.length; k += 2) { const n = (k + 2) % r.length; a += r[k] * r[n + 1] - r[n] * r[k + 1]; }
    return t + (i ? -1 : 1) * Math.abs(a) / 2; }, 0), 0);
  const out = F.build(p, pcb, {date});
  assert.ok(Math.abs(covered(out, "Top coverlay") - (1200 - 1.2 * 1.2 - 4)) < 1e-6, "the pad and the footprint open the coverlay, the board's mask artwork does not");
  assert.ok(Math.abs(covered(out, "Bottom coverlay") - 1200) < 1e-6);
  assert.ok(out.warnings.some(w => /^The coverlay stays closed under 1 shape drawn on a solder mask layer.*To open the coverlay, use a pad, or a footprint/.test(w)), out.warnings.join("\n"));
  assert.ok(!out.warnings.some(w => /remove most of the coverlay/.test(w)));
  // A rigid stack that names neither mask nor coverlay gets the usual solder mask, so the answer is the same.
  const named = pcb.stackup;
  pcb.stackup = S.normalize({...named, layers: named.layers.filter(l => l.type !== "Solder Mask")});
  const implied = F.build(p, pcb, {date});
  assert.ok(Math.abs(covered(implied, "Top coverlay") - (1200 - 1.2 * 1.2 - 4)) < 1e-6, "a solder mask the stack does not name keeps the coverlay closed too");
  assert.ok(implied.warnings.some(w => /^The coverlay stays closed under 1 shape/.test(w)), implied.warnings.join("\n"));
  // The same shape on a flexible board without a solder mask opens the coverlay. The film is written all the same, with a warning.
  pcb.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], cu.slice(0, 1).concat(cu.at(-1)))});
  pcb.items[0] = shape("off", rect(-1, -1, 51, 41));
  const bare = F.build(p, pcb, {date});
  assert.equal(covered(bare, "Top coverlay"), 0); assert.ok(file(bare, ".GCT") && file(bare, ".GCB")); assert.deepEqual(check(file(bare, ".GCT")).issues, []);
  assert.ok(bare.warnings.some(w => /^Openings remove most of the coverlay\. What is left: Board top 0%\./.test(w)), bare.warnings.join("\n"));
  pcb.items[0] = shape("off", rect(10, 10, 20, 20));
  const window = F.build(p, pcb, {date});
  assert.ok(Math.abs(covered(window, "Top coverlay") - (2000 - 100 - 1.44 - 4)) < 1e-6); assert.ok(!window.warnings.some(w => /coverlay/.test(w)), window.warnings.join("\n"));
}
// ---- Mechanical and laser vias of one span that are both filled have a fill file each. ----
{
  const {p, pcb} = board("Fill");
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  const via = (id, x, more) => ({id, kind: "via", x, y: 5, diameter: .4, drill: .1, net: "A", fromLayer: "Top", toLayer: "Inner 1", ipc4761: "VII", ...more});
  pcb.items.push(via("a", 5, {microvia: true}), via("b", 10, {microvia: false}));
  const out = F.build(p, pcb, {date, viaFill: true}), names = out.files.map(f => f.name.toLowerCase());
  assert.equal(new Set(names).size, names.length); assert.equal(names.filter(n => /-viafill/.test(n)).length, 2);
}
// ---- The drill report names the origin the NC drill files use (drillOrigin), not the Gerber one.
{
  const {p, pcb} = board("Origins");
  pcb.outline = [[10, 10], [50, 10], [50, 40], [10, 40]];
  pcb.items.push({id: "v", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
  const out = F.build(p, pcb, {date, origin: "outline", drillOrigin: "absolute"}), report = file(out, "-DrillReport.txt");
  assert.match(file(out, "-Plated.TXT"), /^;ORIGIN=design origin$/m);
  assert.match(file(out, "-Plated.TXT"), /^X5\.0Y-5\.0$/m);
  assert.match(report, /Coordinates: design origin, viewed from the top/);
  assert.doesNotMatch(report, /lower-left/);
  assert.match(file(out, "-Fabrication-Readme.txt"), /NC drill coordinates: design origin/);
  // A shared drill origin follows the Gerber origin in every file.
  const shared = F.build(p, pcb, {date, origin: "outline"});
  assert.match(file(shared, "-Plated.TXT"), /^X-5\.0Y35\.0$/m);
  assert.match(file(shared, "-DrillReport.txt"), /Coordinates: lower-left corner of the board outline/);
}
// ---- A region that bridges its hole along one of its own edges (the PiDP-11 overlay logo):
// the bridge passes an outer vertex and back-tracks over the step to it.
// The writer splits the edge and drops the spike, so the contour is a valid cut-in (§4.10.3).
{
  const {p, pcb} = board("Bridge");
  const pts = [[0, 0], [0, 10], [8, 10], [8, 6], [9, 6], [3, 6], [2, 3], [5, 2], [3, 6], [9, 6], [9, 0]].map(q => [q[0] + 10, 30 - q[1]]);
  pcb.items.push({id: "logo", kind: "graphic", layer: "Silk", closed: true, fill: true, width: 0, points: pts});
  const gto = file(F.build(p, pcb, {date}), ".GTO");
  assert.deepEqual(check(gto).issues, []);
  assert.equal((gto.match(/G36\*/g) || []).length, 1);
  // The same contour without the defect is written vertex for vertex.
  const ok = [[0, 0], [0, 10], [8, 10], [8, 6], [9, 6], [9, 0]].map(q => [q[0] + 10, 30 - q[1]]);
  pcb.items.find(i => i.id === "logo").points = ok;
  const plain = file(F.build(p, pcb, {date}), ".GTO");
  assert.equal(plain.slice(plain.indexOf("G36*"), plain.indexOf("G37*")).split("\n").length, ok.length + 3);
}
// Isolated positive lands can be dropped only by an explicit output option.
{
  const {p,pcb,defs} = board("Inner lands");
  pcb.stackup = {version:1,layers:WaffleStackup.preset("4").layers};
  const via = (id,x,extra) => ({id,kind:"via",x,y:6,diameter:.6,drill:.3,layer:"Multi",net:"SIGNAL",...extra});
  const pad = (id,x,extra) => ({id,kind:"pad",x,y:6,w:1,h:1,shape:"round",drill:.4,layer:"Multi",number:id,plated:true,net:"FILL",...extra});
  const track = (id,x,dy) => ({id,kind:"track",layer:"Inner 1",width:.25,points:[[x-1,6+dy],[x+1,6+dy]]});
  const fill = PP.make([[17,4],[22,4],[22,9],[17,9]],{net:"FILL",layer:"Inner 1",connectStyle:"direct",removeDeadCopper:false});
  pcb.items.push(via("isolated",2),via("track-touch",6),via("uncertain-edge",10),via("clear-track",14),
    pad("filled",20),pad("isolated-pad",25),pad("unplated",29,{plated:false}),pad("slot",32,{slotLength:.8}),
    via("blind",35,{fromLayer:"Top",toLayer:"Inner 1"}),via("complex",38,{stackMode:"full",padStack:{"Inner 1":{diameter:.7}}}),
    via("overlap-a",41),via("overlap-b",41.55,{net:"OTHER"}),
    track("track-a",6,.41),track("track-b",10,.429),track("track-c",14,.44),fill);
  PP.apply(pcb,defs(),{project:p});
  const opts = {date,origin:"absolute"}, selected = {...opts,omitUnconnectedMidLayerPads:true};
  const before = F.build(p,pcb,opts), after = F.build(p,pcb,selected);
  const centres = text => parseGerber(typeof text === "string" ? text : new TextDecoder().decode(text)).flashes.map(row => row.x).sort((a,b) => a-b);
  assert.deepEqual(centres(file(before,".G1")),[2,6,10,14,20,25,29,32,35,38,41,41.55]);
  assert.deepEqual(centres(file(after,".G1")),[6,10,20,29,35,38,41,41.55]);
  assert.deepEqual(centres(file(after,".G2")),[29,38,41,41.55]);
  assert.ok(after.model.layers.get("Inner 1").some(row => row.t === "pour"));
  for (const ext of [".GTL",".GBL",".GTS",".GBS",".GM1","-Plated.TXT","-NonPlated.TXT"]) {
    assert.ok(file(before,ext));
    assert.equal(file(after,ext),file(before,ext),ext);
  }
  const J = WaffleOutputJobs;
  J.save(p,{name:"Production",outputs:[{kind:"gerber",options:{origin:"absolute",readme:false,omitUnconnectedMidLayerPads:true}}]});
  const saved = J.run(p,"Production",{date});
  assert.deepEqual(centres(saved.files.find(f => f.name.endsWith(".G1")).data),centres(file(after,".G1")));
  assert.equal(J.find(p,"Production").outputs[0].options.omitUnconnectedMidLayerPads,true);

  // A panel can add copper around a child and has a different contact graph.
  require("../../app/packages/panelize/panel.js");
  const P = WafflePanel, panel = P.create(p,{board:pcb.id,rows:1,cols:2,gapX:4,gapY:4});
  p.documents.push(panel);
  const array = P.build(p,panel,opts), guarded = P.build(p,panel,selected);
  assert.ok(guarded.warnings.some(w => w.includes("Panel output retains inner-layer lands")));
  assert.deepEqual(centres(file(guarded,".G1")),centres(file(array,".G1")));

  // True region arcs may reconstruct differently in the two writers. Keep
  // all candidate lands on that layer, and still analyse the other layer.
  const S = WaffleBoardShape, shape = S.circle(1,[40,15]), points = S.flattenContour(shape.contour);
  pcb.items.push({id:"curved-region",kind:"graphic",layer:"Inner 1",fill:true,closed:true,points,
    regionShape:{...shape,sig:S.signature(points)}});
  const uncertain = F.build(p,pcb,selected);
  assert.deepEqual(centres(file(uncertain,".G1")),centres(file(before,".G1")));
  assert.deepEqual(centres(file(uncertain,".G2")),centres(file(after,".G2")));
  assert.ok(uncertain.warnings.some(w => w.includes("copper contact could not be verified")));
}
// A footprint's slotted drill transforms with its copper when mirrored.
{
  const {p, pcb, defs} = board("Mirrored slot");
  const pad = {number: "1", x: 1, y: .5, w: 4, h: 2, shape: "rect", angle: 15,
    drill: .6, slotLength: 3, slotAngle: 20, layer: "Multi"};
  p.library.push({id: "slot-fp", name: "Slot", footprint: {pads: [pad], shapes: []}});
  const part = {id: "slot-part", kind: "part", def: "slot-fp", ref: "J1", x: 20, y: 20,
    angle: 30, mirror: true, layer: "Top", pinNets: {}};
  pcb.items.push(part);
  const out = F.build(p, pcb, {date, origin: "absolute"});
  const [slot] = parseExcellon(file(out, "-Plated.TXT")).slots;
  assert.ok(slot, "the mirrored footprint produces a plated slot");
  assert.equal(slot.d, pad.drill);
  const half = (pad.slotLength - pad.drill) / 2;
  const expected = [-half, half].map(n => {
    const [dx, dy] = A.rotate([n, 0], pad.angle + pad.slotAngle);
    const [x, y] = A.world([pad.x + dx, pad.y + dy], part);
    return [x, -y];
  });
  for (const [x, y] of expected)
    assert.ok([slot.a, slot.b].some(([u, v]) => Math.hypot(x - u, y - v) < .001),
      "the Excellon slot follows the reflected footprint axis");
  const [hole] = WaffleRules.kit.extract(pcb, defs()).holes;
  assert.ok(hole);
  for (const [x, y] of expected)
    assert.ok(hole.core.some(([u, v]) => Math.hypot(x - u, -y - v) < .000001),
      "DRC checks the same reflected slot as Excellon");
  assert.equal(WafflePCBAppearance.padTurn(pad, part), part.angle - pad.angle);
}
// Drill report and drill drawing separate slots by slot length while keeping one Excellon cutter tool.
{
  const {p, pcb} = board("Slot table");
  pcb.items.push(
    {id: "r1", kind: "pad", number: "1", x: 5, y: 10, w: 1.6, h: 1.6, shape: "round", drill: .8, layer: "Multi", plated: true},
    {id: "s1", kind: "pad", number: "2", x: 12, y: 10, w: 3.0, h: 1.6, shape: "oval", drill: .8, slotLength: 2.2, layer: "Multi", plated: true},
    {id: "s2", kind: "pad", number: "3", x: 20, y: 10, w: 4.0, h: 1.6, shape: "oval", drill: .8, slotLength: 3.2, layer: "Multi", plated: true}
  );
  const out = F.build(p, pcb, {date, origin: "absolute"});
  const drill = parseExcellon(file(out, "-Plated.TXT"));
  assert.equal(Object.keys(drill.tools).length, 1, "Excellon still uses one 0.8 mm cutter tool");
  const report = file(out, "-DrillReport.txt");
  assert.match(report, /T01\s+0\.800\s+1\s+yes\s+Component\s+cross/);
  assert.match(report, /T01\s+0\.800 x 2\.200 slot\s+1\s+yes\s+Component\s+x/);
  assert.match(report, /T01\s+0\.800 x 3\.200 slot\s+1\s+yes\s+Component\s+circle/);
  assert.match(report, /1 tool, 3 hits/);
  const map = parseGerber(file(out, ".GD1"));
  assert.ok(map.draws.some(d => d.points?.length === 2 && Math.abs(d.points[0][0] - 11.3) < .01 && Math.abs(d.points[1][0] - 12.7) < .01 && Math.abs(d.points[0][1] + 10) < .01), "drill drawing plots slot centerline");
}
// Contour arcs bridge sub-grid prev-tail to arc-head offsets before G02/G03 so verifyArcs stays clean.
{
  const {p, pcb} = board("Contour arc bridge"), S = WaffleBoardShape;
  S.apply(pcb, {
    contour: [
      {kind: "line", a: [10, 10], b: [15, 10]},
      {kind: "arc", c: [15.000005, 11], r: 1, start: 270, end: 360, ccw: false, a: [15.000005, 10], b: [16.000005, 11]},
      {kind: "line", a: [16.000005, 11], b: [16.000005, 20]},
      {kind: "line", a: [16.000005, 20], b: [10, 20]},
      {kind: "line", a: [10, 20], b: [10, 10]}
    ],
    cutouts: []
  });
  pcb.items.push(
    {id: "a1", kind: "track", layer: "Top", width: 0.25, points: [[25, 10], [25.0000004, 10]],
      arc: {kind: "arc", c: [25, 10], r: 0.0000004, start: 0, end: 90, ccw: true}},
    {id: "c0", kind: "graphic", layer: "Top", kindShape: "circle", shape: "circle", c: [30, 10], r: 0.0000001, width: 0.2}
  );
  const out = F.build(p, pcb, {date, layers: {GKO: true}});
  for (const ext of [".GKO", ".GTL"]) {
    const g = parseGerber(file(out, ext), {verifyArcs: true});
    assert.deepEqual(g.warnings, [], ext + " emits zero verifyArcs warnings");
  }
  assert.ok(parseGerber(file(out, ".GKO"), {verifyArcs: true}).arcDrawCount > 0);
}

// ---- Silk regions that touch or cross themselves plot as valid contours ----------
// From the e2e corpus: esp32c3-haptic's bottom-silk pixel logo, whose 1.2 x 0.6 mm hole meets
// its outline at one corner (Gerber §4.10.3: a contour must not touch itself), and a saved
// TrueType glyph of snes-tap that doubles back 8 µm across its own edge (a self-crossing).
// Both are written in dark polarity only: a line drawn earlier under the logo's hole, under the
// glyph and under a hole touching its outline at a vertex stays on the rendered film.
{
  const {p, pcb} = board("Pinch");
  const logo = [[30.3999773, -27.50001104], [30.3999773, -28.10000984], [31.5999749, -28.10000984], [31.5999749, -27.50001104], [32.1999737, -27.50001104],
    [32.1999737, -28.70000864], [31.5999749, -28.70000864], [31.5999749, -29.30000744], [34.5999689, -29.30000744], [34.5999689, -28.70000864],
    [33.3999713, -28.70000864], [33.3999713, -28.10000984], [32.7999725, -28.10000984], [32.7999725, -26.90001224], [33.3999713, -26.90001224],
    [33.3999713, -27.50001104], [33.9999701, -27.50001104], [33.9999701, -26.90001224], [34.5999689, -26.90001224], [34.5999689, -27.50001104],
    [36.9999641, -27.50001104], [36.9999641, -26.90001224], [35.7999665, -26.90001224], [35.7999665, -26.30001344], [36.9999641, -26.30001344],
    [36.9999641, -25.70001464], [36.3999653, -25.70001464], [36.3999653, -25.10001584], [35.7999665, -25.10001584], [35.7999665, -24.50001704],
    [35.1999677, -24.50001704], [35.1999677, -23.90001824], [33.9999701, -23.90001824], [33.9999701, -23.30001944], [34.5999689, -23.30001944],
    [34.5999689, -22.70002064], [33.3999713, -22.70002064], [33.3999713, -24.50001704], [34.5999689, -24.50001704], [34.5999689, -25.10001584],
    [33.3999713, -25.10001584], [33.3999713, -25.70001464], [34.5999689, -25.70001464], [34.5999689, -26.30001344], [33.3999713, -26.30001344],
    [33.3999713, -25.70001464], [32.7999725, -25.70001464], [32.7999725, -26.30001344], [32.1999737, -26.30001344], [32.1999737, -26.90001224],
    [31.5999749, -26.90001224], [31.5999749, -26.30001344], [30.9999761, -26.30001344], [30.9999761, -27.50001104]].map(([x, y]) => [x, y + 50]);
  const glyph = [[82.11141973608613, -89.57690663742983], [82.13642523835253, -89.57921768222225], [82.14469877791942, -89.5806043090977],
    [82.13624035478679, -89.58106651805618], [82.16970941584042, -89.57653687026304], [82.2, -89.2], [82.1, -89.2]].map(([x, y]) => [x - 60, y + 100]);
  const line = (id, layer, points) => ({id, kind: "graphic", layer, points, width: .2});
  pcb.items.push(line("under-hole", "Bottom silk", [[33, 24], [35, 24]]), line("under-glyph", "Silk", [[22.12, 10.3], [22.18, 10.3]]),
    {id: "logo", kind: "graphic", layer: "Bottom silk", points: logo, closed: true, fill: true, width: 0},
    {id: "glyph", kind: "graphic", layer: "Silk", points: glyph, closed: true, fill: true, width: 0},
    {id: "tie", kind: "graphic", layer: "Silk", points: [[40, 30], [44, 34], [44, 30], [40, 34]], closed: true, fill: true, width: 0});
  const out = F.build(p, pcb, {date, origin: "absolute"});
  for (const ext of [".GTO", ".GBO"]) assert.deepEqual(check(file(out, ext), {x2: true}).issues, [], ext);
  const gbo = file(out, ".GBO"), gto = file(out, ".GTO");
  for (const [name, text] of [["GBO", gbo], ["GTO", gto]]) assert.doesNotMatch(text, /%LPC/, name + " has no clear polarity");
  // Rendered film, model (x, y) at CAM (x, -y): ink where ink is, nothing in the hole but the line.
  const film = text => { const {shapes} = parseGerber(text); return (x, y) => rasterize(shapes, {x0: x - .005, y0: -y - .005, w: 1, h: 1, s: .01})[0]; };
  const bottom = film(gbo), top = film(gto);
  assert.equal(bottom(34, 24), 1, "the line under the logo's hole survives the logo");
  assert.equal(bottom(34, 24.2), 0, "the logo's corner-touching hole stays open");
  // Every 0.6 mm logo pixel (at its centre and off the line) is ink exactly where the source
  // outline (even-odd) or the line puts it.
  const evenOdd = (ring, x, y) => { let odd = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [px, py] = ring[i], [qx, qy] = ring[j]; if ((py > y) !== (qy > y) && x < qx + (y - qy) * (px - qx) / (py - qy)) odd = !odd; } return odd; };
  let pixels = 0;
  for (let i = 0; i < 11; i++) for (let j = 0; j < 11; j++) for (const dy of [0, .2]) {
    const x = 30.7 + .6 * i, y = 21 + .6 * j + dy, want = evenOdd(logo, x, y) || Math.abs(y - 24) < .1 && x > 33 && x < 35;
    assert.equal(bottom(x, y), want ? 1 : 0, "logo film at " + x.toFixed(2) + "," + y.toFixed(2));
    pixels += want;
  }
  assert.ok(pixels > 80, "the logo has ink");
  assert.equal(top(22.15, 10.3), 1, "the glyph and the line under it");
  assert.equal(top(22.15, 10.6), 1, "glyph ink");
  assert.deepEqual([top(41, 32), top(43, 32), top(42, 31), top(42, 33)], [1, 1, 0, 0], "bow tie: two lobes of ink");
  // The logo is fractured into hole-free pieces; the glyph and the bow tie are two ink loops each.
  assert.ok(gbo.match(/G36\*/g).length > 2, "the logo is written as pieces");
  assert.equal(gto.match(/G36\*/g).length, 4);
  // A region with holes whose hole meets the outline at a vertex (no cut-in can reach it) and an
  // ordinary hole, over a line drawn first: dark pieces only, and the line still shows in the hole.
  {
    const {p, pcb} = board("Touch"), model = F.analyse(p, pcb), silk = model.layers.get("Silk");
    silk.push({t: "stroke", points: [[21, 22], [25, 22]], width: .2},
      {t: "region", points: [[20, 20], [24, 20], [24, 22], [24, 24], [20, 24]], holes: [[[24, 22], [22, 21], [22, 23]], [[20.5, 20.5], [21.5, 20.5], [21.5, 21.5], [20.5, 21.5]]]});
    const layer = F.gerberLayers(model).find(row => row.key === "Silk"), text = F.gerber(model, layer, F.settle({date, origin: "absolute"})).content;
    assert.deepEqual(check(text, {x2: true}).issues, [], "touching hole");
    assert.doesNotMatch(text, /%LPC/);
    const lit = film(text);
    assert.equal(lit(23, 22), 1, "the line under the touching hole survives");
    assert.equal(lit(23, 22.35), 0, "the touching hole stays open");
    assert.equal(lit(21, 21), 0, "the ordinary hole stays open");
    for (const [x, y] of [[20.2, 22], [23.8, 20.4], [23.8, 23.6], [22, 20.2], [21, 23.5]]) assert.equal(lit(x, y), 1, "ink at " + x + "," + y);
    const pieces = F.fracture([[0, 0], [10, 0], [10, 10], [6, 10], [5, 5], [4, 10], [0, 10]], [[[5, 5], [7, 2], [3, 2]]]);
    assert.ok(pieces.length >= 2 && pieces.every(r => F.simpleLoops(r) === null), "fracture gives simple pieces");
  }
  // A stroke that plots to one point is written as a flash, and the stats count what the film holds.
  {
    const {p, pcb} = board("Dot"), model = F.analyse(p, pcb), silk = model.layers.get("Silk");
    silk.push({t: "stroke", points: [[21, 22], [21, 22.0000001]], width: .2}, {t: "stroke", points: [[21, 23], [25, 23]], width: .2});
    const layer = F.gerberLayers(model).find(row => row.key === "Silk"), out = F.gerber(model, layer, F.settle({date, origin: "absolute"}));
    const read = parseGerber(out.content);
    assert.match(out.content, /^X21000000Y-22000000D03\*$/m, "the one-point stroke is a flash");
    assert.equal(out.stats.flashes, read.flashCount, "stats count the one-point stroke as the flash the reader sees");
  }
  // Simple contours are untouched, and cut-ins are not split.
  assert.equal(F.simpleLoops([[0, 0], [10, 0], [10, 10], [0, 10]]), null);
  assert.equal(F.simpleLoops([[0, 0], [10, 0], [10, 5], [7, 5], [7, 3], [3, 3], [3, 7], [7, 7], [7, 5], [10, 5], [10, 10], [0, 10]]), null);
  const bow = F.simpleLoops([[0, 0], [4, 4], [4, 0], [0, 4]]);
  assert.deepEqual(bow.map(l => l.hole), [false, false]);
  assert.ok(bow.every(l => l.points.some(q => q[0] === 2 && q[1] === 2)), "both loops end at the crossing");
  // A hole that shares a vertex with its outline gets no cut-in (it would touch there).
  const notch = [[0, 0], [10, 0], [10, 10], [6, 10], [5, 5], [4, 10], [0, 10]], touching = [[5, 5], [7, 2], [3, 2]], apart = [[1, 6], [2, 6], [2, 7]];
  const c = F.cutIns(notch, [touching, apart]);
  assert.deepEqual([c.failed, c.contained.length], [[touching], 1]);
}

// ---- Flash holes and macro exposure off are transparent ----------------------
// Ucamco Gerber Layer Format Specification 2024.05, 4.4.6 (Transparency of Holes) and 4.5.1
// (Exposure Parameter): they shape only the flashed aperture; copper under them stays.
{
  const head = "%FSLAX46Y46*%\n%MOMM*%\n%ADD10R,2X2*%\n";
  const at = (shapes, x, y) => rasterize(shapes, {x0: x - .005, y0: y - .005, w: 1, h: 1, s: .01})[0];
  const film = (apertures, flash = "D11*\nX0Y0D03*\n") => parseGerber(head + apertures + "D10*\nX0Y0D03*\n" + flash + "M02*").shapes;
  const round = film("%ADD11C,1X0.5*%\n"), square = film("%ADD11R,1X1X0.5*%\n"), oval = film("%ADD11O,1.5X1X0.5*%\n"), hex = film("%ADD11P,1.2X6X0X0.5*%\n");
  for (const [name, shapes] of [["circle", round], ["rectangle", square], ["obround", oval], ["polygon", hex]]) {
    assert.equal(at(shapes, 0, 0), 1, name + " hole: the rectangle beneath shows through");
    assert.equal(at(shapes, .9, .9), 1, name + ": the rectangle outside the flash");
  }
  const lone = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ADD11C,1X0.5*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(lone, 0, 0), at(lone, .4, 0), at(lone, .6, 0)], [0, 1, 0], "a lone holed flash is a ring");
  // A hole that does not fit strictly inside its aperture is invalid (4.4.6): warn, draw nothing.
  for (const ad of ["C,0.5X1.0", "C,0.5X0.5", "R,1X0.6X0.6", "O,1.5X0.6X0.6", "P,1.2X6X0X1.1"]) {
    const bad = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ADD11" + ad + "*%\nD11*\nX0Y0D03*\nX3000000Y0D03*\nM02*");
    assert.deepEqual([bad.shapes.length, bad.warnings.length], [0, 1], ad + ": nothing drawn, one warning for the aperture");
    assert.match(bad.warnings[0], /D11/);
  }
  const mirrored = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ADD11R,1X1X0.5*%\n%LMX*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(mirrored, 0, 0), at(mirrored, .4, .4)], [0, 1], "a mirrored holed flash keeps its hole");
  const donut = film("%AMDONUT*1,1,1,0,0*1,0,0.5,0,0*%\n%ADD11DONUT*%\n");
  assert.equal(at(donut, 0, 0), 1, "macro exposure off: the rectangle beneath shows through");
  const ring = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%AMDONUT*1,1,1,0,0*1,0,0.5,0,0*%\n%ADD11DONUT*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(ring, 0, 0), at(ring, .4, 0), at(ring, .6, 0)], [0, 1, 0], "the macro's own image has the hole");
  // Exposure off clears only earlier primitives of the same macro: a later dark one fills again,
  // a clear line overshooting the disc adds nothing outside it.
  const target = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%AMT*1,1,2,0,0*1,0,1,0,0*1,1,0.4,0,0*21,0,3,0.2,0,0,0*%\n%ADD11T*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(target, 0, .15), at(target, .35, .15), at(target, .75, .15), at(target, .75, 0), at(target, 1.3, 0)], [1, 0, 1, 0, 0]);
  // A clear flash with a hole clears the aperture's ring only.
  const clear = parseGerber(head + "%ADD11C,1X0.5*%\nD10*\nX0Y0D03*\n%LPC*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(clear, 0, 0), at(clear, .4, 0), at(clear, .8, 0)], [1, 0, 1], "a clear holed flash leaves the hole dark");
  const macro = "%AMDONUT*1,1,1,0,0*1,0,0.5,0,0*%\n%ADD11DONUT*%\n";
  const clearMacro = parseGerber(head + macro + "D10*\nX0Y0D03*\n%LPC*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(clearMacro, 0, 0), at(clearMacro, .4, 0), at(clearMacro, .8, 0)], [1, 0, 1], "a clear macro flash leaves its hole dark");
  // The macro's primitives follow the object transformation and step and repeat.
  const notched = "%AMN*1,1,1,0,0*21,0,0.2,0.2,0.25,0,0*%\n%ADD11N*%\n";
  const turned = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n" + notched + "%LR90*%\nD11*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(turned, 0, .25), at(turned, .25, 0)], [0, 1], "a rotated macro turns its exposure-off notch");
  const blocked = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n" + notched + "%ABD12*%\nD11*\nX0Y0D03*\n%AB*%\n%LMX*%\nD12*\nX0Y0D03*\nM02*").shapes;
  assert.deepEqual([at(blocked, -.25, 0), at(blocked, .25, 0)], [0, 1], "a mirrored block mirrors its macro's notch");
  const stepped = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n" + macro + "%SRX2Y1I3J0*%\nD11*\nX0Y0D03*\n%SR*%\nM02*").shapes;
  assert.deepEqual([at(stepped, 3, 0), at(stepped, 3.4, 0), at(stepped, 3.8, 0)], [0, 1, 0], "a stepped macro flash moves with its hole");
  // Hover reports what shows: the flash on its ring, the rectangle through its hole.
  const g = parseGerber(head + macro + "D10*\nX0Y0D03*\nD11*\nX5000000Y0D03*\nM02*");
  const P = WaffleGerberParser, hover = pt => P.hitInspect({name: "t.gbr", kind: "gerber", parsed: g, shapes: g.shapes}, pt, .01);
  assert.deepEqual([hover([5.4, 0])?.kind, hover([5, 0]), hover([.4, 0])?.aperture], ["Flash", null, "D10 Rect 2×2"]);
  // The GPU canvas draws a flash group as hole-punched polygons, so holes stay transparent on GPU too.
  const flatDonut = P.flatShapes(donut);
  assert.deepEqual(flatDonut.map(sh => sh.k + (sh.dark ? "+" : "-")), ["poly+", "poly+"]);
  assert.equal(at(flatDonut, 0, 0), 1, "flattened macro hole keeps the rectangle beneath visible");
}

console.log("fab-regressions: ok");
