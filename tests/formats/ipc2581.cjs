"use strict";
// IPC-2581 rev C (default) and rev B export (app/packages/fab-outputs/ipc2581.js): well-formed XML, the structural
// checker, round trip against the Gerber and drill outputs, stack-up,
// drill spans, arcs, impedance specs and the XML reader's error handling.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "vectorize", "pcb-text-rich", "pcb-text", "stackup", "impedance", "altium-rules", "rules", "viastack",
  "board-shape", "board-shape-editing", "rigid-flex", "polygon-pour", "bom", "fab-outputs", "ipc2581"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, F = WaffleFabOutputs, X = WaffleIPC2581, S = WaffleBoardShape, date = new Date(2026, 10, 18, 10, 30, 0);
const all = (node, name, out = []) => { if (node.name === name) out.push(node); for (const c of node.children) all(c, name, out); return out; };
const child = (node, name) => node.children.find(c => c.name === name);

// ---- Sample board: round trip against the Gerber and drill files -------------
const project = WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb"), frozen = JSON.stringify(project);
const r = X.build(project, doc, {date});
assert.equal(JSON.stringify(project), frozen, "export never modifies the design");
assert.equal(r.name, "Sensor board.ipc2581.xml");
assert.equal(r.revision, "C");
const tree = X.parse(r.content), c = X.check(r.content);
assert.deepEqual(c.errors, []); assert.ok(c.ok); assert.deepEqual(c.warnings, []);
assert.equal(tree.name, "IPC-2581"); assert.equal(tree.attrs.revision, "C"); assert.equal(tree.attrs.xmlns, "http://webstds.ipc.org/2581");
assert.deepEqual(tree.children.map(n => n.name), ["Content", "LogisticHeader", "HistoryRecord", "Bom", "Ecad"]);
assert.match(r.content, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<IPC-2581 /);
assert.equal(X.build(project, doc, {date}).content, r.content, "deterministic for a fixed date");

const fab = F.build(project, doc, {date}), gerberOf = ext => fab.files.find(f => f.name.endsWith("." + ext));
const byLayer = c.counts.byLayer;
for (const [ext, layer] of [["GTL", "TOP"], ["GBL", "BOTTOM"], ["GTS", "SOLDERMASK_TOP"], ["GBS", "SOLDERMASK_BOTTOM"], ["GTP", "SOLDERPASTE_TOP"]])
  assert.equal(byLayer[layer].pads, gerberOf(ext).stats.flashes, ext + " flashes = " + layer + " pads");
const parts = doc.items.filter(i => i.kind === "part"), tracks = doc.items.filter(i => i.kind === "track");
assert.equal(c.counts.components, parts.length);
assert.equal(byLayer.TOP.lines + byLayer.BOTTOM.lines, tracks.length, "every track is a Line or Polyline");
const drills = fab.files.filter(f => f.kind === "drill").reduce((n, f) => n + f.stats.hits, 0);
assert.equal(c.counts.holes, drills, "every drill hit is a Hole");
assert.equal(byLayer.DRILL_PTH_TOP_BOTTOM.holes + byLayer.DRILL_NPTH_TOP_BOTTOM.holes, drills);
const pinNets = new Set();
for (const p of parts) for (const pad of project.library.find(d => d.id === p.def).footprint.pads) { const n = p.pinNets?.[pad.number] ?? pad.net; if (n) pinNets.add(n); }
assert.equal(c.counts.logicalNets, pinNets.size);
assert.equal(c.counts.packages, new Set(parts.map(p => p.def)).size);
// Component placement matches the pick-and-place file (same origin, Y up, CCW rotation).
const pnp = fab.files.find(f => f.kind === "pnp").content.split("\r\n"), comps = all(tree, "Component");
for (const comp of comps) {
  const row = pnp.find(l => l.startsWith("\"" + comp.attrs.refDes + "\"")).split(",").map(s => s.replace(/"/g, ""));
  const at = child(comp, "Location").attrs, rot = child(comp, "Xform")?.attrs.rotation ?? "0";
  assert.ok(Math.abs(+at.x - +row[4]) < 1e-4 && Math.abs(+at.y - +row[5]) < 1e-4, comp.attrs.refDes + " location");
  assert.equal(+rot, +row[6], comp.attrs.refDes + " rotation");
}
// Pads carry their pin and net; every PinRef resolves (the checker verifies the package pins).
const padsTop = all(all(tree, "LayerFeature").find(n => n.attrs.layerRef === "TOP"), "Pad");
assert.equal(padsTop.filter(p => child(p, "PinRef")).length, byLayer.TOP.pads - doc.items.filter(i => i.kind === "via").length - doc.items.filter(i => i.kind === "pad" && !(i.drill >= Math.min(i.w, i.h))).length);
const sets = all(tree, "Set");
assert.ok(sets.some(s => s.attrs.net === "GND" && s.attrs.padUsage === "VIA"));
assert.ok(sets.some(s => s.attrs.net === "GND" && s.attrs.padUsage === "TERMINATION"));
// Stack-up: copper and dielectric with Dk/Df, thickness sums.
const stackup = all(tree, "StackupLayer");
assert.deepEqual(stackup.map(s => s.attrs.layerOrGroupRef), ["SOLDERMASK_TOP", "TOP", "DIELECTRIC_1", "BOTTOM", "SOLDERMASK_BOTTOM"]);
const sum = stackup.reduce((s, l) => s + +l.attrs.thickness, 0);
assert.ok(Math.abs(sum - +all(tree, "Stackup")[0].attrs.overallThickness) < 1e-5);
const diel = all(tree, "Spec").find(s => s.attrs.name === "SPEC_DIELECTRIC_1");
assert.equal(all(diel, "Dielectric").find(d => d.attrs.type === "DIELECTRIC_CONSTANT").children[0].attrs.value, "4.8");
// BOM ties to the components.
assert.equal(all(tree, "RefDes").length, parts.length);
assert.deepEqual(new Set(comps.map(x => x.attrs.part)), new Set(all(tree, "BomItem").map(b => b.attrs.OEMDesignNumberRef)));
// Python's XML parser agrees it is well-formed (checked in development); here a second, independent reader:
assert.equal(r.content.match(/<[A-Za-z]/g).length, all(tree, "IPC-2581").length + tree.children.reduce(function n(s, x) { return s + 1 + x.children.reduce(n, 0); }, 0));

// ---- 4-layer board: inner planes, blind via, back-drill, arcs, escaping ---------
{
  const p = A.project("Four & <more>", WaffleParts.catalogue), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = "Board \"4L\" & co";
  const shape = S.addCutout(S.rect({x: 0, y: 0, width: 50, height: 30, corners: {bl: {style: "radius", size: 3}, br: {style: "radius", size: 3}, tr: {style: "radius", size: 3}, tl: {style: "radius", size: 3}}}), S.circle(3, [20, -15]).contour);
  S.apply(pcb, shape);
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  pcb.items.push({id: "v1", kind: "via", x: 5, y: -5, diameter: .6, drill: .3, layer: "Multi", net: "GND"},
    {id: "v2", kind: "via", x: 8, y: -5, diameter: .5, drill: .2, net: "SIG", fromLayer: "Top", toLayer: "Inner 1"},
    {id: "v3", kind: "via", x: 11, y: -5, diameter: .6, drill: .3, net: "CLK", backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .15, diameter: .5}},
    {id: "t1", kind: "track", layer: "Inner 2", width: .15, net: "CLK", points: [[11, -5], [30, -5], [30, -20]]},
    {id: "m1", kind: "graphic", layer: "Mechanical 3", width: .1, points: [[2, -25], [8, -25]]});
  const out = X.build(p, pcb, {date}), chk = X.check(out.content), t = X.parse(out.content);
  assert.deepEqual(chk.errors, []);
  const layers = all(t, "Layer").map(l => l.attrs.name + ":" + l.attrs.layerFunction);
  for (const l of ["TOP:SIGNAL", "INNER_1:PLANE", "INNER_2:PLANE", "BOTTOM:SIGNAL", "DIELECTRIC_1:DIELPREG", "DIELECTRIC_2:DIELCORE", "DIELECTRIC_3:DIELPREG"]) assert.ok(layers.includes(l), l + " in " + layers);
  // A mechanical film is a layer for people to read.
  assert.ok(layers.includes("MECHANICAL_3:DOCUMENT"), layers.join()); assert.equal(chk.counts.byLayer.MECHANICAL_3?.lines, 1);
  const spans = all(t, "Layer").filter(l => l.attrs.layerFunction === "DRILL").map(l => l.attrs.name + " " + child(l, "Span").attrs.fromLayer + "-" + child(l, "Span").attrs.toLayer);
  assert.ok(spans.includes("DRILL_PTH_TOP_BOTTOM TOP-BOTTOM"), spans.join());
  assert.ok(spans.some(s => /^DRILL_PTH_TOP_INNER_1 TOP-INNER_1$/.test(s)), "blind via span " + spans.join());
  assert.ok(spans.some(s => /^DRILL_BACKDRILL_\w+ BOTTOM-INNER_2$/.test(s)), "back-drill from the bottom " + spans.join());
  assert.ok(out.warnings.some(w => /Back-drills/.test(w)));
  assert.equal(chk.counts.byLayer.INNER_2.lines, 1);
  const curves = all(child(all(t, "Step")[0], "Profile"), "PolyStepCurve");
  assert.equal(curves.length, 4 + 2, "four rounded corners and a circular cutout (two arcs or more)");
  assert.equal(all(child(all(t, "Step")[0], "Profile"), "Cutout").length, 1);
  assert.equal(all(t, "Step")[0].attrs.name, "Board_4L_co");
  assert.match(out.content, /<Ecad name="Board_4L_co">/);
  // Plane layers come from the stack even when empty; via lands are plotted on them.
  assert.equal(chk.counts.byLayer.INNER_1.pads, 3, "through, blind and back-drilled vias land on Inner 1");
  // Inches.
  const inch = X.build(p, pcb, {date, units: "in"});
  assert.ok(X.check(inch.content).ok);
  assert.match(inch.content, /<CadHeader units="INCH">/);
  assert.match(inch.content, /<Hole name="H1" diameter="0.011811[0-9]*"/);
  // Impedance specs (opt-in): controlled tracks reference an Impedance Spec.
  pcb.stackup.impedanceProfiles = [{id: "se50", name: "SE 50", type: "single", target: 50, tolerance: 10, layers: {"Inner 2": {enabled: true}}}];
  const rules = WaffleRules.create(); rules.list.find(x => x.type === "width").impedanceProfile = "se50"; WaffleRules.store(pcb, p, rules);
  const z = X.build(p, pcb, {date, impedance: true}), zt = X.parse(z.content);
  assert.ok(X.check(z.content).ok, X.check(z.content).errors.join("\n"));
  const spec = all(zt, "Spec").find(s => /^IMPEDANCE_se50_50_/.test(s.attrs.name));
  assert.ok(spec, "impedance spec");
  assert.equal(all(spec, "Impedance")[0].children[0].attrs.value, "50");
  assert.ok(all(zt, "Set").some(s => s.attrs.net === "CLK" && child(s, "SpecRef")?.attrs.id === spec.attrs.name));
  assert.ok(!/IMPEDANCE_/.test(X.build(p, pcb, {date}).content), "impedance specs are opt-in");
}

// ---- The reader rejects malformed XML -------------------------------------------
for (const [bad, why] of [["<a><b></a>", /does not match/], ["<a x=\"1\" x=\"2\"/>", /duplicate attribute/], ["<a x=1/>", /not quoted/], ["<a>&nbsp;</a>", /entity/],
  ["<a/><b/>", /more than one root/], ["<a>", /unclosed/], ["text<a/>", /outside the root/], ["<a x=\"<\"/>", /'<'/], ["", /no root/]]) {
  assert.throws(() => X.parse(bad), why, bad);
  assert.equal(X.check(bad).ok, false);
}
assert.deepEqual(X.parse("<a b='&amp;&#65;&#x42;'><!-- c --><d/></a>").attrs, {b: "&AB"});

// ---- The checker catches schema slips -------------------------------------------
const ipcProfile = '<IPC-2581 xmlns="http://webstds.ipc.org/2581" revision="B">\n<Content><DictionaryStandard units="MILLIMETER">\n<EntryStandard><Circle diameter="1"/></EntryStandard>\n</DictionaryStandard></Content>\n</IPC-2581>';
assert.ok(X.check(ipcProfile).errors.includes("line 3: <EntryStandard> needs the id attribute"));
assert.match(X.check(ipcProfile.replace("<EntryStandard>", '<EntryStandard id="&#12oops;">')).errors[0], /XML line 3: bad entity reference/);
const mutate = (from, to) => { assert.equal(r.content.split(from).length, 2, "unique anchor " + from); return X.check(r.content.replace(from, to)); };
assert.match(mutate("<FunctionMode mode=\"ASSEMBLY\" level=\"3\"/>", "<FunctionMode mode=\"BUILD\" level=\"3\"/>").errors[0], /mode="BUILD".*not one of/);
assert.match(mutate("<Role id=\"Owner\" roleFunction=\"SENDER\"/>", "<Role id=\"Owner\"/>").errors[0], /needs the roleFunction attribute/);
assert.match(mutate("<Datum x=\"0\" y=\"0\"/>", "").errors.join(), /needs a <Datum> child/);
assert.match(mutate("<LogisticHeader>", "<LogisticHeader><Bogus/>").errors.join(), /unexpected element <Bogus>/);
{
  const comp = r.content.match(/<Component refDes="R1" packageRef="[^"]+"/)[0];
  assert.match(mutate(comp, comp.replace(/packageRef="[^"]+"/, "packageRef=\"NOPE\"")).errors.join(), /unknown package "NOPE"/);
  assert.match(X.check(r.content.replace(/<PinRef componentRef="R1" pin="1"\/>/g, "<PinRef componentRef=\"R1\" pin=\"9\"/>")).errors.join(), /unknown component pin "R1 pin 9"/);
  const hole = r.content.match(/<Hole name="H1" diameter="[^"]+"/)[0];
  assert.match(mutate(hole, hole.replace(/diameter="[^"]+"/, "diameter=\"-1\"")).errors.join(), /diameter on <Hole> must be greater than zero/);
  const prof = r.content.match(/<Profile><Polygon><PolyBegin x="([^"]+)" y="([^"]+)"\/>/);
  assert.match(mutate(prof[0], prof[0].replace("x=\"" + prof[1] + "\"", "x=\"" + (+prof[1] + 1) + "\"")).errors.join(), /must end where it begins/);
  // Order: Component before Package is rejected.
  const step = r.content.slice(r.content.indexOf("<Step "), r.content.indexOf("</Step>"));
  const firstPkg = step.match(/<Package [\s\S]*?<\/Package>/)[0];
  const swapped = r.content.replace(firstPkg, "").replace(/(<\/Component>|<Component [^>]*\/>)(?![\s\S]*<Component )/, m => m + firstPkg);
  assert.match(X.check(swapped).errors.join(), /not allowed here in <Step>/);
}

// ---- Speed: a dense board ---------------------------------------------------------
{
  const p = A.project("Dense", WaffleParts.catalogue), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [200, 0], [200, 200], [0, 200]];
  for (let i = 0; i < 4000; i++) pcb.items.push({id: "v" + i, kind: "via", x: 1 + (i % 100) * 2, y: 1 + Math.floor(i / 100) * 2, diameter: .5, drill: .25, layer: "Multi", net: "N" + (i % 40)});
  for (let i = 0; i < 6000; i++) pcb.items.push({id: "t" + i, kind: "track", layer: i % 2 ? "Top" : "Bottom", width: .15, net: "N" + (i % 40), points: [[1 + (i % 100) * 2, 1.5 + Math.floor(i / 100) * 2], [2 + (i % 100) * 2, 1.5 + Math.floor(i / 100) * 2]]});
  let t0 = Date.now();
  const big = X.build(p, pcb, {date});
  const ms = Date.now() - t0;
  t0 = Date.now();
  const bc = X.check(big.content);
  const checkMs = Date.now() - t0;
  assert.ok(bc.ok, bc.errors.slice(0, 3).join("\n"));
  assert.equal(bc.counts.holes, 4000);
  assert.ok(ms < 4000 && checkMs < 4000, "build " + ms + " ms, check " + checkMs + " ms");
  console.log("PASS ipc2581: sample round trip, 4-layer stack, spans, arcs, impedance, reader and checker errors; 10k objects build " + ms + " ms, check " + checkMs + " ms, " + (big.content.length / 1048576).toFixed(1) + " MB");
}

// ---- Unnumbered exposed pad and thermalVia / kind:"via" footprint pads ------
{
  const p = A.project("UnnumberedThermalIPC", []), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  p.library.push({
    id: "qfn-ep", name: "QFN-EP", prefix: "U",
    symbol: {pins: [{number: "1", name: "IN", x: -2.54, y: 0}], shapes: []},
    footprint: {
      name: "QFN_EP",
      pads: [
        {number: "1", x: -2, y: 0, w: .6, h: 1, shape: "rect", layer: "Top"},
        {number: "", x: 0, y: 0, w: 2.4, h: 2.4, shape: "rect", layer: "Top"},
        {number: "", x: -.6, y: 0, w: .5, h: .5, diameter: .5, drill: .25, shape: "circle", layer: "Multi", plated: true, thermalVia: true, net: "GND"},
        {kind: "via", x: .6, y: 0, w: .5, h: .5, diameter: .5, drill: .25, shape: "round", layer: "Multi", net: "GND"}
      ],
      shapes: []
    }
  });
  pcb.items.push({id: "u1", kind: "part", def: "qfn-ep", ref: "U1", value: "QFN", x: 15, y: 10, angle: 0, layer: "Top", pinNets: {"1": "SIG", "": "GND"}});
  const out = X.build(p, pcb, {date}), chk = X.check(out.content), t = X.parse(out.content);
  assert.deepEqual(chk.errors, []);
  assert.ok(chk.ok);
  const pkgPins = all(all(t, "Package")[0], "Pin").map(pin => pin.attrs.number);
  assert.deepEqual(pkgPins, ["1", "UNNUMBERED"]);
  const gndNet = all(t, "LogicalNet").find(n => n.attrs.name === "GND");
  assert.ok(gndNet, "GND LogicalNet present");
  assert.deepEqual(all(gndNet, "PinRef").map(pr => [pr.attrs.componentRef, pr.attrs.pin]), [["U1", "UNNUMBERED"]]);
  const topLayer = all(t, "LayerFeature").find(n => n.attrs.layerRef === "TOP");
  const topPinRefs = all(topLayer, "Pad").map(pad => child(pad, "PinRef")?.attrs).filter(Boolean);
  assert.deepEqual(topPinRefs.map(a => [a.componentRef, a.pin]), [["U1", "1"], ["U1", "UNNUMBERED"]]);
  const gndViaSets = all(topLayer, "Set").filter(s => s.attrs.net === "GND" && s.attrs.padUsage === "VIA");
  assert.equal(gndViaSets.reduce((n, s) => n + all(s, "Pad").length, 0), 2, "thermalVia and kind:'via' share padUsage=VIA");
  assert.equal(all(all(t, "PhyNet").find(n => n.attrs.name === "GND"), "PhyNetPoint").filter(pt => pt.attrs.via === "true" && pt.attrs.netNode === "MIDDLE").length, 4);
  assert.equal(all(all(t, "LayerFeature").find(n => n.attrs.layerRef === "DRILL_PTH_TOP_BOTTOM"), "Hole").filter(h => h.attrs.platingStatus === "VIA").length, 2);

  // Omitted / null pad.number also normalizes to UNNUMBERED across Package, LogicalNet, and <Pad> <PinRef>.
  const p2 = A.project("NullNumberedIPC", []), pcb2 = p2.documents.find(d => d.kind === "pcb");
  pcb2.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  p2.library.push({
    id: "qfn-null", name: "QFN-NULL", prefix: "U",
    symbol: {pins: [{number: "1", name: "IN", x: -2.54, y: 0}], shapes: []},
    footprint: {
      name: "QFN_NULL",
      pads: [
        {number: "1", x: -2, y: 0, w: .6, h: 1, shape: "rect", layer: "Top"},
        {number: null, x: 0, y: 0, w: 2.4, h: 2.4, shape: "rect", layer: "Top"},
        {x: 3, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top", net: "AUX"}
      ],
      shapes: []
    }
  });
  pcb2.items.push({id: "u2", kind: "part", def: "qfn-null", ref: "U2", value: "QFN", x: 15, y: 10, angle: 0, layer: "Top", pinNets: {"1": "SIG", "": "GND"}});
  const out2 = X.build(p2, pcb2, {date}), chk2 = X.check(out2.content), t2 = X.parse(out2.content);
  assert.deepEqual(chk2.errors, []);
  assert.deepEqual(all(all(t2, "Package")[0], "Pin").map(pin => pin.attrs.number), ["1", "UNNUMBERED", "UNNUMBERED'"]);
  assert.deepEqual(all(all(t2, "LogicalNet").find(n => n.attrs.name === "GND"), "PinRef").map(pr => [pr.attrs.componentRef, pr.attrs.pin]), [["U2", "UNNUMBERED"], ["U2", "UNNUMBERED'"]]);
  const topPinRefs2 = all(all(t2, "LayerFeature").find(n => n.attrs.layerRef === "TOP"), "Pad").map(pad => child(pad, "PinRef")?.attrs).filter(Boolean);
  assert.deepEqual(topPinRefs2.map(a => [a.componentRef, a.pin]), [["U2", "1"], ["U2", "UNNUMBERED"], ["U2", "UNNUMBERED'"]]);
  console.log("PASS ipc2581 unnumbered exposed pad and thermalVia checks.");
}

// ---- Polygon/Cutout closure: arc/line drift, zero-length/sliver segments, 360° circle ----
{
  const polyChildren = node => node.children;
  const checkClosed = node => {
    const pts = polyChildren(node);
    assert.ok(pts.length >= 2, node.name + " has at least PolyBegin + 1 step");
    assert.equal(pts[0].name, "PolyBegin");
    assert.equal(pts.at(-1).attrs.x, pts[0].attrs.x, node.name + " closes X");
    assert.equal(pts.at(-1).attrs.y, pts[0].attrs.y, node.name + " closes Y");
    return pts;
  };

  // 1. Arc-ending boardShape.contour with 1e-6 mm drift + single 360° circle arc cutout.
  {
    const p = A.project("ArcDrift1um", []), pcb = p.documents.find(d => d.kind === "pcb");
    const contour = [
      S.line([3, 0], [20, 0]),
      S.line([20, 0], [20, -20]),
      S.line([20, -20], [0, -20]),
      S.line([0, -20], [0, -3]),
      S.arc([3 + 1e-6, -3], 3, 180, 270, true)
    ];
    const circle360 = [S.arc([10, -10], 2, 0, 0, false)];
    const flat = S.flattenContour(contour);
    pcb.outline = flat;
    pcb.boardShape = {version: 1, contour, cutouts: [circle360], sig: S.signature(flat)};
    const out = X.build(p, pcb, {date, origin: "board"}), chk = X.check(out.content), t = X.parse(out.content);
    assert.deepEqual(chk.errors, []);
    assert.ok(chk.ok);
    const prof = child(all(t, "Step")[0], "Profile");
    const pg = checkClosed(child(prof, "Polygon"));
    // PolyBegin + 4 lines + 1 curve + 1 closing PolyStepSegment = 7 children; curve endpoint stays drifted by 1e-6 mm.
    assert.equal(pg.length, 7);
    assert.equal(pg[5].name, "PolyStepCurve");
    assert.ok(Math.abs(+pg[5].attrs.x - +pg[0].attrs.x - 1e-6) < 1e-9);
    assert.equal(pg[5].attrs.y, pg[0].attrs.y);
    assert.equal(pg[6].name, "PolyStepSegment");
    assert.equal(pg[6].attrs.x, pg[0].attrs.x);
    assert.equal(pg[6].attrs.y, pg[0].attrs.y);
    // Full 360° circle arc cutout: not skipped, emits PolyBegin + single PolyStepCurve.
    const co = checkClosed(child(prof, "Cutout"));
    assert.equal(co.length, 2);
    assert.equal(co[1].name, "PolyStepCurve");
    assert.equal(co[1].attrs.clockwise, "true");
    assert.equal(co[1].attrs.x, co[0].attrs.x);
    assert.equal(co[1].attrs.y, co[0].attrs.y);
  }

  // 2. Arc-ending paste & copper contour regions with 5e-3 mm (5 µm) drift and arc-drifting cutout.
  {
    const p = A.project("ArcDrift5um", []), pcb = p.documents.find(d => d.kind === "pcb");
    pcb.outline = [[0, 0], [30, 0], [30, -30], [0, -30]];
    const makeDriftedContour = (ox, oy) => [
      S.line([ox + 5, oy - 5], [ox + 15, oy - 5]),
      S.line([ox + 15, oy - 5], [ox + 15, oy - 15]),
      S.line([ox + 15, oy - 15], [ox + 2, oy - 15]),
      S.line([ox + 2, oy - 15], [ox + 2, oy - 8]),
      S.arc([ox + 5 + 5e-3, oy - 8], 3, 180, 270, true)
    ];
    const cuContour = makeDriftedContour(0, 0);
    const cuHole = [
      S.line([7, -8], [11, -8]),
      S.line([11, -8], [11, -12]),
      S.line([11, -12], [6, -12]),
      S.line([6, -12], [6, -9]),
      S.arc([7 + 5e-3, -9], 1, 180, 270, true)
    ];
    const pasteContour = makeDriftedContour(12, -12);
    const cuPts = S.flattenContour(cuContour);
    const pastePts = S.flattenContour(pasteContour);
    pcb.items.push(
      {id: "g-cu", kind: "graphic", layer: "Top", fill: true, points: cuPts,
        regionShape: {version: 1, contour: cuContour, cutouts: [cuHole], sig: S.signature(cuPts)}},
      {id: "g-paste", kind: "graphic", layer: "Top paste", fill: true, points: pastePts,
        regionShape: {version: 1, contour: pasteContour, cutouts: [], sig: S.signature(pastePts)}},
      {id: "g-360", kind: "graphic", layer: "Top", fill: true, points: S.flattenContour([S.arc([25, -5], 2, 0, 0, false)]),
        regionShape: {version: 1, contour: [S.arc([25, -5], 2, 0, 0, false)], cutouts: [], sig: S.signature(S.flattenContour([S.arc([25, -5], 2, 0, 0, false)]))}}
    );
    const out = X.build(p, pcb, {date, origin: "board"}), chk = X.check(out.content), t = X.parse(out.content);
    assert.deepEqual(chk.errors, []);
    assert.ok(chk.ok);
    const topLF = all(t, "LayerFeature").find(n => n.attrs.layerRef === "TOP");
    const pasteLF = all(t, "LayerFeature").find(n => n.attrs.layerRef === "SOLDERPASTE_TOP");
    const topContours = all(topLF, "Contour"), pasteContours = all(pasteLF, "Contour");
    assert.equal(topContours.length, 2);
    assert.equal(pasteContours.length, 1);
    for (const node of [child(topContours[0], "Polygon"), child(topContours[0], "Cutout"), child(pasteContours[0], "Polygon")]) {
      const pts = checkClosed(node);
      assert.equal(pts.at(-2).name, "PolyStepCurve", node.name + " keeps PolyStepCurve before closing segment");
      assert.notEqual(pts.at(-2).attrs.x, pts[0].attrs.x, node.name + " does not mutate PolyStepCurve endpoint");
      assert.equal(pts.at(-1).name, "PolyStepSegment", node.name + " closes with PolyStepSegment");
    }
    const cu360 = checkClosed(child(topContours[1], "Polygon"));
    assert.equal(cu360.length, 2);
    assert.equal(cu360[1].name, "PolyStepCurve");
  }

  // 3. Line-ending contour with 3e-6 mm drift -> snaps final PolyStepSegment without duplicate step.
  {
    const p = A.project("LineDrift3nm", []), pcb = p.documents.find(d => d.kind === "pcb");
    const contour = [
      S.line([0, 0], [10, 0]),
      S.line([10, 0], [10, -10]),
      S.line([10, -10], [0, -10]),
      S.line([0, -10], [0, -3e-6])
    ];
    const flat = S.flattenContour(contour);
    pcb.outline = flat;
    pcb.boardShape = {version: 1, contour, cutouts: [], sig: S.signature(flat)};
    const out = X.build(p, pcb, {date, origin: "board"}), chk = X.check(out.content), t = X.parse(out.content);
    assert.deepEqual(chk.errors, []);
    assert.ok(chk.ok);
    const pg = checkClosed(child(child(all(t, "Step")[0], "Profile"), "Polygon"));
    assert.equal(pg.length, 5, "snaps final PolyStepSegment cleanly without adding an extra step");
    assert.equal(pg[4].name, "PolyStepSegment");
  }

  // 4. Zero-length trailing line segment (oak-ng2092 pattern), trailing sub-1e-4 sliver after returning to first,
  //    sub-180° zero-length arc, and completely degenerate contour.
  {
    const p = A.project("DegenerateSteps", []), pcb = p.documents.find(d => d.kind === "pcb");
    const contour = [
      S.line([0, 0], [10, 0]),
      S.line([10, 0], [10, -10]),
      S.line([10, -10], [0, -10]),
      S.line([0, -10], [0, 0]),
      S.line([0, 0], [0, 0])
    ];
    const flat = S.flattenContour(contour);
    pcb.outline = flat;
    pcb.boardShape = {version: 1, contour, cutouts: [], sig: S.signature(flat)};

    const sliverContour = [
      S.line([2, -2], [8, -2]),
      S.line([8, -2], [8, -8]),
      {kind: "arc", c: [8, -8], r: 1e-8, start: 0, end: 1, ccw: true},
      S.line([8, -8], [2, -2]),
      S.line([2, -2], [2 + 3e-6, -2])
    ];
    const sliverFlat = S.flattenContour(sliverContour);
    const emptyContour = [S.line([1, -1], [1, -1]), S.line([1, -1], [1 + 1e-7, -1])];
    pcb.items.push(
      {id: "g-sliver", kind: "graphic", layer: "Top", fill: true, points: sliverFlat,
        regionShape: {version: 1, contour: sliverContour, cutouts: [], sig: S.signature(sliverFlat)}},
      {id: "g-empty", kind: "graphic", layer: "Top", fill: true, points: [[1, -1], [1, -1], [1, -1]],
        regionShape: {version: 1, contour: emptyContour, cutouts: [], sig: S.signature([[1, -1], [1, -1], [1, -1]])}}
    );

    const out = X.build(p, pcb, {date, origin: "board"}), chk = X.check(out.content), t = X.parse(out.content);
    assert.deepEqual(chk.errors, []);
    assert.ok(chk.ok);
    const profPg = checkClosed(child(child(all(t, "Step")[0], "Profile"), "Polygon"));
    assert.equal(profPg.length, 5, "zero-length trailing segment skipped");
    const topLF = all(t, "LayerFeature").find(n => n.attrs.layerRef === "TOP");
    const topContours = all(topLF, "Contour");
    assert.equal(topContours.length, 1, "completely degenerate contour omitted");
    const sliverPg = checkClosed(child(topContours[0], "Polygon"));
    assert.equal(sliverPg.length, 4, "sub-180° zero-length arc skipped and trailing sliver popped");
    assert.ok(sliverPg.every(n => n.name !== "PolyStepCurve"));
  }
  console.log("PASS ipc2581 polygon/cutout closure checks.");
}

// ---- IPC-2581C features: Rev B/C selection, dictionaries, heights, BOM details, backdrill specs, rigid-flex ----
{
  // Selectable Revision B still produces valid Rev B without Rev C-only elements.
  const revB = X.build(project, doc, {date, specRevision: "B"});
  assert.equal(revB.revision, "B");
  const chkB = X.check(revB.content), treeB = X.parse(revB.content);
  assert.deepEqual(chkB.errors, []); assert.ok(chkB.ok);
  assert.equal(treeB.attrs.revision, "B");
  assert.equal(all(treeB, "DictionaryColor").length, 0);
  assert.equal(all(treeB, "DictionaryFillDesc").length, 0);
  assert.throws(() => X.build(project, doc, {date, specRevision: "D"}), /Unsupported IPC-2581 revision/);

  // Rev C dictionaries on the sample board.
  assert.equal(all(tree, "DictionaryColor").length, 1);
  assert.ok(all(tree, "EntryColor").length >= 3);
  assert.equal(all(tree, "DictionaryFillDesc").length, 1);
  assert.equal(all(tree, "FillDesc")[0].attrs.fillProperty, "FILL");

  // Rigid-flex 4L board with 2L flex substack, coverlay, adhesive, stiffener, zones, bends, backdrill, slot, heights & BOM metadata.
  const p = A.project("RigidFlexIPC2581C", WaffleParts.catalogue), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
  const baseLayers = WaffleStackup.preset("4").layers;
  const flexLayers = WaffleStackup.flexLayers(["Inner 1", "Inner 2"], baseLayers);
  flexLayers.push({type: "Stiffener", name: "Bottom Stiffener", material: "FR-4", thickness: 0.3});
  pcb.stackup = {
    version: 1,
    main: {name: "Rigid 4L", flex: false},
    layers: baseLayers,
    substacks: [{id: "flex-tail", name: "Flex Tail", flex: true, layers: flexLayers}],
    regions: [
      {id: "reg-rigid", name: "Main Rigid", stack: "main", points: [[0, 0], [20, 0], [20, 20], [0, 20]]},
      {id: "reg-flex", name: "Flex Tail", stack: "flex-tail", points: [[20, 0], [40, 0], [40, 20], [20, 20]]}
    ],
    bends: [
      {id: "bend-1", name: "Fold 1", a: [26, 0], b: [26, 20], angle: 90, radius: 1.5, width: 2.5, dynamic: false, order: 1}
    ]
  };
  const defR = p.library.find(d => d.id === "std-r");
  defR.height = 0.6;
  defR.description = "Chip Resistor 0603";
  pcb.items.push(
    {id: "r1", kind: "part", def: "std-r", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top",
      pinNets: {"1": "VIN", "2": "GND"}, parameters: {MPN: "RC0603FR-0710KL", Manufacturer: "Yageo"}},
    {id: "t1", kind: "track", layer: "Inner 1", width: 0.2, net: "VIN", points: [[10, 10], [32, 10]]},
    {id: "bd1", kind: "via", x: 14, y: 10, diameter: 0.6, drill: 0.3, net: "VIN",
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.12, diameter: 0.5}},
    {id: "slot1", kind: "pad", layer: "Multi", x: 6, y: 15, w: 2, h: 1, shape: "rect", drill: 0.6, slotLength: 1.2, plated: false},
    {id: "fpad", kind: "pad", layer: "Top", x: 34, y: 10, w: 1.2, h: 0.8, shape: "rect", net: "VIN"}
  );
  const out = X.build(p, pcb, {date, origin: "absolute"}), chk = X.check(out.content), t = X.parse(out.content);
  assert.deepEqual(chk.errors, []);
  assert.ok(chk.ok);
  assert.equal(out.revision, "C");
  assert.equal(chk.counts.stackups, 2, "primary rigid stackup + flex substack");
  assert.equal(chk.counts.zones, 2, "rigid and flex zones");
  assert.equal(chk.counts.bendAreas, 1, "one bend area");

  const stackupNames = all(t, "Stackup").map(s => s.attrs.name);
  assert.deepEqual(stackupNames, ["PRIMARY", "STACKUP_FLEX-TAIL"]);
  const layersByName = new Map(all(t, "Layer").map(l => [l.attrs.name, l.attrs]));
  assert.equal(layersByName.get("COVERLAY_TOP").layerFunction, "COATINGNONCOND");
  assert.equal(layersByName.get("COVERLAY_BOTTOM").layerFunction, "COATINGNONCOND");
  assert.equal(layersByName.get("STIFFENER_BOTTOM").layerFunction, "STIFFENER");
  assert.ok([...layersByName.values()].some(l => l.layerFunction === "DIELADHV"), "adhesive layer in IPC-2581C stackup");

  const zones = all(t, "Zone");
  assert.deepEqual(zones.map(z => [z.attrs.name, z.attrs.type, child(z, "StackupRef").attrs.name]),
    [["Main Rigid", "RIGID", "PRIMARY"], ["Flex Tail", "FLEX", "STACKUP_FLEX-TAIL"]]);
  const bend = all(t, "BendArea")[0];
  assert.equal(bend.attrs.name, "Fold 1");
  assert.equal(bend.attrs.bendAngle, "90");
  assert.equal(bend.attrs.innerRadius, "1.5");
  assert.equal(bend.attrs.bendWidth, "2.5");
  assert.equal(bend.attrs.dynamic, "false");
  assert.equal(bend.attrs.sequenceNumber, "1");
  assert.ok(child(bend, "Polygon") && child(bend, "Line"));

  // Backdrill Spec in Rev C.
  const bdSpec = all(t, "Spec").find(s => /^SPEC_BACKDRILL_/.test(s.attrs.name));
  assert.ok(bdSpec, "Rev C backdrill Spec present");
  assert.equal(all(bdSpec, "Backdrill")[0].attrs.type, "MAX_STUB");
  assert.equal(all(bdSpec, "Backdrill")[0].children[0].attrs.value, "0.12");

  // Component height and BOM characteristics.
  assert.equal(all(t, "Package")[0].attrs.height, "0.6");
  assert.equal(all(t, "Component")[0].attrs.height, "0.6");
  const bomText = Object.fromEntries(all(all(t, "BomItem")[0], "Textual").map(n => [n.attrs.textualCharacteristicName, n.attrs.textualCharacteristicValue]));
  assert.deepEqual(bomText, {Value: "10k", MPN: "RC0603FR-0710KL", Manufacturer: "Yageo", Description: "Chip Resistor 0603"});

  // SlotCavity emitted for slotted hole.
  assert.equal(all(t, "SlotCavity").length, 1);

  // Checker catches dangling StackupRef in Zone.
  const brokenZone = out.content.replace('StackupRef name="STACKUP_FLEX-TAIL"', 'StackupRef name="STACKUP_MISSING"');
  assert.match(X.check(brokenZone).errors.join("\n"), /unknown stackup "STACKUP_MISSING"/);

  // Rigid-flex board exported in Rev B uses OTHER for stiffener and emits no Rev C-only elements/attributes.
  const rfRevB = X.build(p, pcb, {date, origin: "absolute", specRevision: "B"});
  const chkRfB = X.check(rfRevB.content), treeRfB = X.parse(rfRevB.content);
  assert.deepEqual(chkRfB.errors, []);
  assert.ok(chkRfB.ok);
  const revBStiffener = all(treeRfB, "Layer").find(l => /STIFFENER/.test(l.attrs.name));
  assert.ok(revBStiffener, "Stiffener layer present in Rev B");
  assert.equal(revBStiffener.attrs.layerFunction, "OTHER");
  assert.equal(all(treeRfB, "Zone").length, 0);
  assert.equal(all(treeRfB, "BendArea").length, 0);
  assert.equal(all(treeRfB, "Backdrill").length, 0);
  assert.ok(all(treeRfB, "Package").every(n => n.attrs.height == null));
  assert.ok(all(treeRfB, "Component").every(n => n.attrs.height == null));

  // Finding 4 & 5: partHeight() length units + case-insensitive keys, BOM distinct MPN/Manufacturer & variant overrides.
  {
    require("../../app/packages/editor-tools/variants.js");
    const vp = A.project("HeightAndBOM", WaffleParts.catalogue), vpcb = vp.documents.find(d => d.kind === "pcb");
    vpcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    const defA = JSON.parse(JSON.stringify(vp.library.find(d => d.id === "std-r")));
    defA.id = "r-plain"; delete defA.height; defA.parameters = {};
    vp.library.push(defA);
    vpcb.items.push(
      {id: "u1", kind: "part", def: "r-plain", ref: "R1", value: "10k", x: 5, y: 5, angle: 0, layer: "Top",
        parameters: {Height: "20 mil", MPN: "RC0603-A", Manufacturer: "Yageo"}},
      {id: "u2", kind: "part", def: "r-plain", ref: "R2", value: "10k", x: 10, y: 5, angle: 0, layer: "Top",
        parameters: {body_height: "600 um", MPN: "RC0603-B", Manufacturer: "Yageo"}},
      {id: "u3", kind: "part", def: "r-plain", ref: "R3", value: "10k", x: 15, y: 5, angle: 0, layer: "Top",
        parameters: {"Component Height": "600 µm", MPN: "RC0603-B", Manufacturer: "Vishay"}},
      {id: "u4", kind: "part", def: "r-plain", ref: "R4", value: "10k", x: 20, y: 5, angle: 0, layer: "Top",
        parameters: {"package height": "0.05 in", MPN: "RC0603-B", Manufacturer: "Vishay"}},
      {id: "u5", kind: "part", def: "r-plain", ref: "R5", value: "10k", x: 25, y: 5, angle: 0, layer: "Top",
        parameters: {"Max Height": "0.05\"", MPN: "RC0603-C", Manufacturer: "Koa"}},
      {id: "u6", kind: "part", def: "r-plain", ref: "R6", value: "10k", x: 25, y: 12, angle: 0, layer: "Top",
        parameters: {"3d height": "0.15 cm", MPN: "RC0603-C", Manufacturer: "Koa"}}
    );
    const outH = X.build(vp, vpcb, {date, origin: "absolute"}), chkH = X.check(outH.content), tH = X.parse(outH.content);
    assert.deepEqual(chkH.errors, []);
    const byRef = new Map(all(tH, "Component").map(c => [c.attrs.refDes, c.attrs]));
    assert.equal(byRef.get("R1").height, "0.508", "20 mil -> 0.508 mm");
    assert.equal(byRef.get("R2").height, "0.6", "600 um -> 0.6 mm");
    assert.equal(byRef.get("R3").height, "0.6", "600 µm -> 0.6 mm");
    assert.equal(byRef.get("R4").height, "1.27", "0.05 in -> 1.27 mm");
    assert.equal(byRef.get("R5").height, "1.27", "0.05\" -> 1.27 mm");
    assert.equal(byRef.get("R6").height, "1.5", "0.15 cm -> 1.5 mm");
    // Distinct MPN/Manufacturer keep separate BomItems: (A,Yageo)=1, (B,Yageo)=1, (B,Vishay)=2, (C,Koa)=2 -> 4 BomItems.
    const bomItems = all(tH, "BomItem");
    assert.equal(bomItems.length, 4, "Distinct MPN/Manufacturer stay separate BomItems");
    assert.deepEqual(bomItems.map(b => +b.attrs.quantity).sort((a, b) => a - b), [1, 1, 2, 2]);

    // Variant parameter overrides reach BOM MPN/Manufacturer/Description and Component height.
    const v = WaffleVariants.create(vp, {name: "Alt"});
    WaffleVariants.setParts(vp, v.id, [WaffleVariants.keyOf(vpcb.items[0])], {
      params: {MPN: "ALT-MPN-999", Manufacturer: "Murata", Description: "Alt Resistor", Height: "40 mil"}
    });
    const outV = X.build(vp, vpcb, {date, origin: "absolute", variant: v.id}), chkV = X.check(outV.content), tV = X.parse(outV.content);
    assert.deepEqual(chkV.errors, []);
    const r1V = all(tV, "Component").find(c => c.attrs.refDes === "R1");
    assert.equal(r1V.attrs.height, "1.016", "Variant Height override 40 mil -> 1.016 mm");
    const r1Bom = all(tV, "BomItem").find(b => b.attrs.OEMDesignNumberRef === r1V.attrs.part);
    const r1Text = Object.fromEntries(all(r1Bom, "Textual").map(n => [n.attrs.textualCharacteristicName, n.attrs.textualCharacteristicValue]));
    assert.equal(r1Text.MPN, "ALT-MPN-999");
    assert.equal(r1Text.Manufacturer, "Murata");
    assert.equal(r1Text.Description, "Alt Resistor");

    // Pass-2 Finding 5: uppercase scientific inch "1E-1\"" parses via Waffle.units.parse; variant Height: null clears param height instead of falling back to raw item/def parameters (while still respecting def.model3d.size[2]).
    const sciDef = {id: "r-sci", name: "R_SCI", parameters: {Height: "1.1mm"},
      footprint: {name: "FP_SCI", pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top"}]}};
    const modelDef = {id: "r-m3d", name: "R_M3D", parameters: {Height: "2.2mm"}, model3d: {size: [2, 1.2, 0.85]},
      footprint: {name: "FP_M3D", pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top"}]}};
    vp.library.push(sciDef, modelDef);
    const itSci = {id: "u-sci", kind: "part", def: "r-sci", ref: "R7", value: "10k", x: 5, y: 18, angle: 0, layer: "Top", parameters: {Height: '1E-1"'}};
    const itClr = {id: "u-clr", kind: "part", def: "r-sci", ref: "R8", value: "10k", x: 15, y: 18, angle: 0, layer: "Top", parameters: {Height: "3mm"}};
    const itM3d = {id: "u-m3d", kind: "part", def: "r-m3d", ref: "R9", value: "10k", x: 25, y: 18, angle: 0, layer: "Top", parameters: {Height: "3mm"}};
    vpcb.items.push(itSci, itClr, itM3d);
    const vClr = WaffleVariants.create(vp, {name: "ClearHeight"});
    WaffleVariants.setParts(vp, vClr.id, [WaffleVariants.keyOf(itClr), WaffleVariants.keyOf(itM3d)], {params: {Height: null}});
    const outClr = X.build(vp, vpcb, {date, origin: "absolute", variant: vClr.id}), chkClr = X.check(outClr.content), tClr = X.parse(outClr.content);
    assert.deepEqual(chkClr.errors, []);
    const byRefClr = new Map(all(tClr, "Component").map(c => [c.attrs.refDes, c.attrs]));
    assert.equal(byRefClr.get("R7").height, "2.54", 'Uppercase scientific inch 1E-1" -> 2.54 mm');
    assert.equal(byRefClr.get("R8").height, undefined, "Variant-cleared Height: null does not fall back to item/def parameters");
    assert.equal(byRefClr.get("R9").height, "0.85", "Variant-cleared Height: null falls back to def.model3d.size[2]");
  }

  // Finding 6 & 8b + Pass-2 Finding 4: BendArea order=0 / radius=0 / tiny positive 1e-9 rounding to 0 passes check(), regionsResolved exposes normalized order, colliding substack IDs get unique StackupGroup names.
  {
    const bp = A.project("BendEdge", WaffleParts.catalogue), bpcb = bp.documents.find(d => d.kind === "pcb");
    bpcb.outline = [[0, 0], [30, 0], [30, 15], [0, 15]];
    const tinyDef = {id: "tiny-h", name: "TINY_H", height: 1e-9,
      footprint: {name: "FP_TINY", pads: [{number: "1", x: 0, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top"}]}};
    bp.library.push(tinyDef);
    bpcb.items.push({id: "u-tiny", kind: "part", def: "tiny-h", ref: "U1", x: 5, y: 5, angle: 0, layer: "Top", height: 1e-9});
    const b4 = WaffleStackup.preset("4").layers;
    const flA = WaffleStackup.flexLayers(["Inner 1", "Inner 2"], b4);
    const flB = WaffleStackup.flexLayers(["Inner 1", "Inner 2"], b4);
    bpcb.stackup = {
      version: 1, main: {name: "Rigid", flex: false}, layers: b4,
      substacks: [
        {id: "flex-1", name: "Flex A", flex: true, layers: flA},
        {id: "flex 1", name: "Flex B", flex: true, layers: flB}
      ],
      regions: [
        {id: "r1", name: "Zone", stack: "main", points: [[0, 0], [10, 0], [10, 15], [0, 15]]},
        {id: "r2", name: "Zone", stack: "flex-1", points: [[10, 0], [20, 0], [20, 15], [10, 15]]},
        {id: "r3", name: "Zone", stack: "flex 1", points: [[20, 0], [30, 0], [30, 15], [20, 15]]}
      ],
      bends: [
        {id: "b0", name: "Bend", a: [15, 0], b: [15, 15], angle: 90, radius: 1e-9, width: 1, dynamic: false, order: 0},
        {id: "b1", name: "Bend", a: [25, 0], b: [25, 15], angle: 45, radius: 1.2, width: 1, dynamic: true, order: 2}
      ]
    };
    const resolved = WaffleRigidFlex.regionsResolved(bpcb, new Map());
    assert.deepEqual(resolved.bends.map(b => b.order), [null, 2], "regionsResolved normalizes bend order");
    const notes = WaffleRigidFlex.fabNotes(bpcb, new Map(), resolved);
    assert.ok(notes.some(l => l.includes("fold order 2")), "fabNotes reads normalized b.order");
    const outB = X.build(bp, bpcb, {date, origin: "absolute"}), chkB = X.check(outB.content), tB = X.parse(outB.content);
    assert.deepEqual(chkB.errors, []);
    const bendsOut = all(tB, "BendArea");
    assert.equal(bendsOut[0].attrs.innerRadius, undefined, "tiny positive radius rounding to 0 omits innerRadius");
    assert.equal(bendsOut[0].attrs.sequenceNumber, undefined, "order=0 omits sequenceNumber");
    assert.equal(bendsOut[1].attrs.innerRadius, "1.2");
    assert.equal(bendsOut[1].attrs.sequenceNumber, "2");
    assert.equal(all(tB, "Package").find(n => n.attrs.name === "FP_TINY").attrs.height, undefined, "tiny positive Package height rounding to 0 is omitted");
    assert.equal(all(tB, "Component").find(n => n.attrs.refDes === "U1").attrs.height, undefined, "tiny positive Component height rounding to 0 is omitted");
    const sgNames = all(tB, "StackupGroup").map(n => n.attrs.name);
    assert.equal(new Set(sgNames).size, sgNames.length, "StackupGroup names are unique even when substack IDs collide");
  }

  // Finding 7 + Pass-2 Finding 2: pure-flex board emits POSITIVE COVERLAY_TOP/BOTTOM (board outline Polygon + pad Cutouts) and STIFFENER_BOTTOM LayerFeature.
  {
    const fp = A.project("PureFlex", WaffleParts.catalogue), fpcb = fp.documents.find(d => d.kind === "pcb");
    fpcb.outline = [[0, 0], [20, 0], [20, 12], [0, 12]];
    const fl = WaffleStackup.flexLayers(["Top", "Bottom"], WaffleStackup.preset("2").layers);
    fl.push({type: "Stiffener", name: "Bottom Stiffener", material: "FR-4", thickness: 0.3});
    fpcb.stackup = {version: 1, main: {name: "Pure Flex", flex: true}, layers: fl};
    fpcb.items.push(
      {id: "p1", kind: "pad", layer: "Top", x: 5, y: 6, w: 1.2, h: 0.8, shape: "rect", net: "SIG1"},
      {id: "p2", kind: "pad", layer: "Bottom", x: 14, y: 6, w: 1.2, h: 0.8, shape: "rect", net: "SIG2"}
    );
    const outF = X.build(fp, fpcb, {date, origin: "absolute"}), chkF = X.check(outF.content), tF = X.parse(outF.content);
    assert.deepEqual(chkF.errors, []);
    const lfByRef = new Map(all(tF, "LayerFeature").map(n => [n.attrs.layerRef, n]));
    assert.ok(lfByRef.has("COVERLAY_TOP"), "Pure-flex COVERLAY_TOP LayerFeature emitted");
    assert.ok(lfByRef.has("COVERLAY_BOTTOM"), "Pure-flex COVERLAY_BOTTOM LayerFeature emitted");
    assert.ok(lfByRef.has("STIFFENER_BOTTOM"), "Pure-flex STIFFENER_BOTTOM LayerFeature emitted");
    assert.equal(chkF.counts.byLayer.COVERLAY_TOP.contours, 1);
    assert.equal(chkF.counts.byLayer.COVERLAY_BOTTOM.contours, 1);
    assert.equal(chkF.counts.byLayer.STIFFENER_BOTTOM.contours, 1);
    // Verify positive polarity: outer Polygon is the 20x12 board outline and pad opening is a Cutout.
    for (const ref of ["COVERLAY_TOP", "COVERLAY_BOTTOM"]) {
      const c = all(lfByRef.get(ref), "Contour")[0];
      const pg = child(c, "Polygon"), cutouts = all(c, "Cutout");
      const xs = pg.children.map(q => +q.attrs.x), ys = pg.children.map(q => +q.attrs.y);
      assert.equal(Math.max(...xs) - Math.min(...xs), 20, ref + " outer Polygon spans board width");
      assert.equal(Math.max(...ys) - Math.min(...ys), 12, ref + " outer Polygon spans board height");
      assert.equal(cutouts.length, 1, ref + " has 1 pad opening Cutout");
    }
    const stiffPoly = child(all(lfByRef.get("STIFFENER_BOTTOM"), "Contour")[0], "Polygon");
    assert.equal(Math.max(...stiffPoly.children.map(q => +q.attrs.x)) - Math.min(...stiffPoly.children.map(q => +q.attrs.x)), 20, "STIFFENER_BOTTOM spans board width");
    // A stiffener with its own outline is exported at that outline.
    fpcb.stackup.layers.pop();
    fpcb.stackup.stiffeners = [{id: "s1", name: "Tail", side: "Top", material: "Polyimide", thickness: 0.2, points: [[2, 2], [7, 2], [7, 10], [2, 10]]}];
    WaffleStackup.touch(fpcb);
    const outS = X.build(fp, fpcb, {date, origin: "absolute"}), own = all(X.parse(outS.content), "LayerFeature").find(n => n.attrs.layerRef === "STIFFENER_TOP");
    assert.deepEqual(X.check(outS.content).errors, []);
    const ownXs = child(all(own, "Contour")[0], "Polygon").children.map(q => +q.attrs.x);
    assert.equal(Math.max(...ownXs) - Math.min(...ownXs), 5);
    // Each stiffener names a Spec with its name, material and thickness, in both revisions. A flex board without a solder mask has no mask layer.
    fpcb.stackup.stiffeners.push({id: "s2", name: "Tail", side: "Top", material: "FR-4", thickness: 0.4, points: [[12, 2], [17, 2], [17, 10], [12, 10]]});
    WaffleStackup.touch(fpcb);
    for (const revision of ["B", "C"]) {
      const o = X.build(fp, fpcb, {date, origin: "absolute", revision}), t = X.parse(o.content);
      assert.deepEqual(X.check(o.content).errors, []);
      const sets = all(all(t, "LayerFeature").find(n => n.attrs.layerRef === "STIFFENER_TOP"), "Set"), specs = new Map(all(t, "Spec").map(n => [n.attrs.name, all(n, "Property").map(q => q.attrs.text)]));
      assert.deepEqual(sets.map(n => specs.get(child(n, "SpecRef").attrs.id)), [["STIFFENER_NAME=Tail", "Polyimide", "STIFFENER_THICKNESS_MM=0.2"], ["STIFFENER_NAME=Tail", "FR-4", "STIFFENER_THICKNESS_MM=0.4"]]);
      assert.ok(!all(t, "Layer").some(n => /^SOLDERMASK/.test(n.attrs.name)), "no mask layer in revision " + revision);
    }
  }

  // Finding 8c: check() rejects Rev C-only features in Rev B, invalid Color RGB, Package height<=0, and duplicate IDs/names.
  {
    assert.match(X.check(out.content.replace('revision="C"', 'revision="B"')).errors.join("\n"), /requires IPC-2581 revision C/);
    assert.match(X.check(out.content.replace('r="184"', 'r="256"')).errors.join("\n"), /integer from 0 to 255/);
    assert.match(X.check(out.content.replace('g="115"', 'g="-1"')).errors.join("\n"), /integer from 0 to 255/);
    assert.match(X.check(out.content.replace('b="51"', 'b="12.5"')).errors.join("\n"), /integer from 0 to 255/);
    assert.match(X.check(out.content.replace('pinOneOrientation="OTHER" height="0.6"', 'pinOneOrientation="OTHER" height="0"')).errors.join("\n"), /must be greater than zero/);
    assert.match(X.check(out.content.replace('innerRadius="1.5"', 'innerRadius="0"')).errors.join("\n"), /must be greater than zero/);
    assert.match(X.check(out.content.replace('sequenceNumber="1"', 'sequenceNumber="0"')).errors.join("\n"), /must be greater than zero/);
    assert.match(X.check(out.content.replace('id="COLOR_SOLDERMASK"', 'id="COLOR_COPPER"')).errors.join("\n"), /duplicate color entry/);
    assert.match(X.check(out.content.replace('<EntryFillDesc id="FILL_SOLID"><FillDesc fillProperty="FILL"/></EntryFillDesc>',
      '<EntryFillDesc id="FILL_SOLID"><FillDesc fillProperty="FILL"/></EntryFillDesc><EntryFillDesc id="FILL_SOLID"><FillDesc fillProperty="FILL"/></EntryFillDesc>')).errors.join("\n"), /duplicate fill description/);
    assert.match(X.check(out.content.replace('name="GROUP_FLEX-TAIL"', 'name="PRIMARY_GROUP"')).errors.join("\n"), /duplicate stackup group/);
    assert.match(X.check(out.content.replace('Zone name="Flex Tail"', 'Zone name="Main Rigid"')).errors.join("\n"), /duplicate zone/);
    assert.match(X.check(out.content.replace('</BendArea>', '</BendArea><BendArea name="Fold 1" bendAngle="90" innerRadius="1" bendWidth="1"/>')).errors.join("\n"), /duplicate bend area/);
  }
  console.log("PASS ipc2581 Rev C features: Rev B/C selection, dictionaries, rigid-flex substacks/zones/bends, backdrill specs, heights and BOM.");
}

// ---- One contour plan for all three writers (WaffleFabOutputs.contourPlan) -----
{
  const grid = p => [Math.round(p[0] * 1e3), Math.round(p[1] * 1e3)], plan = (segs, close) => F.contourPlan(segs, grid, {close});
  const kinds = r => r.ops.map(op => op.kind);
  // Ends that share a grid point: a partial turn under a half turn is no curve, from a half turn it is split.
  assert.deepEqual(kinds(plan([S.line([0, 0], [1, 0]), S.arc([1, 0.0002], .0002, 270, 100, true)])), ["line"]);
  const split = plan([S.arc([0, 0], 1, 0, 300, true)]);
  assert.deepEqual(kinds(split), ["arc"], "a 300° turn whose ends do not coincide is one curve");
  const loop = plan([S.line([0, 0], [1, 0]), S.arc([1, .0001], .0001, 270, 260, true)]);
  assert.deepEqual(kinds(loop), ["line"], "ends and centre on one grid point: only the line before it");
  const wide = plan([S.arc([0, 0], 1, 90, 89.99, true)]);
  assert.deepEqual(kinds(wide), ["arc", "arc"], "a 359.99° turn whose ends share a grid point is split, not a full circle");
  const tiny = plan([S.arc([0, 0], .0004, 0, 270, true)]);
  assert.deepEqual(kinds(tiny), [], "a curve whose centre shares a grid point with an end is not written");
  assert.deepEqual(kinds(plan([S.arc([0, 0], .0007, 0, 45, true)])), ["line"], "an end on the centre's grid point makes a line");
  assert.deepEqual(kinds(plan([S.arc([.0006, 0], .0004, 180, 200, true)])), [], "coincident ends under a half turn: no full circle");
  assert.deepEqual(kinds(plan([S.arc([.0006, 0], .0004, 170, 190, false)])), [], "a split whose middle is on the centre is no curve");
  assert.deepEqual(kinds(plan([S.line([0, 0], [1, 0]), S.arc([1, 0], .002, 0, 90, true)])), ["line", "line"], "an arc that would start on its centre is a line");
  assert.deepEqual(kinds(plan([S.arc([0, 0], 2, 0, 0, false)])), ["arc"], "a full circle is one curve");
  const gapped = [S.line([0, 0], [1, 0]), S.arc([1, 1.01], 1, 90, 0, true)], gap = plan(gapped);
  assert.deepEqual([kinds(gap), gap.ops[1].p], [["line", "arc"], [1000, 0]], "ODB++ and IPC-2581: an arc after a source gap starts at the previous plotted point");
  const headed = F.contourPlan(gapped, grid, {heads: true});
  assert.deepEqual([kinds(headed), headed.ops.at(-1).p], [["line", "line", "arc"], [1000, 10]], "Gerber: a line joins the gap to the arc's head");
  const stitch = F.contourPlan([S.line([0, 0], [1, 0]), S.arc([1, 1.0004], 1, 90, 0, true)], grid, {heads: true});
  assert.deepEqual([kinds(stitch), stitch.ops[1].p], [["line", "arc"], [1000, 0]], "a gap inside one grid step needs no line");
  // The Gerber profile draws to the arc's head before its G03, so I/J give the true centre.
  const gp = A.project("GapToArc", []), gpcb = gp.documents.find(d => d.kind === "pcb");
  const gc = [S.line([3, 0], [20, 0]), S.line([20, 0], [20, -20]), S.line([20, -20], [0, -20]), S.line([0, -20], [0, -3]), S.arc([3.01, -3], 3, 180, 270, true)];
  const gflat = S.flattenContour(gc);
  Object.assign(gpcb, {outline: gflat, boardShape: {version: 1, contour: gc, cutouts: [], sig: S.signature(gflat)}});
  const gm = F.analyse(gp, gpcb), gtext = F.gerber(gm, F.gerberLayers(gm).find(l => l.ext === "GM1"), F.settle({date, origin: "absolute"})).content;
  assert.match(gtext, /\nX0Y3000000D01\*\nX10000Y3000000D01\*\nG03X3010000Y0I3000000J0D01\*\n/);
  assert.deepEqual(kinds(plan([S.line([0, 0], [1, 0]), S.line([1, 0], [1, 1])], true)), ["line", "line", "line"], "close returns to the start");
  // Pours with true arcs: IPC-2581 curves where Gerber writes G02/G03 and ODB++ OC.
  const p = WaffleParts.example(), pcb = p.documents.find(d => d.kind === "pcb"), b = F.analyse(p, pcb).extents;
  const ring = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]], net = pcb.items.find(i => i.net).net;
  pcb.items.push(WafflePolygonPour.make(ring, {id: "zt", net, layer: "Top"}));
  WafflePolygonPour.apply(pcb, new Map(p.library.map(d => [d.id, d])), {project: p, reuse: false});
  const model = F.analyse(p, pcb), pour = model.layers.get("Top").find(f => f.t === "pour");
  const arcs = WafflePCBPours.contourSegments(pour, pour.rings).flat().filter(g => g.kind === "arc").length;
  assert.ok(arcs > 10, "the pour has true-arc edges");
  const out = X.build(p, pcb, {date}), set = /<Set [^>]*geometry="POUR"[^>]*>([\s\S]*?)<\/Set>/.exec(out.content)[1];
  assert.deepEqual(X.check(out.content).errors, []);
  assert.ok((set.match(/<PolyStepCurve /g) || []).length >= arcs, "IPC-2581 writes the pour's arcs as curves, not chords");
}
console.log("PASS ipc2581 contour plan and pour arcs");

// ---- Via net points are covered or exposed as the solder mask Gerber plots them -
{
  const p = A.project("ViaExposureIPC", []), pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  const via = (id, x, extra) => ({id, kind: "via", layer: "Multi", x, y: 10, diameter: .6, drill: .3, net: "N", ...extra});
  pcb.items.push(via("open-top", 5, {tent: {top: false}}), via("plain", 15));
  const exposure = o => Object.fromEntries(all(X.parse(X.build(p, pcb, {date, ...o}).content), "PhyNetPoint").filter(pt => pt.attrs.via === "true")
    .map(pt => [pt.attrs.x + " " + pt.attrs.layerRef, pt.attrs.exposure]));
  const masks = o => ["GTS", "GBS"].map(ext => F.build(p, pcb, {date, ...o}).files.find(f => f.name.endsWith("." + ext)).stats.flashes);
  assert.deepEqual(masks({}), [1, 0], "the Gerber opens only the via's own open top");
  assert.deepEqual(Object.values(exposure({})).sort(), ["COVERED", "COVERED", "COVERED", "EXPOSED"], "IPC-2581 exposes the same opening");
  assert.deepEqual(masks({tentVias: false}), [2, 2]);
  assert.deepEqual(Object.values(exposure({tentVias: false})), ["EXPOSED", "EXPOSED", "EXPOSED", "EXPOSED"]);
  // Issue #917: a tented via whose centre lies inside another component pad's top mask opening is EXPOSED on TOP and COVERED on BOTTOM.
  const p917 = A.project("Issue917IPC2581", []), b917 = p917.documents.find(d => d.kind === "pcb");
  b917.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  p917.library.push({
    id: "ep", name: "EP", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {name: "EP", pads: [{number: "1", x: 0, y: 0, w: 2.75, h: 2.75, shape: "rect", layer: "Top"}], shapes: []}
  });
  b917.items.push(
    {id: "u1", kind: "part", def: "ep", ref: "U1", value: "EP", x: 10, y: 10, layer: "Top", pinNets: {"1": "GND"}},
    {id: "v-in", kind: "via", x: 9.39, y: 9.40, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND", tent: {top: true, bottom: true}},
    {id: "v-out", kind: "via", x: 20, y: 10, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND", tent: {top: true, bottom: true}}
  );
  const out917 = X.build(p917, b917, {date, origin: "absolute"}), t917 = X.parse(out917.content);
  assert.deepEqual(X.check(out917.content).errors, []);
  const gndPts = all(all(t917, "PhyNet").find(n => n.attrs.name === "GND"), "PhyNetPoint");
  const ptAt = (layerRef, x, y) => gndPts.find(pt => pt.attrs.layerRef === layerRef && Math.abs(+pt.attrs.x - x) < 1e-3 && Math.abs(+pt.attrs.y - (-y)) < 1e-3);
  assert.equal(ptAt("TOP", 9.39, 9.40)?.attrs.exposure, "EXPOSED", "tented via exposed through top SMD pad opening is EXPOSED on TOP");
  assert.equal(ptAt("BOTTOM", 9.39, 9.40)?.attrs.exposure, "COVERED", "tented via remains COVERED on BOTTOM");
  assert.equal(ptAt("TOP", 20, 10)?.attrs.exposure, "COVERED", "isolated tented via is COVERED on TOP");
  assert.equal(ptAt("BOTTOM", 20, 10)?.attrs.exposure, "COVERED", "isolated tented via is COVERED on BOTTOM");
  // Pure-flex coverlay-only board: tented via under solid coverlay stays COVERED, exposed pad stays EXPOSED.
  const fp917 = A.project("PureFlexViaIPC2581", []), fb917 = fp917.documents.find(d => d.kind === "pcb");
  fb917.outline = [[0, 0], [20, 0], [20, 12], [0, 12]];
  fb917.stackup = {version: 1, main: {name: "Flex", flex: true}, layers: WaffleStackup.flexLayers(["Top", "Bottom"], WaffleStackup.preset("2").layers)};
  fb917.items.push(
    {id: "p1", kind: "pad", layer: "Top", x: 5, y: 6, w: 1.2, h: 0.8, shape: "rect", net: "SIG1"},
    {id: "v1", kind: "via", layer: "Multi", x: 14, y: 6, diameter: 0.6, drill: 0.3, net: "SIG1", tent: {top: true, bottom: true}}
  );
  const fOut = X.build(fp917, fb917, {date, origin: "absolute"}), fT = X.parse(fOut.content);
  assert.deepEqual(X.check(fOut.content).errors, []);
  const sigPts = all(all(fT, "PhyNet").find(n => n.attrs.name === "SIG1"), "PhyNetPoint");
  assert.equal(sigPts.find(pt => pt.attrs.via !== "true" && pt.attrs.layerRef === "TOP")?.attrs.exposure, "EXPOSED", "flex pad with coverlay opening is EXPOSED");
  assert.deepEqual(sigPts.filter(pt => pt.attrs.via === "true").map(pt => pt.attrs.exposure), ["COVERED", "COVERED"], "tented via under solid coverlay stays COVERED on both faces");
}
console.log("PASS ipc2581 via exposure follows the solder mask");
