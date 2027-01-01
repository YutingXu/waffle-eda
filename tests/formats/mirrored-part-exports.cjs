"use strict";
// A PCB part's own `mirror` flag reflects its footprint about local Y (pcb-appearance.js padTurn,
// Waffle.drillCore). Every writer that places footprint-local geometry must put each pad, slot,
// curved region, text anchor and body where the board draws it: KiCad, IPC-2581, STEP, EasyEDA
// Standard and Pro, Altium and IDF. The mirror keeps lettering readable: the board moves only the
// text anchor (pcb-appearance.js placeText). Each check runs with the part at 0°, 30° and 90°.
// At 0° the part has a pad at local x = +4 placed at x = 20 and mirrored, so its copper is at x = 16.
const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const n of ["model", "parts", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-editing", "board-shape-sources",
  "net-intent", "signals", "altium-rules", "pcb-draw", "component-classes", "query", "rules", "project-rules", "pcb-pours", "pcb-appearance", "stackup",
  "impedance", "viastack", "rooms", "rigid-flex", "polygon-pour", "vectorize", "pcb-text-rich", "pcb-text", "bom", "altium-ids", "source-file", "sch-import",
  "pcb-import", "sexpr", "import-formats", "import-easyeda-log", "import-easyeda", "import-easyeda-pro", "import-link", "io", "altium-rule-conversion", "import-rules", "translator-table", "translator-registry", "translator-provenance",
  "translator-adapters", "translator-exports", "translators", "zip", "fab-outputs", "pick-and-place", "ipc2581", "odb-eda", "odb", "panel", "variants", "step-export", "gerber-components", "kicad-export", "import-eagle", "export-eagle", "export-easyeda", "export-easyeda-standard",
  "export-easyeda-pro", "altium-export", "altium-library-export", "kicad-library-export", "library-store", "library-panel", "library-diff", "library-import-altium", "pcb-edit", "mcad-xml", "mcad", "mcad-idx", "mcad-idf", "view3d-edit", "body-models", "layout-transplant",
  "design-query-record", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "zipjs-deflate", "format-2-models", "import-sidecars", "format-2-closure", "folder-project-engine", "project-history-summary", "format-2-git", "merge3"]) require(require("../support/app-source-paths.cjs").appFile(n + ".js"));
const A = Waffle, L = WaffleResolvedLand, S = WaffleBoardShape, PCB = WafflePCBAppearance;
const near = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) <= tol, a + " differs from " + b);
const nearPoint = (p, q, tol) => { near(p[0], q[0], tol); near(p[1], q[1], tol); };
const turn = a => ((a % 360) + 360) % 360;
const sameAngle = (a, b, tol = 1e-3) => { const d = turn(a - b); assert.ok(Math.min(d, 360 - d) <= tol, a + "° differs from " + b + "°"); };
// Slot axes are lines: compare directions up to sign.
const sameAxis = (u, v) => { const k = Math.hypot(...u) * Math.hypot(...v); near(Math.abs(u[0] * v[0] + u[1] * v[1]) / k, 1, 1e-6); };
// A curved copper region: a box with a half-disc end on its right, clear of the pads.
const contour = [{kind: "line", a: [1, 2], b: [3, 2]}, {kind: "arc", c: [3, 3], r: 1, start: 90, end: -90, ccw: false},
  {kind: "line", a: [3, 4], b: [1, 4]}, {kind: "line", a: [1, 4], b: [1, 2]}];
const regionPoints = S.flattenContour(contour);
const MARK = {kind: "text", text: "MARK", x: 2, y: -3, angle: 30, size: 1, layer: "Silk", justify: "bottom-left", mirrored: false};

function design(mirror = true, slotAngle = 30, angle = 0) {
  const project = A.project("Mirror", []), doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]];
  project.library.push({id: "d1", name: "D1", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "FP", pads: [
    {number: "1", x: 4, y: 0, w: 2, h: 2, drill: 1, shape: "round", layer: "Multi"},
    {number: "2", x: -4, y: 0, w: 4, h: 2, drill: .6, slotLength: 3, slotAngle, shape: "oval", layer: "Multi"},
    {number: "3", x: 0, y: 3, w: 1, h: 2, angle: 20, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", style: "package", closed: true, points: [[3, -1], [6, -1], [6, 1], [3, 1]], width: .1},
      {kind: "path", layer: "Top", closed: true, fill: true, width: 0, points: regionPoints, regionShape: {version: 1, contour, cutouts: [], sig: S.signature(regionPoints)}},
      {...MARK}]}});
  doc.items.push({id: "p1", kind: "part", def: "d1", ref: "U1", value: "", x: 20, y: 10, angle, mirror, layer: "Top", pinNets: {}});
  return {project, doc, item: doc.items[0], fp: project.library[0].footprint, pads: project.library[0].footprint.pads};
}
const records = (content, kind) => content.split(/\r?\n/).filter(l => new RegExp("\\|RECORD=" + kind + "\\|").test(l))
  .map(l => Object.fromEntries(l.split("|").filter(Boolean).map(f => f.split("="))));

// ---- pcbMirror: a reflected curved region keeps its exact outline --------------------------------
{
  const {fp} = design(), region = fp.shapes[1];
  for (const side of ["placed", "flip"]) {
    const out = side === "placed" ? A.pcbMirror.placed({mirror: true}, fp).footprint.shapes[1] : A.pcbMirror.shape(region);
    const exact = S.regionOf(out);
    assert.ok(exact, side + ": the reflected outline is current for the reflected polygon");
    const arc = exact.contour.find(g => g.kind === "arc");
    nearPoint(arc.c, [-3, 3]);
    // The reflected half disc bulges to the left.
    nearPoint(A.arcPoint(arc, arc.start + (arc.ccw ? 1 : -1) * 90), [-4, 3]);
    assert.ok(S.flattenContour(exact.contour).every(p => out.points.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6)));
  }
  // A stale outline stays stale, and one without a signature is checked by extents.
  assert.equal(S.regionOf(A.pcbMirror.shape({...region, regionShape: {...region.regionShape, sig: "0:0"}})), null);
  const unsigned = A.pcbMirror.shape({...region, regionShape: {version: 1, contour, cutouts: []}});
  assert.equal(unsigned.regionShape.sig, undefined);
  assert.ok(S.regionOf(unsigned));
  // The flip to the other side mirrors lettering; the part's own mirror keeps it readable.
  assert.deepEqual(A.pcbMirror.shape(MARK, 0), {...MARK, layer: "Bottom silk", x: -2, angle: 330, mirrored: true});
  assert.deepEqual(A.pcbMirror.placedShape(MARK), {...MARK, x: -2});
}

for (const angle of [0, 30, 90]) {
  const {project, doc, item, pads, fp} = design(true, 30, angle);
  const at = angle + "°: ";
  // What the board draws: pad centres, pad turns, the slot core, the region outline and the text pose.
  const placed = pads.map(p => L.place(p, item));
  if (!angle) nearPoint(placed[0].at, [16, 10]);
  const core = A.drillCore(pads[1], placed[1].at, placed[1].angle, true), slotAxis = [core[1][0] - core[0][0], core[1][1] - core[0][1]];
  const outline = S.placeContour(contour, p => A.world(p, item), angle, true);
  const mark = PCB.placeText(MARK, item, "Silk");
  const pkg = A.bounds(fp.shapes[0].points.map(p => A.world(p, item)));

  // ---- KiCad: footprint-local pads (no mirror flag), oval drills and readable text ----------------
  {
    const text = WaffleKiCad.exportBoard(project, doc).content;
    const fpAt = /\(footprint[^\n]*\n\s*\(at ([-\d.]+) ([-\d.]+)(?: ([-\d.]+))?\)/.exec(text), origin = {x: +fpAt[1], y: +fpAt[2], angle: -(+fpAt[3] || 0)};
    const padOf = number => {
      const line = new RegExp('\\(pad "' + number + '" [^\\n]*').exec(text)[0];
      return [line, ...(/\(at ([-\d.]+) ([-\d.]+)(?: ([-\d.]+))?\)/.exec(line).slice(1)), /\(drill [^)]*\)/.exec(line)?.[0]];
    };
    for (const [i, p] of pads.entries()) {
      const m = padOf(p.number);
      nearPoint(A.world([+m[1], +m[2]], origin), placed[i].at);
    }
    const slot = padOf("2");
    assert.equal(slot[4], "(drill oval 3 0.6)", at + "a slot is an oval drill along the pad's X axis");
    // KiCad angles are counter-clockwise on screen; the oval runs along the turned pad X axis.
    sameAxis(A.rotate([1, 0], -(+slot[3] || 0)), slotAxis);
    // The pad turned with its slot, so its capsule (4 x 2, 7.14 mm2) is an outline turned back by the same angle.
    const capsule = [.../\(gr_poly \(pts ([^\n]*?)\) \(width 0\)/.exec(slot[0])[1].matchAll(/\(xy ([-\d.]+) ([-\d.]+)\)/g)].map(m => [+m[1], +m[2]]);
    const capsuleArea = Math.abs(capsule.reduce((s, a, i) => { const b = capsule[(i + 1) % capsule.length]; return s + a[0] * b[1] - b[0] * a[1]; }, 0) / 2);
    assert.ok(Math.abs(capsuleArea - (4 + Math.PI)) < .01, at + "capsule copper, not an ellipse (" + capsuleArea + ")");
    sameAngle(-(+padOf("3")[3] || 0), placed[2].angle);
    const label = /\(fp_text user "MARK" \(at ([-\d.]+) ([-\d.]+)(?: ([-\d.]+))?\)[^\n]*/.exec(text);
    nearPoint(A.world([+label[1], +label[2]], origin), [mark.x, mark.y]);
    sameAngle(-(+label[3] || 0), mark.angle);
    assert.doesNotMatch(label[0], /\bmirror\b/, at + "the mirrored part's text stays readable");
    // Axis-aligned slots keep the pad rotation and size the oval along the matching pad axis.
    if (!angle) for (const [slotAngle, drill] of [[0, "(drill oval 3 0.6)"], [90, "(drill oval 0.6 3)"], [-90, "(drill oval 0.6 3)"], [180, "(drill oval 3 0.6)"]]) {
      const d = design(false, slotAngle), out = WaffleKiCad.exportBoard(d.project, d.doc).content;
      assert.match(out, new RegExp('\\(pad "2" thru_hole oval \\(at -4 0\\) \\(size 4 2\\) ' + drill.replace(/[()]/g, "\\$&")), "a capsule is KiCad's oval");
    }
  }

  // ---- IPC-2581: the placed package pins land on the pad features -------------------------------
  {
    const X = WaffleIPC2581, r = X.build(project, doc, {date: new Date(2026, 0, 1)});
    assert.ok(X.check(r.content).ok, JSON.stringify(X.check(r.content).errors));
    const tree = X.parse(r.content), all = (node, name, out = []) => { if (node.name === name) out.push(node); for (const c of node.children) all(c, name, out); return out; };
    const child = (node, name) => node.children.find(c => c.name === name), loc = node => [+child(node, "Location").attrs.x, +child(node, "Location").attrs.y];
    const comp = all(tree, "Component").find(c => c.attrs.refDes === "U1"), pkgNode = all(tree, "Package").find(p => p.attrs.name === comp.attrs.packageRef);
    const rotation = +(child(comp, "Xform")?.attrs.rotation || 0), mirrored = child(comp, "Xform")?.attrs.mirror === "true";
    let pins = 0;
    for (const pin of all(pkgNode, "Pin")) {
      const local = loc(pin), q = A.rotate([mirrored ? -local[0] : local[0], -local[1]], -rotation), p = [loc(comp)[0] + q[0], loc(comp)[1] - q[1]];
      const pad = all(tree, "Pad").find(f => child(f, "PinRef")?.attrs.componentRef === "U1" && child(f, "PinRef").attrs.pin === pin.attrs.number);
      nearPoint(p, loc(pad)); pins++;
    }
    assert.equal(pins, 3);
  }

  // ---- STEP: the generated body is the reflected package outline --------------------------------
  {
    const part = WaffleSTEP.model(project, doc.id, {}).parts.find(p => p.id === "p1"), m = part.matrix;
    const corners = part.body.loops[0].flatMap(e => [e.a, e.b]).map(([x, y]) => [m[0] * x + m[4] * y + m[12], -(m[1] * x + m[5] * y + m[13])]);
    A.bounds(corners).forEach((v, k) => near(v, pkg[k]));
  }

  // ---- EasyEDA Standard and Pro ------------------------------------------------------------------
  const files = edition => WaffleEasyEDAExport.export(project, {edition, scope: "document", documentId: doc.id}, {add() {}}).files;
  {
    const std = JSON.parse(files("standard").find(f => f.name.endsWith(".json")).text), U = .254;
    const origin = std.canvas.split("~").slice(16, 18).map(Number), mm = (x, y) => [(+x - origin[0]) * U, (+y - origin[1]) * U];
    const stdPads = std.shape.join("#@$").split("#@$").filter(s => s.startsWith("PAD~")).map(s => s.split("~"));
    for (const [i, p] of pads.entries()) nearPoint(mm(...stdPads.find(f => f[8] === p.number).slice(2, 4)), placed[i].at);
    const ends = stdPads.find(f => f[8] === "2")[14].split(" ").map(Number), a = mm(ends[0], ends[1]), b = mm(ends[2], ends[3]);
    nearPoint(a, core[0]); nearPoint(b, core[1]);
    sameAngle(-(+stdPads.find(f => f[8] === "3")[11]), placed[2].angle);
  }
  {
    const zip = WaffleImportFormats.unzip(files("pro")[0].bytes), rows = name => WaffleImportFormats.utf8(zip.get(name)).trim().split("\n").map(l => JSON.parse(l));
    const board = rows([...zip.keys()].find(k => k.endsWith(".epcb"))).find(r => r[0] === "COMPONENT"), footprint = [...zip.keys()].find(k => k.endsWith(".efoo"));
    // Pro angles are counter-clockwise with Y up.
    sameAngle(-board[6], angle);
    const mil = .0254, origin2 = [board[4] * mil, -board[5] * mil];
    for (const r of rows(footprint).filter(r => r[0] === "PAD")) {
      const i = pads.findIndex(p => p.number === r[5]), q = A.rotate([r[6] * mil, -r[7] * mil], -board[6]);
      nearPoint([origin2[0] + q[0], origin2[1] + q[1]], placed[i].at);
      // The slot turns from the pad axis.
      if (r[5] === "2") sameAxis(A.rotate([1, 0], -(r[8] + r[14] + board[6])), slotAxis);
      if (r[5] === "3") sameAngle(-(r[8] + board[6]), placed[2].angle);
    }
  }

  // ---- Altium PcbDoc: pads, holes, the exact curved region and readable text ----------------------
  {
    const out = WaffleAltiumExport.exportBoard(project, doc), MIL = .0254, val = s => parseFloat(s);
    const xy = (x, y) => [val(x) * MIL - out.offset[0], -(val(y) * MIL + out.offset[1])];
    const pins = records(out.content, "Pad");
    for (const [i, p] of pads.entries()) {
      const r = pins.find(r => r.NAME === p.number);
      nearPoint(xy(r.X, r.Y), placed[i].at, 2e-4);
      // Altium rotations are counter-clockwise with Y up; HOLEROTATION is relative to the pad.
      sameAngle(-val(r.ROTATION), placed[i].angle);
      if (p.number === "2") sameAxis(A.rotate([1, 0], -(val(r.ROTATION) + val(r.HOLEROTATION))), slotAxis);
    }
    const regions = records(out.content, "Region");
    assert.equal(regions.length, 1);
    const region = regions[0];
    assert.equal(region.ISSHAPEBASED, "TRUE", at + "the curved region keeps its arcs");
    assert.equal(+region.MAINCONTOURVERTEXCOUNT, outline.length);
    for (const [k, g] of outline.entries()) {
      assert.equal(region["KIND" + k], g.kind === "arc" ? "1" : "0");
      if (g.kind === "line") { nearPoint(xy(region["VX" + k], region["VY" + k]), g.a, 2e-4); continue; }
      const c = xy(region["CX" + k], region["CY" + k]), r = val(region["R" + k]) * MIL, sa = val(region["SA" + k]), ea = val(region["EA" + k]);
      nearPoint(c, g.c, 2e-4); near(r, g.r, 2e-4);
      // Altium sweeps counter-clockwise from SA to EA; the middle of the sweep is the middle of the board's arc.
      const middle = sa + turn(ea - sa) / 2, sweep = g.ccw ? turn(g.end - g.start) : -turn(g.start - g.end);
      nearPoint(A.arcPoint({c, r}, middle), A.arcPoint(g, g.start + sweep / 2), 2e-4);
    }
    const label = records(out.content, "Text").find(r => r.TEXT === "MARK");
    nearPoint(xy(label.X, label.Y), [mark.x, mark.y], 2e-4);
    sameAngle(-val(label.ROTATION), mark.angle);
    assert.equal(label.MIRROR, "FALSE", at + "the mirrored part's text stays readable");
  }

  // ---- IDF: the package outline of a mirrored part is reflected ----------------------------------
  {
    const w = WaffleIDF.write(project, doc, {date: "2026-11-19T12:00:00Z"});
    const place = /"FP" "(d1[^"]*)" "U1"\n([-\d.]+) ([-\d.]+) 0 ([-\d.]+) TOP/.exec(w.emn.text);
    assert.match(place[1], /_mirrored$/, at + "the reflected outline is its own package");
    const body = new RegExp('\\.ELECTRICAL\\n"FP" "' + place[1] + '" MM [\\d.]+\\n([\\s\\S]*?)\\.END_ELECTRICAL').exec(w.emp.text)[1];
    const frame = {x: +place[2], y: -place[3], angle: -place[4]};
    const corners = body.trim().split("\n").map(l => l.trim().split(/\s+/).map(Number)).map(r => A.world([r[1], -r[2]], frame));
    A.bounds(corners).forEach((v, k) => near(v, pkg[k], 1e-3));
    assert.deepEqual(WaffleMCAD.compare(project, doc, WaffleIDF.read(w.emn.text, w.emp.text)).map(x => x.label), [], at + "reading it back proposes nothing");
    // IDX uses the same reflected outline (mcad.js snapshot).
    const idx = WaffleMCAD.snapshot(project, doc).parts[0].body.outline;
    A.bounds(idx.map(([x, y]) => A.world([x, y], {x: item.x, y: item.y, angle}))).forEach((v, k) => near(v, pkg[k], 1e-3));
    assert.deepEqual(WaffleMCAD.compare(project, doc, WaffleIDX.read(WaffleIDX.baseline(project, doc, {date: "2026-11-19T12:00:00"}).text)).map(x => x.label), []);
  }
}

// ---- The rotation of a bottom part, in every format's own count ----------------------------------------
{
  // One library drawing, on top and turned over: left to right by a flip here, top to bottom by the importers of Altium, KiCad
  // and EasyEDA Pro, left to right by those of EAGLE and EasyEDA Standard, with their mark (turnedOver) or as 0.8.7 saved it.
  const D = Math.PI / 180, norm = a => ((a % 360) + 360) % 360, off = (a, b) => { const d = norm(a - b); return Math.min(d, 360 - d); };
  const LIB = [["1", -2, -1.5], ["2", -2, 1.5], ["3", 3, .5]], half = q => ({...q, x: 0 - q.x, y: 0 - q.y, angle: norm((q.angle || 0) + 180)});
  const fp = {name: "ASYM", pads: LIB.map(([number, x, y], k) => ({number, x, y, w: k ? 1 : 1.6, h: .6, shape: "rect", layer: "Top"})),
    shapes: [{kind: "path", layer: "Silk", points: [[-3, -2.5], [-1, -2.5]], width: .15}]}, over = A.pcbMirror.footprint(fp);
  const spun = {...over, pads: over.pads.map(half), shapes: over.shapes.map(s => ({...s, points: s.points.map(([x, y]) => [0 - x, 0 - y])}))};
  const KINDS = {T: ["Top", {footprint: fp}], F: ["Bottom", {footprint: over, mirrorOf: "T"}], I: ["Bottom", {footprint: spun}],
    E: ["Bottom", {footprint: over, turnedOver: true}], O: ["Bottom", {footprint: over, category: "Eagle footprints"}]}, ANGLES = [0, 30, 137.5, 270];
  const make = flips => {
    const project = A.project("Rotations", []), doc = project.documents.find(d => d.kind === "pcb"), want = new Map();
    doc.outline = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]];
    Object.entries(KINDS).forEach(([kind, [layer, def]], k) => {
      project.library.push({id: kind, name: "ASYM", prefix: "U", category: "IC", symbol: {pins: LIB.map(([n], i) => ({number: n, name: n, x: -5.08, y: 2.54 * i})), shapes: []}, ...def});
      ANGLES.forEach((angle, n) => {
        const ref = kind + n, item = {id: ref, kind: "part", def: kind, ref, value: "V", x: 10 + 20 * n, y: 10 + 18 * k, angle, layer, pinNets: {}};
        doc.items.push(item);
        // Counter-clockwise, seen from the top, from the library drawing turned over top to bottom (Altium, KiCad): the drawing
        // turned over left to right is that one half a turn round. A flip here takes r to 180 - r.
        const r = norm((layer === "Bottom" && kind !== "I" ? 180 : 0) - angle);
        want.set(ref, {side: (layer === "Bottom") !== flips % 2 > 0 ? "Bottom" : "Top", r: flips % 2 ? norm(180 - r) : r, x: item.x, y: item.y});
      });
    });
    for (let n = 0; n < flips; n++) WaffleBoardEdit.flip(doc, project, doc.items.map(i => i.id), {about: "each"});
    return {project, doc, want};
  };
  const up = (p, a) => [p[0] * Math.cos(a * D) - p[1] * Math.sin(a * D), p[0] * Math.sin(a * D) + p[1] * Math.cos(a * D)];
  for (const flips of [0, 1, 2]) {
    const {project, doc, want} = make(flips), defs = new Map(project.library.map(d => [d.id, d])), below = ref => want.get(ref).side === "Bottom", seen = ref => below(ref) ? 180 - want.get(ref).r : want.get(ref).r;
    // The board itself: its pads are the library's, turned over top to bottom on the bottom, turned by r.
    for (const i of doc.items) {
      const w = want.get(i.ref);
      for (const p of defs.get(i.def).footprint.pads) { const l = LIB.find(q => q[0] === p.number), q = up([l[1], below(i.ref) ? l[2] : -l[2]], w.r); nearPoint(A.world([p.x, p.y], i), [w.x + q[0], w.y - q[1]]); }
    }
    const tell = (format, rows, count) => {
      assert.equal(rows.length, want.size, format);
      for (const [ref, r] of rows) assert.ok(off(r, count(ref)) < 1e-3, format + ", " + ref + ", flipped " + flips + ": " + r + " for " + norm(count(ref)));
    };
    // The file's own footprints are the library drawing, seen from the top, whichever side their parts are on.
    const drawn = (format, pads) => { for (const [n, x, y] of pads) { const l = LIB.find(q => q[0] === String(n)); assert.ok(Math.hypot(x - l[1], y + l[2]) < .02, format + ", flipped " + flips + ": pad " + n + " at " + x + ", " + y); } };
    const altiumCount = ref => want.get(ref).r;
    tell("Waffle", doc.items.map(i => [i.ref, A.pcbMirror.rotation(i, defs)]), altiumCount);
    tell("Altium", records(WaffleAltiumExport.exportBoard(project, doc).content, "Component").map(r => [r.SOURCEDESIGNATOR, +r.ROTATION]), altiumCount);
    tell("KiCad", WaffleKiCad.exportBoard(project, doc).content.split(/\n\s*(?=\(footprint )/).slice(1).map(b => [/fp_text reference "([^"]+)"|property "Reference" "([^"]+)"/.exec(b).slice(1).find(Boolean), +(/\(at [-\d.]+ [-\d.]+(?: ([-\d.]+))?\)/.exec(b)[1] || 0)]), altiumCount);
    const placed = pnpAssembler => WafflePickAndPlace.computePlacements(WaffleFabOutputs.analyse(project, doc, {}), {pnpAssembler}).placements.map(p => [p.ref, p.rotation]);
    tell("pick and place", placed("none"), altiumCount); tell("pick and place, seen from the bottom", placed("macrofab"), seen);
    // Gerber X3 draws rotation zero on the bottom as the part of the top turned over left to right (specification 2022.02,
    // 5.6.16), as KiCad's own component files have it: from the library drawing and .CRot a reader finds every pin of the file.
    const film = WaffleFabOutputs.build(project, doc, {x3: true, origin: "absolute", date: new Date(2026, 0, 1)}).files.filter(f => /-Components-/.test(f.name)).map(f => f.content).join("");
    const found = [...film.matchAll(/%TO\.C,(\w+)\*%\n%TO\.CRot,([\d.]+)\*%[^]*?(?=%TO\.C,\w+\*%\n%TO\.CRot|M02)/g)];
    tell("Gerber X3", found.map(([, ref, r]) => [ref, +r]), ref => want.get(ref).r + (below(ref) ? 180 : 0));
    for (const [part, ref, r] of found) for (const [, , n, x, y] of part.matchAll(/%TO\.P,(\w+),(\d)\*%[^]*?X(-?\d+)Y(-?\d+)D03/g)) {
      const w = want.get(ref), l = LIB.find(q => q[0] === n), q = up([below(ref) ? -l[1] : l[1], -l[2]], +r);
      nearPoint([x / 1e6, y / 1e6], [w.x + q[0], q[1] - w.y], 2e-6);
    }
    const files = edition => WaffleEasyEDAExport.export(project, {edition, scope: "document", documentId: doc.id}, {add() {}}).files;
    const std = JSON.parse(files("standard").find(f => f.name.endsWith(".json")).text).shape.filter(s => s.startsWith("LIB~")).map(s => s.split("#@$"));
    tell("EasyEDA Standard", std.map(s => [s.find(t => t.startsWith("TEXT~P~")).split("~")[10], +s[0].split("~")[4]]), ref => want.get(ref).r + (below(ref) ? 180 : 0));
    {
      const zip = WaffleImportFormats.unzip(files("pro")[0].bytes), rows = name => WaffleImportFormats.utf8(zip.get(name)).trim().split("\n").map(l => JSON.parse(l)), names = [...zip.keys()], b = rows(names.find(k => k.endsWith(".epcb")));
      tell("EasyEDA Pro", b.filter(r => r[0] === "COMPONENT").map(c => [b.find(r => r[0] === "ATTR" && r[3] === c[1] && r.includes("Designator")).find((v, k, r) => r[k - 1] === "Designator"), c[6]]), altiumCount);
      for (const f of names.filter(k => k.endsWith(".efoo"))) drawn("EasyEDA Pro", rows(f).filter(r => r[0] === "PAD").map(r => [r[5], r[6] * .0254, r[7] * .0254]));
      // KiCad's reader of these projects stops at a component without its origin (source, version, tags).
      const parts = JSON.parse(WaffleImportFormats.utf8(zip.get("project.json")));
      for (const kind of ["symbols", "footprints", "devices"]) for (const row of Object.values(parts[kind])) for (const key of ["source", "version", "tags", "custom_tags"]) assert.ok(Object.hasOwn(row, key), kind + " " + key);
    }
    {
      const text = WaffleEagleExport.export(project, {scope: "document", documentId: doc.id}, {add() {}}).files.find(f => f.name.endsWith(".brd")).text;
      // MR: turned, then turned over left to right.
      tell("EAGLE", [...text.matchAll(/<element name="([^"]+)"[^>]* rot="(M?)R([-\d.]+)"/g)].map(m => { assert.equal(!!m[2], below(m[1])); return [m[1], +m[3]]; }), seen);
      const packages = [...text.matchAll(/<package name="[^"]+"[^>]*>([\s\S]*?)<\/package>/g)]; assert.equal(packages.length, 1, "one drawing for both sides");
      drawn("EAGLE", [...packages[0][1].matchAll(/<smd name="([^"]+)" x="([-\d.]+)" y="([-\d.]+)"/g)].map(m => [m[1], +m[2], +m[3]]));
    }
    {
      // IPC-2581: a package as drawn; mirror="true" turns it over left to right after the turn (KiCad writes it so).
      const text = WaffleIPC2581.build(project, doc, {date: new Date(2026, 0, 1)}).content;
      tell("IPC-2581", [...text.matchAll(/<Component refDes="([^"]+)"[^>]*>([\s\S]*?)<\/Component>/g)].map(m => { assert.equal(/mirror="true"/.test(m[2]), below(m[1]), m[1]); return [m[1], +(/rotation="([-\d.]+)"/.exec(m[2])?.[1] || 0)]; }), seen);
      for (const m of text.matchAll(/<Package name="[^"]+"[\s\S]*?<\/Package>/g)) drawn("IPC-2581", [...m[0].matchAll(/<Pin number="([^"]+)"[^>]*>(?:<Xform[^>]*>)?\s*<Location x="([-\d.]+)" y="([-\d.]+)"/g)].map(q => [q[1], +q[2], +q[3]]));
    }
    {
      // ODB++: turned clockwise, then turned over left to right (M).
      const data = WaffleODBData, out = new Map(); let electrical;
      globalThis.WaffleODBData = {...data, electrical: (...a) => { const w = data.electrical(...a); return electrical = {...w, write: (files, root) => { const s = w.write(files, root); for (const [k, v] of files) out.set(k, v); return s; }}; }};
      try { WaffleODB.build(project, doc.id, {origin: "absolute"}); } finally { globalThis.WaffleODBData = data; }
      const rows = [...out].filter(([k]) => /comp_\+_(top|bot)\/components$/.test(k)).flatMap(([, v]) => String(v).split("\n")).filter(l => l.startsWith("CMP ")).map(l => l.split(" "));
      tell("ODB++", rows.map(f => { assert.equal(f[5], below(f[6]) ? "M" : "N", f[6]); return [f[6], -f[4]]; }), seen);
    }
  }
}

// ---- A board turned over in a panel, and a variant's alternate on the bottom ---------------------------
{
  // The same footprint and model (its origin 1 mm right of and 0.5 mm above the part's) on each side: as drawn, flipped here,
  // imported as Altium and KiCad have it (spun) and as EAGLE has it (over). "alt" is drawn alike.
  const D = Math.PI / 180, LIB = [["1", -2, -1.5], ["2", -2, 1.5], ["3", 3, .5]], half = o => ({...o, x: 0 - (o.x || 0), y: 0 - (o.y || 0)});
  const fp = {name: "ASYM", height: 1, pads: LIB.map(([number, x, y]) => ({number, x, y, w: 1, h: .6, shape: "rect", layer: "Top"})), shapes: [{kind: "path", style: "package", closed: true, width: .1, points: [[-2, -3], [3, -3], [3, -1], [0, -1], [0, 3], [-2, 3]]}]};
  const over = A.pcbMirror.footprint(fp), spun = {...over, pads: over.pads.map(half), shapes: over.shapes.map(s => ({...s, points: s.points.map(([x, y]) => [0 - x, 0 - y])}))};
  const model3d = {file: "body.step", stepText: WaffleSTEP.build({name: "Body", documents: [{id: "b", kind: "pcb", name: "Body", outline: [[0, 0], [1, 0], [1, 2], [0, 2]], items: []}], library: []}, "b", {}).data, offset: [1, .5, 0], rotation: [0, 0, 30]};
  const make = withModel => {
    const project = A.project("Turned", []), doc = project.documents.find(d => d.kind === "pcb"), m = withModel ? {model3d} : {}, turned = withModel ? {model3d: A.pcbMirror.halfTurn(model3d)} : {};
    doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40], [0, 0]];
    const symbol = {pins: LIB.map(([n], i) => ({number: n, name: n, x: -5.08, y: 2.54 * i})), shapes: []};
    for (const [id, footprint, more] of [["top", fp, m], ["flip", over, {mirrorOf: "top", modelTurned: true, ...m}], ["spun", spun, m], ["over", over, {turnedOver: true, ...turned}], ["alt", {...fp, name: "ALT"}, m]])
      project.library.push({id, name: id, prefix: "U", category: "IC", symbol, footprint, ...more});
    [["T", "top", "Top", 30], ["F", "flip", "Bottom", 330], ["S", "spun", "Bottom", 330], ["O", "over", "Bottom", 330]].forEach(([ref, def, layer, angle], k) =>
      doc.items.push({id: "p" + ref, kind: "part", def, ref, value: "V", link: "l" + ref, x: 8 + 14 * k, y: 20, angle, layer, pinNets: {}}));
    return {project, doc};
  };
  // Where a part's drawing has a point of the library's, seen from the top.
  const at = (project, i, [x, y]) => { const defs = new Map(project.library.map(d => [d.id, d])), r = A.pcbMirror.rotation(i, defs) * D, v = i.layer === "Bottom" ? y : -y; return [i.x + x * Math.cos(r) - v * Math.sin(r), i.y - x * Math.sin(r) - v * Math.cos(r)]; };
  const origin = p => p.matrix && [p.matrix[0] * p.model.placement.matrix[12] + p.matrix[4] * p.model.placement.matrix[13] + p.matrix[12], -(p.matrix[1] * p.model.placement.matrix[12] + p.matrix[5] * p.model.placement.matrix[13] + p.matrix[13])];
  {
    const {project, doc} = make(true), panel = WafflePanel.create(project, {board: doc.id, rows: 1, cols: 3, cells: {"0,1": {mirror: true}, "0,2": {mirror: true, rotation: 90}}});
    project.documents.push(panel);
    const G = WafflePanel.layout(project, panel), flat = WafflePanel.flatten(project, panel), turned = {...project, library: [...flat.defs.values()], documents: [...project.documents, flat.doc]}, model = WafflePanel.analyse(project, panel, {});
    assert.ok(flat.defs.size <= project.library.length + 3 && model.defs.size <= project.library.length + 3, "one turned-over footprint for all its parts");
    const placed = new Map(WafflePickAndPlace.computePlacements(model, {pnpAssembler: "none"}).placements.map(p => [p.ref, p])), bodies = WaffleSTEP.model(turned, flat.doc, {}).parts;
    const ipc = WaffleIPC2581.build(project, panel, {date: new Date(2026, 0, 1), panelId: panel.id, model}).content, packages = new Map([...ipc.matchAll(/<Package name="([^"]+)"[\s\S]*?<\/Package>/g)].map(m => [m[1], [...m[0].matchAll(/<Pin number="([^"]+)"[^>]*>(?:<Xform[^>]*>)?\s*<Location x="([-\d.]+)" y="([-\d.]+)"/g)].map(q => [q[1], +q[2], +q[3]])]));
    const components = new Map([...ipc.matchAll(/<Component refDes="([^"]+)" packageRef="([^"]+)"[^>]*>([\s\S]*?)<\/Component>/g)].map(m => [m[1], {pins: packages.get(m[2]), turn: +(/rotation="([-\d.]+)"/.exec(m[3])?.[1] || 0) * D, sign: /mirror="true"/.test(m[3]) ? -1 : 1, at: /<Location x="([-\d.]+)" y="([-\d.]+)"/.exec(m[3]).slice(1).map(Number)}]));
    let k = 0;
    for (const inst of G.instances) for (const own of doc.items) {
      const ref = own.ref + "_" + inst.index, i = flat.doc.items.filter(i => i.kind === "part")[k++], defs = flat.defs, pads = defs.get(i.def).footprint.pads, c = components.get(ref);
      assert.equal(i.layer || "Top", inst.mirror === (own.layer === "Top") ? "Bottom" : "Top", ref);
      for (const [n, x, y] of LIB) {
        const want = inst.T(at(project, own, [x, y])), pad = pads.find(p => p.number === n), pin = c.pins.find(p => p[0] === n);
        nearPoint(A.world([pad.x, pad.y], i), want, 1e-3); nearPoint(at({library: [...defs.values()]}, i, [x, y]), want, 1e-3);
        nearPoint([c.at[0] + c.sign * (pin[1] * Math.cos(c.turn) - pin[2] * Math.sin(c.turn)), c.at[1] + pin[1] * Math.sin(c.turn) + pin[2] * Math.cos(c.turn)], [want[0], G.H - want[1]], 2e-3);
      }
      const turn = ((placed.get(ref).rotation - A.pcbMirror.rotation(i, defs)) % 360 + 360) % 360; assert.ok(turn < 1e-6 || turn > 359.999, ref + ": pick and place");
      nearPoint(origin(bodies.find(b => b.id === i.id)), inst.T(at(project, own, [1, -.5])), 2e-3);
    }
    // The order texts name the boards that lie flipped, and the direction of a turn.
    const text = WafflePanel.describe(G, "Panel"); assert.match(text, /_2 .* 0 deg, flipped \(bottom side up\)/); assert.match(text, /_3 .* 90 deg clockwise, flipped/); assert.doesNotMatch(text, /_1 .*flipped/);
    assert.match(WafflePanel.drawing(project, panel, {}).content, /90° clockwise · flipped/);
    // ODB++ lists the parts of each board in the panel for every variant.
    const variant = WaffleVariants.create(project, {name: "No S"}); WaffleVariants.setParts(project, variant.id, ["lS"], {fitted: false});
    const data = WaffleODBData, out = new Map(); globalThis.WaffleODBData = {...data, electrical: (...a) => { const w = data.electrical(...a); return {...w, write: (files, root) => { const r = w.write(files, root); for (const [k, v] of files) out.set(k, v); return r; }}; }};
    try { WaffleODB.build(project, doc.id, {panelId: panel.id}); } finally { globalThis.WaffleODBData = data; }
    const bom = [...out].find(([k]) => /steps\/panel\/boms\/[^/]+\/bom$/.test(k))[1], refs = [...String(bom).matchAll(/^REF (\S+)/gm)].map(m => m[1]).sort();
    assert.deepEqual(refs, ["T", "F", "O"].flatMap(r => [r + "_2", r + "_3"]).sort()); assert.match(String(bom), new RegExp("^BRD " + panel.name + "$", "m"));
  }
  for (const withModel of [false, true]) {
    const {project, doc} = make(withModel);
    project.variants = [{id: "v", name: "V", parts: Object.fromEntries(doc.items.map(i => ["l" + i.ref, {alternate: {def: "alt"}}]))}];
    const read = variant => { const m = WaffleSTEP.model(project, doc, {variant}).parts, s = WaffleMCAD.snapshot(project, doc, {variant}).parts; return doc.items.map(i => [m.find(p => p.id === i.id), s.find(p => p.id === i.id)]); }, base = read(""), alt = read("v");
    const ring = (list, near) => list.every(p => near.some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3)), points = p => { const f = WaffleSTEP.flattenLoop(p.body.loops[0], .02), out = []; for (let k = 0; k < f.length; k += 2) out.push([f[k], f[k + 1]]); return out; };
    doc.items.forEach((i, k) => {
      const [a, sa] = base[k], [b, sb] = alt[k];
      if (withModel) { nearPoint(origin(b), at(project, i, [1, -.5]), 2e-3); a.model.placement.matrix.forEach((v, n) => near(b.model.placement.matrix[n], v, 1e-6)); }
      else assert.ok(ring(points(a), points(b)) && ring(points(b), points(a)), i.ref + ": the alternate's body lies as the part's own");
      assert.ok(ring(sa.body.outline, sb.body.outline) && ring(sb.body.outline, sa.body.outline), i.ref + ": the alternate's outline for MCAD");
    });
  }
}

// ---- An alternate drawn with its lands on the bottom for a part on the top (a contact) stays so there ------------------
{
  const {project, doc} = design(false), contact = {...A.clone(project.library[0]), id: "contact"}; for (const p of contact.footprint.pads) p.layer = "Bottom"; contact.footprint.shapes = [];
  project.library.push(contact); const defs = new Map(project.library.map(d => [d.id, d]));
  assert.equal(A.pcbMirror.inPlaceOf(contact, defs.get("d1"), defs, false), contact);
  assert.ok(A.pcbMirror.inPlaceOf(contact, defs.get("d1"), defs, true).footprint.pads.every(p => p.layer === "Top"));
}

// ---- Libraries made from a board: every footprint as the library draws it ------------------------------
{
  // The bottom parts of an imported board: turned over top to bottom (KiCad, Altium) and left to right (EAGLE), with a model.
  const LIB = [["1", -2, -1.5], ["2", -2, 1.5], ["3", 3, .5]], fp = {name: "ASYM", pads: LIB.map(([number, x, y]) => ({number, x, y, w: 1.6, h: .6, shape: "rect", layer: "Top"})), shapes: []};
  const over = A.pcbMirror.footprint(fp), spun = {...over, pads: over.pads.map(p => ({...p, x: 0 - p.x, y: 0 - p.y}))}, model = {file: "body.step", offset: [1, .5, 0], rotation: [0, 0, 30]};
  const project = A.project("Libraries", []), doc = project.documents.find(d => d.kind === "pcb"), pads = d => d.footprint.pads.map(p => [p.number, p.x + 0, p.y + 0, p.layer]);
  for (const [id, footprint, more] of [["spun", spun, {model3d: model}], ["over", over, {turnedOver: true, model3d: A.pcbMirror.halfTurn(model)}], ["plain", over, {}]]) {
    project.library.push({id, name: id, prefix: "U", category: "IC", footprint: {...footprint, name: id}, ...more});
    // "plain" is a footprint someone drew with its pads on the bottom, for a part on the top.
    doc.items.push({id: "p-" + id, kind: "part", def: id, ref: id, value: "", x: 10, y: 10, angle: 0, layer: id === "plain" ? "Top" : "Bottom", pinNets: {}});
  }
  A.validate(project);
  const drawn = LIB.map(([n, x, y]) => [n, x, y, "Top"]), as = id => id === "plain" ? pads({footprint: over}) : drawn;
  for (const f of WaffleKiCadLibraryExport.exportModLib(project, {}).files.filter(f => /\.kicad_mod$/.test(f.name))) {
    const got = [...f.content.matchAll(/\(pad "(\d)" smd \S+ \(at ([-\d.]+) ([-\d.]+)[^)]*\)[^\n]*\(layers "([FB])\.Cu"/g)].map(m => [m[1], +m[2], +m[3], m[4] === "F" ? "Top" : "Bottom"]);
    assert.deepEqual(got, as(f.pattern), "KiCad library: " + f.pattern);
    if (f.pattern !== "plain") { const m = /\(offset \(xyz ([-\d.]+) ([-\d.]+)[\s\S]*?\(rotate \(xyz \S+ \S+ ([-\d.]+)\)/.exec(f.content); assert.deepEqual([+m[1], +m[2], (+m[3] + 360) % 360], [1, .5, 330], f.pattern + ": model"); }
  }
  const altium = WaffleTranslators.import([{name: "Parts.PcbLib", bytes: WaffleAltiumExport.exportPcbLib(project, {}).bytes}], {name: "Parts"}).model.library;
  assert.equal(altium.length, 3);
  for (const d of altium) for (const [k, p] of pads(d).entries()) { const w = as(d.footprint.name)[k]; assert.equal(p[3], w[3], d.footprint.name); nearPoint([p[1], p[2]], [w[1], w[2]], 1e-3); }
  for (const id of ["spun", "over", "plain"]) {
    const lib = {id: "lib", name: "Lib", defs: []}, def = project.library.find(d => d.id === id), entry = WaffleLibrary.saveToLibrary(lib, def, project);
    assert.deepEqual(pads(entry), as(id), "Save to library: " + id); assert.ok(!("turnedOver" in entry));
    if (id !== "plain") assert.deepEqual([entry.model3d.offset, entry.model3d.rotation], [model.offset, model.rotation], id + ": model");
    // An update from the library may not turn over the footprint of a part that lies on the board.
    assert.equal(!!def.libraryRef, id === "plain", id);
  }
  // 0.8.8 stored such an entry as it lies there, and linked it. Saved again, the link goes. An entry that was drawn for the
  // top since is turned over for the part, in the drawing its angle counts from, for all of a footprint's parts or for some.
  for (const id of ["spun", "over"]) for (const refs of [null, [id]]) {
    const q = A.clone(project), board = q.documents.find(d => d.kind === "pcb"), def = q.library.find(d => d.id === id), part = board.items.find(i => i.ref === id), lib = {id: "lib", name: "Lib", defs: []};
    const on = () => { const own = q.library.find(d => d.id === part.def); return own.footprint.pads.map(p => [p.number, ...A.world([p.x, p.y], part).map(v => +v.toFixed(6)), p.layer]); }, was = on();
    const {libraryRef, ...stored} = A.clone(def); lib.defs.push({...stored, rev: 1}); def.libraryRef = WaffleLibrary.libraryRefFor(lib, lib.defs[0]);
    assert.equal(WaffleLibrary.libraryStatus(def, [lib], q).state, "current");
    const link = def.libraryRef, entry = WaffleLibrary.saveToLibrary(lib, def, q); assert.ok(!def.libraryRef, id + ": the link goes"); assert.deepEqual(pads(entry), drawn);
    def.libraryRef = link; if (refs) board.items.push({...part, id: "second", ref: "second"});
    WaffleLibraryDiff.applyUpdate(q, def, lib, entry, refs);
    assert.equal(part.layer, "Bottom"); assert.deepEqual(on(), was, id + ": the pads stay on their side and place");
    if (!refs) assert.ok(!q.library.find(d => d.id === part.def).libraryRef);
  }
}

// ---- The mechanical layers of such a library, and which of two copies of a footprint it has ------------
{
  const PADS = [["1", -2, -1.5], ["2", -2, 1.5], ["3", 3, .5]].map(([number, x, y]) => ({number, x, y, w: 1.6, h: .6, shape: "rect", layer: "Top"}));
  const make = (category, sourceName, rows) => {
    const project = A.project("Layers", []), doc = project.documents.find(d => d.kind === "pcb"); doc.sourceName = sourceName;
    for (const [id, name, below, layers] of rows) {
      const fp = {name, pads: PADS, shapes: layers.map((layer, k) => ({kind: "path", layer, width: .1, points: [[-3 - k, -2], [2, -2]]}))}, over = A.pcbMirror.footprint(fp);
      const footprint = below ? {...over, pads: over.pads.map(p => ({...p, x: 0 - p.x, y: 0 - p.y})), shapes: over.shapes.map(s => ({...s, points: s.points.map(([x, y]) => [0 - x, 0 - y])}))} : fp;
      project.library.push({id, name, prefix: "U", category, sourceName, footprint});
      doc.items.push({id: "p-" + id, kind: "part", def: id, ref: id, value: "", x: 10, y: 10, angle: 0, layer: below ? "Bottom" : "Top", pinNets: {}});
    }
    return {project, doc};
  };
  const kicad = make("KiCad footprints", "b.kicad_pcb", [["U1", "BELOW", true, ["Mechanical 16", "Mechanical 14", "Mechanical 18", "Mechanical 12"]]]).project;
  const text = WaffleKiCadLibraryExport.exportModLib(kicad, {}).files.find(f => /\.kicad_mod$/.test(f.name)).content;
  for (const layer of ["F.CrtYd", "F.Fab", "F.Adhes", "Eco2.User"]) assert.ok(text.includes('"' + layer + '"'), layer);
  assert.doesNotMatch(text, /"B\./, "nothing of the footprint stays on the back");
  // An Altium board pairs its mechanical layers as it likes: their names say which. The rest stay.
  const {project, doc} = make("PCB footprints", "b.PcbDoc", [["U1", "BELOW", true, ["Mechanical 5", "Mechanical 3", "Mechanical 13", "Mechanical 7"]],
    ["U2", "BOTH", true, ["Mechanical 5", "Mechanical 10"]], ["U3", "BOTH", false, ["Mechanical 4", "Mechanical 9"]]]);
  doc.layerNames = {"Mechanical 5": "Bottom Courtyard", "Mechanical 4": "Top Courtyard", "Mechanical 3": "Assembly Bot", "Mechanical 2": "Assembly Top", "Mechanical 7": "Assembly Notes", "Mechanical 13": "Bottom Body"};
  const lib = new Map(WaffleTranslators.import([{name: "Parts.PcbLib", bytes: WaffleAltiumExport.exportPcbLib(project, {}).bytes}], {name: "Parts"}).model.library.map(d => [d.footprint.name, d.footprint]));
  const layers = name => lib.get(name).shapes.map(s => s.layer).filter(l => /^Mech/.test(l)).sort();
  assert.deepEqual([...lib.keys()].sort(), ["BELOW", "BOTH"]);
  assert.deepEqual(layers("BELOW"), ["Mechanical 13", "Mechanical 2", "Mechanical 4", "Mechanical 7"]);
  assert.deepEqual(layers("BOTH"), ["Mechanical 4", "Mechanical 9"], "the copy of the part on the top is the library's");
  assert.ok([...lib.values()].every(fp => fp.pads.every(p => p.layer === "Top")));
}

// ---- An EAGLE board with a package drawn for the top with its lands on the bottom (a contact, a socket) ----------------
{
  const project = A.project("Contacts", []), doc = project.documents.find(d => d.kind === "pcb"), turns = {T0: 0, T1: 30, T2: 222.5, B0: 0, B1: 30};
  doc.outline = [[0, 0], [100, 0], [100, 40], [0, 40], [0, 0]];
  project.library.push({id: "c", name: "CONTACT", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "CONTACT", pads: [["1", -2, -1.5], ["2", 3, .5]].map(([number, x, y]) => ({number, x, y, w: 1.6, h: .6, shape: "rect", layer: "Top"})), shapes: []}});
  Object.entries(turns).forEach(([ref, angle], k) => doc.items.push({id: ref, kind: "part", def: "c", ref, value: "", x: 10 + 15 * k, y: 20, angle: -angle, pinNets: {}}));
  WaffleBoardEdit.flip(doc, project, ["B0", "B1"], {about: "each"});
  const text = WaffleEagleExport.export(project, {scope: "document", documentId: doc.id}, {add() {}}).files.find(f => f.name.endsWith(".brd")).text.replace(/(<smd [^>]*layer=)"1"/g, '$1"16"');
  const read = WaffleTranslators.import([{name: "c.brd", bytes: new TextEncoder().encode(text)}], {name: "c"}).model, board = read.documents.find(d => d.kind === "pcb"), own = new Map(read.library.map(d => [d.id, d]));
  const file = new Map([...text.matchAll(/<element name="([^"]+)"[^>]* rot="M?R([-\d.]+)"/g)].map(m => [m[1], +m[2]]));
  // The second time as 0.8.8 saved it, without the marks: the sides of the parts tell.
  for (const marked of [true, false]) {
    if (!marked) for (const d of read.library) { assert.equal(typeof d.turnedOver, "boolean"); delete d.turnedOver; }
    const altium = new Map(records(WaffleAltiumExport.exportBoard(read, board).content, "Component").map(r => [r.SOURCEDESIGNATOR, +r.ROTATION]));
    const placed = new Map(WafflePickAndPlace.computePlacements(WaffleFabOutputs.analyse(read, board, {}), {pnpAssembler: "none"}).placements.map(p => [p.ref, p.rotation]));
    for (const i of board.items.filter(i => i.kind === "part")) {
      const below = i.ref[0] === "B", want = below ? 180 - file.get(i.ref) : file.get(i.ref);
      assert.equal(i.layer === "Bottom", below); assert.deepEqual([...new Set(own.get(i.def).footprint.pads.map(p => p.layer))], [below ? "Top" : "Bottom"]);
      sameAngle(altium.get(i.ref), want); sameAngle(placed.get(i.ref), want);
    }
  }
}

// ---- A part whose model, 3D body and designator were placed by hand: another footprint, and a flipped board of a panel --------
{
  const stepText = WaffleSTEP.build({name: "Body", documents: [{id: "b", kind: "pcb", name: "Body", outline: [[0, 0], [1, 0], [1, 2], [0, 2]], items: []}], library: []}, "b", {}).data;
  const model = o => ({file: "body.step", stepText, offset: [0, 0, 0], rotation: [0, 0, 0], ...o}), pads = [["1", 2, -1], ["2", -1, -1]].map(([number, x, y]) => ({number, x, y, w: .8, h: .6, shape: "rect", layer: "Top"}));
  const fp = {name: "OWN", pads, shapes: []}, over = A.pcbMirror.footprint(fp), spun = {...over, pads: over.pads.map(p => ({...p, x: 0 - p.x, y: 0 - p.y}))}, defsOf = p => new Map(p.library.map(d => [d.id, d]));
  const make = (def, layer) => {
    const project = A.project("Own", []), doc = project.documents.find(d => d.kind === "pcb"); doc.outline = [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]];
    for (const [id, footprint] of [["top", fp], ["read", spun]]) project.library.push({id, name: id, prefix: "U", category: "IC", footprint, model3d: model()});
    doc.items.push({id: "u", kind: "part", def, ref: "U1", value: "", x: 7, y: 8, angle: 30, layer, pinNets: {}, model3d: model({offset: [1.5, .7, 0], rotation: [0, 0, 20]}), designator: {x: 1, y: 2, angle: 10}});
    return {project, doc, item: doc.items[0]};
  };
  // Where the model has its origin and its X axis on the board.
  const stands = (project, doc) => { const {matrix: P, model: {placement: {matrix: M}}} = WaffleSTEP.model(project, doc, {generated: false}).parts[0], at = (T, v) => [0, 1, 2].map(k => T[k] * v[0] + T[4 + k] * v[1] + T[8 + k] * v[2] + T[12 + k]); return [[0, 0, 0], [1, 0, 0]].map(v => at(P, at(M, v))); };
  const same = (a, b, why) => a.flat().forEach((v, k) => assert.ok(Math.abs(v - b.flat()[k]) < 1e-6, why + ": " + a + " for " + b));
  {
    const {project, doc, item} = make("read", "Bottom"), was = stands(project, doc), D = () => [...A.world([item.designator.x, item.designator.y], item), (item.angle + item.designator.angle) % 360];
    item.bodies3d = [{id: "x", type: "extruded", layer: "Mechanical 13", side: "Bottom", ownerSide: "Bottom", rings: [[[0, 0], [2, 0], [2, 1], [0, 1]]], at: [.5, .25], angle: 20, z0: 0, z1: 1}];
    const label = D(), ring = () => item.bodies3d[0].rings[0].map(p => A.world(p, item)), body = ring();
    doc.pcbDrawing = {annotations: {r1: [{field: "ref", text: "U1", at: [1, 2], angle: 10, layer: "Bottom silk", size: 1}]}}; item.sourceRecord = "r1";
    const row = () => { const a = doc.pcbDrawing.annotations.r1[0]; return [...A.world(a.at, item), (item.angle + a.angle) % 360]; }, drawn = row();
    WaffleBoardEdit.redefine(doc, project, item, project.library.find(d => d.id === "top"));
    assert.equal(item.angle, 210); assert.equal(defsOf(project).get(item.def).mirrorOf, "top");
    same([D()], [label], "designator"); same(ring(), body, "3D body"); same([row()], [drawn], "label row");
    delete item.bodies3d; same(stands(project, doc), was, "model");
  }
  for (const flipped of [false, true]) {
    const {project, doc} = make("top", "Top"); if (flipped) WaffleBoardEdit.flip(doc, project, ["u"]);
    const panel = WafflePanel.create(project, {board: doc.id, rows: 1, cols: 1, cells: {"0,0": {mirror: true}}}); project.documents.push(panel);
    const flat = WafflePanel.flatten(project, panel), part = flat.doc.items.find(i => i.kind === "part"), again = A.clone(project), board = again.documents.find(d => d.id === doc.id);
    WaffleBoardEdit.flip(board, again, ["u"]); Object.assign(board.items[0], {x: part.x, y: part.y, angle: part.angle});
    same(stands({...project, library: [...flat.defs.values()], documents: [...project.documents, flat.doc]}, flat.doc), stands(again, board), "model of a part " + (flipped ? "flipped here" : "on the top") + " in a flipped board");
  }
}

// ---- KiCad: the texts of a part without places of their own stand above and below it, however its footprint is drawn ----
{
  const {project, doc} = design(false); doc.items[0].mirror = false; WaffleBoardEdit.flip(doc, project, ["p1"]);
  const text = WaffleKiCad.exportBoard(project, doc).content, at = re => re.exec(text).slice(1).map(v => +(v || 0)), [, y, turned] = at(/\(footprint [\s\S]*?\(at ([-\d.]+) ([-\d.]+)(?: ([-\d.]+))?\)/);
  const place = kind => { const [lx, ly] = at(new RegExp('\\((?:fp_text ' + kind + '|property "' + kind[0].toUpperCase() + kind.slice(1) + '") "[^"]*" \\(at ([-\\d.]+) ([-\\d.]+)')), a = turned * Math.PI / 180; return y - lx * Math.sin(a) + ly * Math.cos(a); };
  assert.equal(turned, 180); assert.ok(place("reference") < y && place("value") > y, "reference at " + place("reference") + ", value at " + place("value") + " of " + y);
}

// ---- The saved mark of a footprint turned over left to right (format-2/turned-over-footprints) --------
// A1 lies as its library draws it, F1 was flipped here, E1 came with an EAGLE board and I1 with a KiCad one: all at angle 30.
{
  const fs = require("node:fs"), dir = require("node:path").join(__dirname, "../fixtures/format-2/turned-over-footprints"), M = WaffleFormat2Model;
  const saved = p => new Uint8Array(fs.readFileSync(dir + "/" + p));
  const rotations = read => {
    const {project, members} = M.manifest(M.parse(read("Turned Over Footprints.waffle")));
    for (const m of members) { const file = M.parse(read(m.path)); if (m.path.startsWith("libraries/")) project.library.push(M.library(file)); else project.documents.push(M.document(file, {name: m.name})); }
    const doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d]));
    return {project, turns: Object.fromEntries(doc.items.map(i => [i.ref, A.pcbMirror.rotation(i, defs)]))};
  };
  const first = rotations(saved); assert.deepEqual(first.turns, {A1: 330, F1: 150, E1: 150, I1: 330});
  const again = new Map(M.fromEditor(first.project).files.map(f => [f.path, WaffleFormat2.serialize(f.file)]));
  assert.deepEqual(rotations(p => again.get(p)).turns, first.turns, "saved and opened again");
}

// ---- IDX and IDF: asymmetric bottom-side (mirrorOf and mirror) outlines match board placement ---
{
  const p = A.project("AsymBottom", []), doc = p.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  p.library.push({id: "asym", name: "Asym", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "ASYM", pads: [
    {number: "1", x: 1, y: 1, w: 1, h: 1, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", style: "package", closed: true, points: [[1, 2], [5, 2], [5, 4], [1, 4]], width: .1}]}});
  doc.items.push({id: "u1", kind: "part", def: "asym", ref: "U1", value: "", x: 20, y: 15, angle: 30, layer: "Top", pinNets: {}});
  WaffleBoardEdit.flip(doc, p, ["u1"]);
  doc.items.push({id: "u2", kind: "part", def: doc.items[0].def, ref: "U2", value: "", x: 35, y: 25, angle: 30, layer: "Bottom", mirror: true, pinNets: {}});
  const defs = new Map(p.library.map(d => [d.id, d]));
  const idx = WaffleIDX.baseline(p, doc, {date: "2026-11-19T12:00:00"}).text;
  const x = WaffleXML, tree = x.parse(idx), body = x.child(tree, "Body");
  const byId = new Map();
  for (const ch of body.children) if (ch.attrs.id) byId.set(ch.attrs.id, ch);
  const items = x.children(body, "Item");
  for (const part of doc.items) {
    const fp = defs.get(part.def).footprint;
    const expected = A.bounds(fp.shapes[0].points.map(q => A.world(q, part)));
    const asm = items.find(it => x.text(x.child(x.child(x.child(it, "ItemInstance"), "InstanceName"), "ObjectName")) === part.ref);
    assert.ok(asm, part.ref + " in IDX");
    const inst = x.child(asm, "ItemInstance"), xf = x.child(inst, "Transformation");
    const single = byId.get(x.text(x.child(inst, "Item")).replace(/^#/, ""));
    const se = byId.get(x.text(x.child(single, "Shape")).replace(/^#/, ""));
    const cs = byId.get(x.text(x.child(se, "DefiningShape")).replace(/^#/, ""));
    const poly = byId.get(x.text(x.child(cs, "DetailedGeometricModelElement")).replace(/^#/, ""));
    const pts = x.children(poly, "Point").map(pt => {
      const cp = byId.get(x.text(pt).replace(/^#/, ""));
      return [+x.text(x.child(x.child(cp, "X"), "Value")), +x.text(x.child(x.child(cp, "Y"), "Value"))];
    });
    const n = k => +x.text(x.child(xf, k));
    const [xx, xy, yx, yy, tx, ty] = [n("xx"), n("xy"), n("yx"), n("yy"), +x.text(x.child(x.child(xf, "tx"), "Value")), +x.text(x.child(x.child(xf, "ty"), "Value"))];
    const placedIdx = pts.map(([px, py]) => [xx * px + xy * py + tx, -(yx * px + yy * py + ty)]);
    A.bounds(placedIdx).forEach((v, k) => near(v, expected[k], 1e-3, part.ref + " IDX outline bound " + k));
  }
  const idf = WaffleIDF.write(p, doc, {date: "2026-11-19T12:00:00Z"});
  for (const part of doc.items) {
    const fp = defs.get(part.def).footprint;
    const expected = A.bounds(fp.shapes[0].points.map(q => A.world(q, part)));
    const place = new RegExp('"ASYM" "([^"]+)" "' + part.ref + '"\\n([-\\d.]+) ([-\\d.]+) 0 ([-\\d.]+) BOTTOM').exec(idf.emn.text);
    assert.ok(place, part.ref + " in IDF");
    const body = new RegExp('\\.ELECTRICAL\\n"ASYM" "' + place[1] + '" MM [\\d.]+\\n([\\s\\S]*?)\\.END_ELECTRICAL').exec(idf.emp.text)[1];
    // IDF turns a BOTTOM component counter-clockwise in its own view, then turns it over about Y.
    const corners = body.trim().split("\n").map(l => l.trim().split(/\s+/).map(Number))
      .map(r => A.rotate([r[1], -r[2]], -place[4])).map(q => [place[2] - q[0], q[1] - place[3]]);
    A.bounds(corners).forEach((v, k) => near(v, expected[k], 1e-3, part.ref + " IDF outline bound " + k));
  }
}

// ---- Bodies: extruded outlines with arcs, and STEP bodies drawn as envelopes ---------------------
{
  const body = {type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top", minZ: 0, maxZ: 1, at: [2, 1], angle: 25, rotation: [0, 0, 0], dz: 0,
    contour, rings: [regionPoints], modelId: "m1"};
  for (const angle of [0, 30, 90]) {
    const {project, doc, item, fp} = design(true, 30, angle), outline = S.placeContour(contour, p => A.world(p, item), angle, true);
    fp.bodies3d = [body];
    const out = WaffleAltiumExport.exportBoard(project, doc), MIL = .0254, val = s => parseFloat(s);
    const xy = (x, y) => [val(x) * MIL - out.offset[0], -(val(y) * MIL + out.offset[1])];
    const rec = records(out.content, "ComponentBody")[0], k = outline.findIndex(g => g.kind === "arc"), g = outline[k];
    nearPoint(xy(rec["MODEL.2D.X"], rec["MODEL.2D.Y"]), A.world(body.at, item), 2e-4);
    sameAngle(val(rec["MODEL.2D.ROTATION"]) + val(rec["MODEL.3D.ROTZ"]), 0);
    const c = xy(rec["CX" + k], rec["CY" + k]), sa = val(rec["SA" + k]), ea = val(rec["EA" + k]), r = val(rec["R" + k]) * MIL;
    nearPoint(c, g.c, 2e-4);
    const middle = sa + turn(ea - sa) / 2, sweep = g.ccw ? turn(g.end - g.start) : -turn(g.start - g.end);
    nearPoint(A.arcPoint({c, r}, middle), A.arcPoint(g, g.start + sweep / 2), 2e-4);
    // A STEP body keeps its turn un-negated on mirrored parts (matching step-export.js).
    fp.bodies3d = [{...body, type: "step", contour: undefined}];
    fp.bodyModels = [{id: "m1", file: "m1.step"}];
    const stepOut = WaffleAltiumExport.exportBoard(project, doc), stepRec = records(stepOut.content, "ComponentBody")[0];
    sameAngle(val(stepRec["MODEL.2D.ROTATION"]) + val(stepRec["MODEL.3D.ROTZ"]), body.angle - angle);
    // A STEP body drawn as its envelope (3D collision checks) is the reflected outline.
    const part = WaffleSTEP.model(project, doc.id, {bodyEnvelopes: true, models: false}).parts.find(p => p.id === "p1" && p.source === "envelope"), m = part.matrix;
    const corners = part.body.loops[0].flatMap(e => [e.a, e.b]).map(([x, y]) => [m[0] * x + m[4] * y + m[12], -(m[1] * x + m[5] * y + m[13])]);
    A.bounds(corners).forEach((v, n) => near(v, A.bounds(regionPoints.map(p => A.world(p, item)))[n], 1e-3));
  }
}
// ---- A part flipped to the other side: its body stays over its copper in 3D, STEP and Altium, whoever owns the body -----
for (const mirror of [false, true]) for (const angle of [0, 30]) for (const own of [false, true]) {
  const {project, doc, item, fp} = design(mirror, 30, angle), what = JSON.stringify({mirror, angle, own});
  const body = {type: "extruded", layer: "Mechanical 13", side: "Top", ownerSide: "Top", minZ: .2, maxZ: 1, at: [2, 3], angle: 25, rotation: [0, 0, 0], dz: 0, contour, rings: [regionPoints], modelId: "m1"};
  (own ? item : fp).bodies3d = [body];
  WaffleBoardEdit.transform(doc, project, ["p1"], {mirror: true});
  // The copper region was drawn with the body's outline, so wherever the board puts it the body belongs. Places are from the part.
  const part = doc.items[0], region = project.library.find(d => d.id === part.def).footprint.shapes[1].points;
  const here = (p, i) => [p[0] - i.x, p[1] - i.y], onRegion = region.map(p => here(A.world(p, part), part)).map((p, k, all) => [p, all[(k + 1) % all.length]]);
  const follows = (points, where) => { for (const p of points) assert.ok(onRegion.some(([a, b]) => WaffleGeometry.pointSegmentDistanceSquared(...p, ...a, ...b) < 4e-4), what + " " + where + ": " + p + " is off the copper"); };
  const solid = WaffleSTEP.model(project, doc.id, {models: false}).parts.find(p => p.id === "p1"), m = solid.matrix;
  follows(solid.body.loops[0].map(({a: [x, y]}) => here([m[0] * x + m[4] * y + m[12], -(m[1] * x + m[5] * y + m[13])], part)), "STEP");
  assert.deepEqual([solid.side, solid.body.z0, solid.body.z1], ["Bottom", -1, -.2]);
  const back = WafflePCB.read("flipped.pcbdoc", null, WaffleAltiumExport.exportBoard(project, doc).content).documents[0].items.find(i => i.kind === "part" && i.bodies3d), [b] = back.bodies3d;
  follows(b.rings[0].map(p => here(A.world(p, back), back)), "Altium"); assert.deepEqual([b.side, back.layer], ["Bottom", "Bottom"]);
}
// ---- A part with one attached model (model3d): it stays over the same pads on either side, after any number of flips -----
{
  // The model covers pad 1 alone, and is longer on one side, so half a turn or a reflection shows.
  const box = [3, -1, 6, .8], corners = [[3, -1], [6, -1], [6, .8], [3, .8]], offset = [.5, .25, 0];
  const stepText = (() => {
    const doc = {id: "s", kind: "pcb", name: "m", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}, m = WaffleSTEP.model({name: "m", documents: [doc], library: []}, "s", {components: false});
    m.board.bodies = [{name: "S", prism: {loops: [corners.map((a, k) => ({a, b: corners[(k + 1) % 4]}))], z0: 0, z1: 1}}]; m.parts = []; m.layers = [];
    return WaffleSTEP.step(m, {deterministic: true});
  })();
  const want = [box[0] + offset[0], -box[3] - offset[1], box[2] + offset[0], -box[1] - offset[1]];
  // How the library draws a bottom part: reflected in Y with a model that turns over about X (KiCad), or in X and about Y.
  const DRAWN = {Top: p => p, "Bottom, about X": p => [p[0], -p[1]], "Bottom, about Y": p => [-p[0], p[1]]};
  for (const [drawn, map] of Object.entries(DRAWN)) for (const angle of [0, 90, 33]) for (const own of [false, true]) {
    const side = drawn.slice(0, 6).replace(/[^a-z]/gi, ""), project = A.project("Model", []), doc = project.documents.find(d => d.kind === "pcb");
    doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40], [0, 0]];
    const model3d = {file: "m.step", stepText, offset, rotation: [0, 0, 0], ...(drawn.endsWith("Y") && {flip: "y"})};
    const pads = [[4, 0], [-4, 0], [0, 3]].map(map).map(([x, y], k) => ({number: String(k + 1), x, y, w: 1, h: 1, shape: "rect", layer: side}));
    project.library.push({id: "d1", name: "D1", prefix: "U", symbol: {pins: [], shapes: []}, ...(!own && {model3d}), footprint: {name: "FP", pads, shapes: []}});
    doc.items.push({id: "p1", kind: "part", def: "d1", ref: "U1", value: "", x: 20, y: 15, angle, layer: side, pinNets: {}, ...(own && {model3d})});
    // A board point in the frame the library footprint was made in, from where its three pads now are.
    const frame = (part, library) => {
      const fp = library.find(d => d.id === part.def).footprint, [a, b, c] = ["1", "2", "3"].map(n => L.place(fp.pads.find(p => p.number === n), part).at);
      const o = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], u = [(a[0] - b[0]) / 8, (a[1] - b[1]) / 8], v = [(c[0] - o[0]) / 3, (c[1] - o[1]) / 3];
      return q => [(q[0] - o[0]) * u[0] + (q[1] - o[1]) * u[1], (q[0] - o[0]) * v[0] + (q[1] - o[1]) * v[1]];
    };
    const follows = when => {
      const what = JSON.stringify({drawn, angle, own, when}), local = frame(doc.items[0], project.library);
      const m = WaffleSTEP.model(project, doc.id, {}).parts.find(p => p.id === "p1"), at = (M, [x, y, z]) => [0, 1, 2].map(k => M[k] * x + M[k + 4] * y + M[k + 8] * z + M[k + 12]);
      assert.equal(m.source, "model", what);
      A.bounds(corners.map(p => at(m.matrix, at(m.model.placement.matrix, [...p, 0]))).map(p => local([p[0], -p[1]]))).forEach((v, k) => near(v, want[k], 1e-3));
      const read = WafflePCB.read("model.pcbdoc", null, WaffleAltiumExport.exportBoard(project, doc).content), back = read.documents[0].items.find(i => i.kind === "part"), [b] = back.bodies3d, there = frame(back, read.library);
      const origin = A.world(b.at, back), turn = (b.angle + (b.side === "Bottom" ? -1 : 1) * b.rotation[2] - (back.angle || 0)) * Math.PI / 180, o = there(origin), x = there([origin[0] + Math.cos(turn), origin[1] - Math.sin(turn)]);
      nearPoint(o, [offset[0], -offset[1]], 1e-3); nearPoint([x[0] - o[0], x[1] - o[1]], [1, 0], 1e-3);
      assert.equal(b.side, doc.items[0].layer || "Top", what);
    };
    const flip = () => WaffleBoardEdit.transform(doc, project, ["p1"], {mirror: true});
    follows("as drawn"); flip(); assert.notEqual(doc.items[0].layer || "Top", side); follows("flipped");
    WaffleBoardEdit.transform(doc, project, ["p1"], {turn: 90}); follows("flipped and turned");
    flip(); assert.equal(doc.items[0].def, "d1"); follows("flipped back");
  }
}
// ---- A board saved by 0.8.7, which left attached models of flipped parts half a turn off -----------------------------
// Its parts: top; flipped; twice (flipped twice); hand (flipped, its model turned back by hand); raised (flipped, a
// standoff); snapped (flipped, stood against wall by Snap face); wall (flipped); lib-top and lib-flipped (a footprint
// whose model has a pose of its own). The model is over pad 1 at 1 mm from the part's origin.
{
  const fs = require("node:fs"), path = require("node:path"), M = WaffleFormat2Model, dir = path.join(__dirname, "../fixtures/format-2/flipped-models");
  const saved = p => new Uint8Array(fs.readFileSync(path.join(dir, p)));
  // The box 0.8.7 drew each model in, in the 3D view (Y up).
  const DREW = {top: [10.6, -8.5, 1.545, 11.4, -7.5, 2.545], flipped: [20.538, -9.133, -1.035, 21.73, -7.867, -.035], twice: [30.6, -8.5, 1.545, 31.4, -7.5, 2.545],
    hand: [42.6, -8.5, -1.035, 43.4, -7.5, -.035], raised: [50.6, -8.5, -2.035, 51.4, -7.5, -1.035], snapped: [38.4, -20.5, -1.435, 39.4, -19.5, -.635],
    wall: [38.6, -28.5, -1.035, 39.4, -27.5, -.035], "lib-top": [12.6, -34.5, 1.545, 13.4, -33.5, 2.545], "lib-flipped": [22.6, -34.5, -1.035, 23.4, -33.5, -.035]};
  const open = read => {
    const {project, members} = M.manifest(M.parse(read("Flipped Models.waffle")));
    const hydrate = m => { if (m?.model && !m.stepText) m.stepText = new TextDecoder().decode(WaffleFormat2Models.decode(read("models/" + m.model.sha256 + ".step.gz"), m.model)); };
    const libraries = p => p.startsWith("libraries/");
    for (const m of members.filter(m => !libraries(m.path))) { const d = M.document(M.parse(read(m.path)), {name: m.name}); for (const i of d.items || []) hydrate(i.model3d); project.documents.push(d); }
    for (const l of members.filter(m => libraries(m.path))) { const d = M.library(M.parse(read(l.path))); hydrate(d.footprint.model3d); project.library.push(d); }
    return {project, doc: project.documents.find(d => d.kind === "pcb")};
  };
  const save = project => { const files = new Map(M.fromEditor(project, {encodeModel: raw => raw}).files.map(f => [f.path, WaffleFormat2.serialize(f.file)])); return p => files.get(p) ?? (p.startsWith("models/") ? saved(p) : undefined); };
  const by = (doc, ref) => doc.items.find(i => i.ref === ref), corners = [-1.4, -.6].flatMap(x => [-.5, .5].flatMap(y => [0, 1].map(z => [x, y, z])));
  const at = (M, [x, y, z]) => [0, 1, 2].map(k => M[k] * x + M[k + 4] * y + M[k + 8] * z + M[k + 12]);
  const drawn = ({project, doc}) => Object.fromEntries(WaffleSTEP.model(project, doc.id, {}).parts.map(p => { const c = corners.map(q => at(p.matrix, at(p.model.placement.matrix, q))); return [p.ref, [0, 1, 2].map(k => Math.min(...c.map(q => q[k]))).concat([0, 1, 2].map(k => Math.max(...c.map(q => q[k]))))]; }));
  const same = (got, want, what, refs = Object.keys(DREW)) => { for (const r of refs) got[r].forEach((v, k) => assert.ok(Math.abs(v - want[r][k]) < 2e-3, what + ": " + r + " " + got[r].map(v => v.toFixed(3)) + " for " + want[r])); };
  // The part's model seen from its pads: [along them, across them, above the board].
  const seen = (b, ref) => {
    const part = by(b.doc, ref), fp = b.project.library.find(d => d.id === part.def).footprint, [p, q] = ["1", "2"].map(n => L.place(fp.pads.find(p => p.number === n), part).at), x = drawn(b)[ref];
    const u = [(q[0] - p[0]) / 2.5, (q[1] - p[1]) / 2.5], d = [(x[0] + x[3]) / 2 - p[0], -(x[1] + x[4]) / 2 - p[1]];
    return [d[0] * u[0] + d[1] * u[1], Math.abs(d[0] * u[1] - d[1] * u[0]), part.layer === "Bottom" ? -x[5] : x[2] - 1.51];
  };
  const turned = ([x0, y0, z0, x1, y1, z1], [x, y]) => [2 * x - x1, -2 * y - y1, z0, 2 * x - x0, -2 * y - y0, z1];
  const b = open(saved), WANT = {...DREW, flipped: turned(DREW.flipped, [22, 8]), wall: turned(DREW.wall, [40, 28]), raised: turned(DREW.raised, [52, 8])};
  same(drawn(b), WANT, "opened: a model nobody placed is over its pad, raised or not, any other stays");
  assert.ok(["flipped", "wall", "raised", "hand", "top", "twice"].every(r => Math.hypot(...seen(b, r).slice(0, 2)) < 1e-3));
  const native = WafflePCB.read("old.pcbdoc", null, WaffleAltiumExport.exportBoard(b.project, b.doc).content).documents[0].items.filter(i => i.kind === "part");
  for (const i of native) { const {at: [x, y], angle = 0, rotation} = i.bodies3d[0], own = by(b.doc, i.ref).model3d, odd = ["flipped", "wall", "raised", "lib-top", "lib-flipped", "hand"].includes(i.ref); near(x, 0); near(y, 0); if (!own || i.ref !== "snapped") sameAngle(angle + (i.bodies3d[0].side === "Bottom" ? -1 : 1) * rotation[2] - i.angle, (odd ? 180 : 0) - by(b.doc, i.ref).angle); }

  // An edit of something else is that edit, and nothing is left to write.
  const before = JSON.parse(JSON.stringify(b.project)), track = b.doc.items.find(i => i.kind === "track"); track.width = .3;
  WaffleBoardEdit.settle(b.doc, b.project, new Map(b.project.library.map(d => [d.id, d])));
  before.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track").width = .3; assert.deepEqual(JSON.parse(JSON.stringify(b.project)), before);
  const written = save(b.project); same(drawn(open(written)), WANT, "saved and opened again");
  const rows = bytes => Buffer.from(bytes).toString().replace(/^({"kind":"\w+","id":)"[^"]+"/gm, "$1");   // a full rewrite numbers the rows anew
  for (const p of ["R", "R (2)", "R turned", "R turned (2)"].map(n => "libraries/" + n + ".wlib")) assert.equal(rows(written(p)), rows(saved(p)), p);

  // A flip carries the model along with the pads, there and back, saved in between.
  const flip = (b, ref) => WaffleBoardEdit.transform(b.doc, b.project, [by(b.doc, ref).id], {mirror: true});
  for (const ref of Object.keys(DREW)) {
    let c = open(saved); const was = ref === "lib-flipped" ? seen(c, "lib-top") : seen(c, ref), others = Object.keys(DREW).filter(r => r !== ref);
    for (const side of [1, 2]) {
      flip(c, ref); seen(c, ref).forEach((v, k) => assert.ok(Math.abs(v - was[k]) < 2e-3, ref + " flipped " + side + ": " + seen(c, ref) + " for " + was)); same(drawn(c), WANT, ref + " flipped", others);
      c = open(save(c.project)); seen(c, ref).forEach((v, k) => near(v, was[k], 2e-3));
    }
  }
  // A standoff places nothing: the model stays over its pads at its height, on either side, set in 0.8.7 or here, also at 0,
  // and where the library's model has a pose of its own.
  const raise = (b, ref, z, absolute = false) => assert.ok(WaffleView3DEdit.setPartStandoff({doc: b.doc, defs: new Map(b.project.library.map(d => [d.id, d])), edit: f => { f(); return true; }, info() {}}, [by(b.doc, ref).id], z, {absolute}).ok);
  const follows = (b, ref, was, what) => seen(b, ref).forEach((v, k) => assert.ok(Math.abs(v - was[k]) < 2e-3, ref + " " + what + ": " + seen(b, ref) + " for " + was));
  for (const [ref, how] of [["raised", "in 0.8.7"], ["raised", "and lowered to 0"], ["flipped", "raised"], ["top", "raised"], ["top", "raised and lowered"], ["flipped", "raised and lowered"], ["lib-top", "raised"], ["hand", "raised"]]) {
    let c = open(saved); const was = seen(c, ref), z = was[2];
    if (how.startsWith("raised")) { raise(c, ref, by(c.doc, ref).layer === "Bottom" ? -.5 : .5); was[2] = z + .5; follows(c, ref, was, how); }
    if (how.endsWith("lowered") || how.endsWith("to 0")) { raise(c, ref, 0, true); was[2] = how.endsWith("to 0") ? z - 1 : z; follows(c, ref, was, how); }
    for (let k = 1; k < 5; k++) { flip(c, ref); follows(c, ref, was, how + ", flipped " + k); c = open(save(c.project)); follows(c, ref, was, how + ", flipped " + k + " and opened"); }
  }
  // lib-flipped keeps its old picture, raised or not, and is right from the first flip.
  { const c = open(saved), was = seen(c, "lib-flipped"), right = seen(c, "lib-top"); raise(c, "lib-flipped", -.5); was[2] += .5; right[2] += .5; follows(c, "lib-flipped", was, "raised");
    for (let k = 1; k < 4; k++) { flip(c, "lib-flipped"); follows(c, "lib-flipped", right, "raised, flipped " + k); } }
  // A model turned by hand so that a flip brings it to the library's pose is still placed.
  { let c = open(saved); by(c.doc, "top").model3d = {offset: [0, 0, 0], rotation: [0, 0, 180]}; const was = seen(c, "top");
    for (let k = 1; k < 4; k++) { flip(c, "top"); c = open(save(c.project)); follows(c, "top", was, "turned by hand, flipped " + k); } }
  // IDF and IDX name the model and take its height from the footprint when the part has only a pose.
  { const c = open(saved), mcad = ref => { const {height, model} = WaffleMCAD.snapshot(c.project, c.doc).parts.find(p => p.ref === ref); return [height, model]; };
    assert.deepEqual(["top", "raised", "hand"].map(mcad), [[1, "pin1.step"], [2, "pin1.step"], [1, "pin1.step"]]);
    flip(c, "lib-top"); assert.ok(by(c.doc, "lib-top").model3d); assert.deepEqual(mcad("lib-top"), [1, "pin1.step"]);
    for (const d of c.project.library) d.footprint.model3d.rotation = [90, 0, 0]; const lying = c.doc.items.find(i => i.ref === "twice"); lying.model3d = {offset: [0, 0, 1.25]}; assert.equal(mcad("twice")[0], 1.75); }
  // 0.8.7 copied the model's text onto a raised part; an opened footprint has a reference until the text is needed.
  { const {project, doc} = open(saved), part = by(doc, "raised"), {stepText, ...base} = project.library.find(d => d.id === part.def).footprint.model3d;
    assert.ok(stepText && part.model3d.stepText && base.model); assert.equal(A.pcbMirror.modelPlaced(part, base), false);
    assert.equal(A.pcbMirror.modelPlaced({model3d: {...part.model3d, file: "other.step"}}, base), true); }
  // A layout block has the definition cut loose, and its raised part as it stood.
  { const c = open(saved), raised = by(c.doc, "raised"), was = seen(c, "raised"), block = WaffleLayoutTransplant.extract(c.project, {document_id: c.doc.id, region: [raised.x - 4, raised.y - 4, raised.x + 4, raised.y + 4], include_rules: false});
    const part = block.items.find(i => i.ref === "raised"); c.project.library.push(block.library.find(d => d.id === part.def)); c.doc.items = [{...part, x: 20, y: 20}]; follows(c, "raised", was, "in a layout block"); }
  // One branch flips a part, the other raises it: merged by the Git driver, and object by object, the model is over its pads at its height.
  for (const ref of ["flipped", "top", "wall"]) {
    const base = open(saved), flips = open(saved), raises = open(saved), was = seen(base, ref), down = by(base.doc, ref).layer === "Bottom";
    flip(flips, ref); raise(raises, ref, down ? -.5 : .5); was[2] += .5;
    const board = M.manifest(M.parse(saved("Flipped Models.waffle"))).members.find(m => m.path.endsWith(".wpcb")).path, file = M.parse(saved(board)), member = {path: board, name: base.doc.name};
    const text = ({doc}) => WaffleFormat2.serialize(WaffleFormat2.applyDelta(file, M.documentEdits(file, doc, {put: [by(doc, ref)]})).file);
    for (const [ours, theirs] of [[flips, raises], [raises, flips]]) {
      const {text: native, conflicts} = WaffleFormat2Git.mergeRecords(saved(board), text(ours), text(theirs)), merged = WaffleMerge3.merge(base.project, ours.project, theirs.project);
      assert.deepEqual([conflicts, merged.conflicts], [[], []]);
      for (const [how, doc] of [["by Git", M.document(M.parse(native), member)], ["by object", merged.project.documents.find(d => d.kind === "pcb")]]) {
        assert.notEqual(by(doc, ref).layer === "Bottom", down); follows({project: {...flips.project, documents: [doc]}, doc}, ref, was, "flipped and raised in two branches, merged " + how);
      }
    }
  }
  // Pasted into another project, a bottom part comes without the definition it mirrors.
  for (const ref of ["flipped", "lib-flipped"]) {
    const c = open(saved), id = by(c.doc, ref).def, was = seen(c, ref); c.project.library = c.project.library.filter(d => d.id === id); c.doc.items = [by(c.doc, ref)];
    for (const how of ref === "flipped" ? ["pasted", "flipped", "flipped back"] : ["pasted"]) { if (how !== "pasted") flip(c, ref); seen(c, ref).forEach((v, k) => assert.ok(Math.abs(v - was[k]) < 2e-3, ref + " " + how + ": " + seen(c, ref))); }
  }
  // A new pad size in the library leaves the old pose as it looked; a new pose is the library's on both sides.
  const c = open(saved), lib = c.project.library.find(d => d.name === "R turned" && !d.mirrorOf), sync = () => WaffleBoardEdit.refreshMirrors(c.project);
  lib.footprint.pads[0].w = .9; assert.equal(sync().length, 1); same(drawn(c), WANT, "a pad edited in the library");
  lib.footprint.model3d.rotation = [0, 0, 90]; assert.equal(sync().length, 1); seen(c, "lib-flipped").forEach((v, k) => near(Math.abs(v), Math.abs(seen(c, "lib-top")[k]), 2e-3));
  // A copy that is cut loose keeps the picture.
  const one = open(saved), part = by(one.doc, "flipped"), loose = {...A.pcbMirror.standalone(one.project.library.find(d => d.id === part.def), new Map(one.project.library.map(d => [d.id, d]))), id: "loose"};
  assert.equal(loose.mirrorOf, undefined); one.project.library.push(loose); part.def = "loose"; same(drawn(one), WANT, "cut loose");
}
// The board writers and 3D: KiCad names each model where Waffle draws it (KiCad turns the models of a footprint on the
// bottom about X), and the report says what no file holds.
{
  const plate = {...A.sheet("pcb", "Plate"), outline: [[0, 0], [2, 0], [2, 1], [0, 1]]}, stepText = WaffleSTEP.export({name: "Plate", documents: [plate], library: []}, plate, {components: false});
  const pads = [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], doc = {...A.sheet("pcb", "Models"), outline: [[0, 0], [60, 0], [60, 60], [0, 60]]}, project = {...A.project("Models"), documents: [doc]};
  const body = {type: "step", side: "Top", ownerSide: "Top", sourceRecord: "s", modelId: "m", at: [1, -.5], angle: 25, dz: .4, minZ: 0, maxZ: 2, rotation: [10, 0, 15], rings: []};
  project.library = [{id: "named", name: "Named", prefix: "U", footprint: {name: "Named", pads, shapes: [], model3d: {file: "NAMED.step", stepText, offset: [.5, 1, .2], rotation: [0, 0, 30]}}},
    {id: "body", name: "Body", prefix: "U", footprint: {name: "Body", pads, shapes: [], bodyModels: [{id: "m", name: "m", file: "BODY.step", stepText}], bodies3d: [body]}},
    {id: "drawn", name: "Drawn", prefix: "U", footprint: {name: "Drawn", pads, shapes: [], bodies3d: [{...body, type: "extruded", rings: [[[-1, -1], [1, -1], [1, 1]]]}]}}];
  const put = (def, x, angle, more) => { const part = {id: "p" + doc.items.length, kind: "part", def, ref: "U" + doc.items.length, value: "", x, y: 20, angle, layer: "Top", pinNets: {}, ...more}; doc.items.push(part); return part.id; };
  for (const def of ["named", "body"]) for (const [k, how] of ["", "flip", "mirror", "flip mirror"].entries()) {
    const id = put(def, 6 + 12 * k, [0, 30, 75, 140][k], /mirror/.test(how) ? {mirror: true} : {});
    if (/flip/.test(how)) WaffleBoardEdit.flip(doc, project, [id]);
  }
  put("named", 50, 20, {layer: "Bottom", model3d: {offset: [1, 2, .3], rotation: [5, 0, 30], flip: "y", placed: true}});
  const kicad = WaffleTranslators.export("kicad", project, {scope: "document", documentId: doc.id}), tree = WaffleSexpr.parse(kicad.files[0].text), S3 = WaffleSTEP;
  const mul = (m, p) => [0, 1, 2].map(k => m[k] * p[0] + m[4 + k] * p[1] + m[8 + k] * p[2] + m[12 + k]), spots = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const shown = S3.model(project, doc, {}), X = WaffleSexpr, numbers = (node, key) => X.one(X.one(node, key), "xyz").slice(1).map(Number);
  const prints = X.all(tree, "footprint"); assert.equal(prints.length, doc.items.length);
  assert.equal(new TextDecoder().decode(kicad.files.find(f => f.name === "Models.3dshapes/NAMED.step").bytes), stepText);
  for (const [k, print] of prints.entries()) {
    const part = shown.parts.find(p => p.id === doc.items[k].id), bottom = X.val(print, "layer") === "B.Cu", [x, y, turned = 0] = X.one(print, "at").slice(1).map(Number), [m, more] = X.all(print, "model");
    assert.equal(more, undefined); assert.equal(m[1], "${KIPRJMOD}/Models.3dshapes/NAMED.step", "models with the same content are one file");
    const inner = S3.eulerPlacement(numbers(m, "offset"), numbers(m, "rotate").map(v => -v)).matrix, c = Math.cos(turned * Math.PI / 180), s = Math.sin(turned * Math.PI / 180);
    for (const spot of spots) {
      const [u, v, w] = mul(inner, spot), [a, b, z] = bottom ? [u, -v, -w] : [u, v, w], at = mul(part.matrix, mul(part.model.placement.matrix, spot));
      [x + c * a - s * b, -y + s * a + c * b, (bottom ? shown.board.z0 : shown.board.z1) + z].forEach((value, i) => near(at[i], value, .06));   // KiCad seats a part on the copper
    }
  }
  put("drawn", 6, 0); doc.bodies3d = [{...body, type: "extruded", rings: [[[-1, -1], [1, -1], [1, 1]]]}];
  const said = id => Object.fromEntries(WaffleTranslators.export(id, project, {scope: "document", documentId: doc.id}).report.kinds.filter(k => /^3D/.test(k.kind)).map(k => [k.kind, [k.kept, k.approximated, k.dropped]]));
  assert.deepEqual(said("kicad"), {"3D model": [9, 0, 0], "3D body": [0, 0, 2]});
  for (const id of ["eagle", "easyeda"]) { const {"3D model": models, "3D body": bodies} = said(id); assert.ok(models[2] > 0 && bodies[2] > 2, id); assert.equal(models[0] + bodies[0], 0); }
}
console.log("mirrored-part-exports: ok");
