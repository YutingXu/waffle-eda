"use strict";

// The production journal, staged live queue, native project storage and copper-film
// generator. The host deliberately has no canvas: exact completion must survive an absent frame.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup", "impedance",
  "pcb-pours", "pour-paint", "pcb-appearance", "zip", "vectorize", "pcb-text-rich", "pcb-text", "altium-rules", "pcb-draw", "component-classes",
  "query", "net-intent", "signals", "rules", "viastack", "polygon-pour", "import-link", "source-file", "sch-import", "pcb-import", "io",
  "save-cache", "bom", "altium-rule-conversion", "import-rules", "fab-outputs", "undo-store", "edit-pipeline"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const A = Waffle, P = WafflePolygonPour, F = WaffleFabOutputs, U = WaffleUndoStore, R = WafflePCBPours, D = WafflePourPaint;
const compare = require("../formats/gerber-compare.cjs");
const date = new Date(Date.UTC(2026, 10, 20, 12)), wait = ms => new Promise(r => setTimeout(r, ms));
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const via = (id, x, y, net) => ({kind: "via", id, x, y, net, diameter: .8, drill: .3, layer: "Multi"});
const zone = (id, points, net, layer = "Top", fields = {}) => P.make(points, {id, net, layer, ...fields});
const pcb = p => p.documents.find(d => d.kind === "pcb");
const defs = p => new Map(p.library.map(d => [d.id, d]));
const {nativeRoundTrip:reopen,nativeImported}=require("../support/native-cad.cjs");
function project(items) {
  const p = A.project("Review"), d = pcb(p);
  d.outline = rect(0, 0, 50, 40); d.items = items;
  return p;
}
function films(p,provenance) {
  const m = F.analyse(p, pcb(p),{provenance}), plan = F.plan(m, {date}), copper = {};
  for (const f of plan.files) if (f.kind === "gerber" && /\.(GTL|GBL|G\d+)$/.test(f.name)) {
    copper[f.name] = F.generate(m, plan, f).content;
  }
  assert.ok(Object.keys(copper).length >= 2);
  return copper;
}
function checkExact(p, label, compact = false) {
  const reference = A.clone(p), d = pcb(reference);
  P.apply(d, defs(reference), {project: reference, reuse: false});
  const regions = board => (board.pcbDrawing.pours || []).map(r => compact ? {
    ...r, bounds: r.bounds.map(A.projectNumber), ...(r.arcs ? {arcs: r.arcs.map(A.projectNumber)} : {})
  } : r);
  assert.deepEqual(regions(pcb(p)), regions(d), label + " exact islands, holes, arcs and connectivity");
  assert.deepEqual(films(p), films(reference), label + " fabrication films");
  assert.deepEqual(P.stale(pcb(p), defs(p), {project: p}), [], label + " settled signatures");
}
async function settle() {
  for (let i = 0; i < 3000 && P.live.busy; i++) await wait(2);
  assert.equal(P.live.busy, false, "staged exact work completed");
}
function editor(p) {
  P.live.reset(); P.tiles.enable(false); P.live.setMode("live"); U.reset();
  const history = [], future = [], listeners = [], library = defs(p);
  const idle = {afterFrame: fn => setTimeout(fn, 1), idle: fn => setTimeout(fn, 0), cancel: clearTimeout};
  const queue = WaffleEditPipeline.create(idle, () => true);
  let revision = 0;
  function changed(source) {
    revision++;
    if (source === "pours") queue.suspend(); else queue.supersede();
    if (source) U.touch(p); else U.record(p);
    queue.resume();
    for (const f of listeners) f({source});
  }
  const h = {
    project: () => p, doc: () => pcb(p), defs: () => library, revision: () => revision, stageEdit: queue.stage,
    on(t, fn) { if (t === "change") listeners.push(fn); }, onEdit(f, o) { return this.on("change", f, o); }, redraw() {}, invalidate() {},
    edit(fn) { U.checkpoint(history, future, U.mark(p, {current: pcb(p).id}), "Edit"); fn(pcb(p)); changed(); },
    derive(fn, detail) { fn(); changed(detail?.source); },
    jump(n) { U.jump(history, future, U.mark(p, {current: pcb(p).id}), n); p = U.root(); changed("undo"); }
  };
  P.live.attach(h);
  return h;
}

async function checkEdits() {
  const p = project([zone("plane", rect(1, 1, 19, 19), "GND"), via("anchor", 10, 10, "GND")]);
  P.apply(pcb(p), defs(p), {project: p}); let h = editor(p);
  h.edit(d => { d.items[1].x = 30; }); await settle();
  assert.equal(pcb(p).pcbDrawing.pours, undefined);
  assert.ok(pcb(p).pcbDrawing.pourSignatures.plane, "an evaluated empty pour survives without an island");
  checkExact(reopen(p), "reopen with zero islands");
  const saved = reopen(p); h = editor(saved);
  h.edit(d => { d.items[1].x = 10; });
  assert.equal(F.pourStatus(pcb(saved), defs(saved), saved), "stale", "an edited empty pour is flagged before export");
  await settle(); checkExact(saved, "anchor restored"); assert.equal(pcb(saved).pcbDrawing.pours.length, 1);
  h.jump(-1); await settle(); checkExact(h.project(), "empty after undo");
  h.jump(1); await settle(); checkExact(reopen(h.project()), "nonempty after redo and reopen");

  const layers = project([
    zone("earlier", rect(1, 1, 35, 35), "A", "Top", {pourIndex: 0, removeDeadCopper: false}),
    zone("later", rect(30, 5, 48, 30), "B", "Top", {pourIndex: 1, removeDeadCopper: false}),
    zone("other", rect(1, 1, 48, 39), "C", "Bottom", {removeDeadCopper: false})
  ]);
  P.apply(pcb(layers), defs(layers), {project: layers}); h = editor(layers);
  const bottom = pcb(layers).pcbDrawing.pours.find(r => r.layer === "Bottom");
  h.edit(d => { d.items[0].points = rect(1, 1, 40, 35); });
  assert.deepEqual(P.stale(pcb(layers), defs(layers), {project: layers}), ["earlier"], "later depends on the first job's new copper");
  await settle(); checkExact(layers, "overlap"); assert.ok(pcb(layers).pcbDrawing.pours.includes(bottom));
  h.jump(-1); await settle(); checkExact(h.project(), "overlap undo");
  h.jump(1); await settle(); checkExact(reopen(h.project()), "overlap redo and reopen");

  const inherited = project([zone("plane", rect(1, 1, 30, 30), "A", "Top", {removeDeadCopper: false}), via("via", 7, 7, "B")]);
  P.apply(pcb(inherited), defs(inherited), {project: inherited}); h = editor(inherited);
  const before = films(inherited);
  // The project rule book's board-wide clearance (project-rules.js).
  h.edit(() => { WaffleProjectRules.edit(inherited, b => { b.list.find(r => r.type === "clearance" && WaffleDesignQueryRecord.isAll(r.scope)).gap = 1.4; }); });
  assert.equal(F.pourStatus(pcb(inherited), defs(inherited), inherited), "stale");
  await settle(); checkExact(inherited, "project-level clearance"); assert.notDeepEqual(films(inherited), before);
  h.jump(-1); await settle(); checkExact(h.project(), "project rules undo"); assert.deepEqual(films(h.project()), before);
  h.jump(1); await settle(); checkExact(reopen(h.project()), "project rules redo and reopen");

  const smart = project([
    zone("plane", rect(1, 1, 20, 20), "SENSE", "Top", {connectStyle: "auto", removeDeadCopper: false}),
    {kind: "pad", id: "local-pad", number: "1", x: 8, y: 8, w: 1.5, h: 1.5, drill: 0, shape: "round", layer: "Top", net: "SENSE"},
    {kind: "part", id: "far", ref: "U1", value: "", def: "std-r", x: 38, y: 38, angle: 0, layer: "Top", pinNets: {"1": "SENSE"}}
  ]);
  smart.library = [A.clone(WaffleParts.catalogue.find(part => part.id === "std-r"))];
  const initial = P.apply(pcb(smart), defs(smart), {project: smart}), relief = pcb(smart).pcbDrawing.pours[0].data;
  assert.equal(initial.stats.polygons.plane.connections[0].style, "relief");
  const older = A.clone(smart), oldBoard = pcb(older);
  oldBoard.pcbDrawing.pourSignatureVersion = 2;
  oldBoard.pcbDrawing.pourSignatures = {plane: "2:4ae8e9d487e036ea"}; // The version 2 writer produced this for both U1 and Q1.
  oldBoard.items[2].ref = "Q1";
  assert.deepEqual(P.stale(oldBoard, defs(older)), ["plane"], "the version 2 stamp cannot certify the old thermal");
  const tiles = P.tiles.build(pcb(smart), defs(smart), {project: smart}); h = editor(smart);
  h.edit(d => { d.items[2].ref = "Q1"; });
  assert.equal(P.tiles.diff(pcb(smart), defs(smart), tiles, {project: smart}, ["far"]), null,
    "changed power classification invalidates tile sessions that contain other pads on the net");
  assert.deepEqual(P.stale(pcb(smart), defs(smart), {project: smart}), ["plane"]);
  assert.equal(F.pourStatus(pcb(smart), defs(smart), smart), "stale");
  await settle(); checkExact(smart, "distant component changes a local connection");
  assert.notEqual(pcb(smart).pcbDrawing.pours[0].data, relief, "the relief gap was replaced with solid copper");
  const classified = A.clone(smart);
  assert.equal(P.repourAll(pcb(classified), defs(classified), {reuse: false, project: classified}).stats.polygons.plane.connections[0].style, "direct");
  pcb(classified).items[2].ref = "Q2";
  assert.deepEqual(P.stale(pcb(classified), defs(classified), {project: classified}), [], "a renumbering with the same copper decision stays current");
  h.jump(-1); await settle(); checkExact(h.project(), "smart connection undo");
  assert.equal(pcb(h.project()).pcbDrawing.pours[0].data, relief);
  h.jump(1); await settle(); checkExact(reopen(h.project()), "smart connection redo and reopen");
  P.live.reset(); U.reset();
}

function importedFilms() {
  const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const originals=[];
  const p = A.project("PiDP-11"); p.documents = []; p.library = [];
  for (const name of ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]) {
    const bytes=new Uint8Array(fs.readFileSync(path.join(dir,name))); originals.push({name,bytes});
    const read = WaffleIO.read(name,bytes);
    p.documents.push(...(read.documents || [])); p.library.push(...(read.library || []));
    if (read.manifest?.parameters) p.parameters = read.manifest.parameters;
  }
  WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const d = pcb(p), regions = d.pcbDrawing.pours.map(r => r.data);
  const editedFirst = A.clone(p);
  pcb(editedFirst).items.find(i => i.kind === "via").x += 1;
  assert.equal(F.pourStatus(pcb(editedFirst), defs(editedFirst), editedFirst), "stale",
    "first inspection after an edit cannot adopt obsolete native copper");
  const changedSettings = A.clone(p);
  pcb(changedSettings).items.find(i => i.kind === "polygon").clearance = 1.1;
  assert.equal(F.pourStatus(pcb(changedSettings), defs(changedSettings), changedSettings), "stale",
    "source artwork cannot authenticate a changed zone clearance before first inspection");
  P.adopt(pcb(changedSettings), defs(changedSettings), {project: changedSettings});
  checkExact(changedSettings, "new zone clearance before first inspection");
  const applied = WaffleImportRules.apply(d, p, defs(p));
  assert.equal(applied.kept, 2); assert.equal(applied.repoured, 0);
  require("../../app/packages/translator-worker/translator-precision.js");
  const before=films(p), {project:saved,provenance}=nativeImported(p,originals);
  const groups=WaffleImportSidecars.manufacturingProvenance([provenance],pcb(saved).id);
  const after=films(saved,groups);
  assert.deepEqual(pcb(saved).pcbDrawing.pours.map(r => r.data), regions, "preserved all imported Altium fill payloads");
  assert.deepEqual(after, before, "both copper films identical across native save and reopen");
  for (const [name, content] of Object.entries(after)) {
    const ref = compare.parseGerber(fs.readFileSync(path.join(dir, "altium-outputs-reva", name), "utf8"));
    const out = compare.parseGerber(content);
    assert.equal(out.regionCount, ref.regionCount, name + " plotted islands and holes");
    const a = compare.regionSegments(ref), b = compare.regionSegments(out);
    for (const [from, to] of [[a, b], [b, a]]) {
      const deviation = compare.pathDeviation(from, to, {step: .05, cap: .004, cell: .08});
      assert.ok(deviation.max <= .000254, name + " stored copper within the reference's 0.254 µm resolution");
    }
  }
  pcb(saved).items.find(i => i.kind === "via").x += 1;
  assert.equal(F.pourStatus(pcb(saved), defs(saved), saved), "stale", "a genuine post-import geometry edit is detected");
}

function changedRegion() {
  const circle = x => Array.from({length: 1600}, (_, i) => {
    const a = 2 * Math.PI * i / 1600; return [x + 2 * Math.cos(a), 10 + 2 * Math.sin(a)];
  });
  const replacement = x => R.region([circle(x), rect(x - .4, 9.6, x + .4, 10.4)], "Top", "A");
  const region = replacement(5), p = project([]), d = pcb(p);
  d.pcbDrawing = {annotations: {}, pours: [region]}; d.sourcePourSignature = R.signature(d, defs(p));
  const firstFilm = films(p), originalPath = globalThis.Path2D, idle = globalThis.WaffleIdle, jobs = [];
  globalThis.WaffleIdle = {idle(fn) { jobs.push(fn); }};
  globalThis.Path2D = class { moveTo(x) { this.first ??= x; } lineTo() {} };
  let path;
  const ctx = {fill(value) { path = value; }};
  const flush = () => { while (jobs.length) jobs.shift()({timeRemaining: () => 6}); };
  try {
    const original = R.contours(region);
    D.paint(ctx, region); const firstPath = path;
    assert.equal(D.lodRingsAt(region, 1), null); flush();
    const firstLOD = D.lodRingsAt(region, 1); assert.ok(firstLOD?.rings.length === 2);
    region.links = [["anchor", 0]];
    assert.equal(R.contours(region), original, "connectivity alone leaves geometric contours valid");
    Object.assign(region, replacement(24));
    const moved = R.contours(region); assert.notEqual(moved, original); assert.equal(moved.length, 2);
    assert.ok(Math.abs(moved[0][0] - 26) < 1e-9);
    D.paint(ctx, region); assert.notEqual(path, firstPath); assert.ok(Math.abs(path.first - 26) < 1e-9);
    assert.equal(D.lodRingsAt(region, 1), null, "old simplified rings are not displayed");
    Object.assign(region, replacement(38)); flush(); // An idle job queued for x=24 is now obsolete.
    assert.equal(D.lodRingsAt(region, 1), null); flush();
    const latest = D.lodRingsAt(region, 1); assert.ok(Math.abs(latest.rings[0][0] - 40) < 1e-9);
    const revisedFilm = films(p); assert.notDeepEqual(revisedFilm, firstFilm);
    assert.deepEqual(revisedFilm, films(reopen(p)), "live and fresh decoders plot the moved outline and hole identically");
    region.count++;
    assert.throws(() => R.contours(region), /pour/i, "a changed contour count cannot reuse the old decoded rings");
  } finally {
    globalThis.Path2D = originalPath; globalThis.WaffleIdle = idle; R.release([region], []);
  }
}

function olderStamps() {
  const p = project([zone("plane", rect(1, 1, 30, 29), "A", "Top", {removeDeadCopper: false}), via("via", 8.765432123456789, 17, "B")]), d = pcb(p);
  P.apply(d, defs(p));
  assert.deepEqual(P.stale(d, defs(p)), [], "freshly poured");
  // Pre-release pour history is not kept: a stamp of another signature version is stale.
  d.pcbDrawing.pourSignatureVersion = 2;
  assert.deepEqual(P.stale(d, defs(p)), ["plane"], "a stamp of another version");
  d.sourcePourSignature = "65d5026e2711a370";
  assert.equal(R.matchesSignature(d, defs(p)), false, "a board stamp that no longer holds");
}

// Every point that some pour covers is copper on the film, whatever the order and reliefs of the pours.
function overlappingPours() {
  const pad = (id, x, y, fields) => ({id, kind: "pad", layer: "Top", net: "GND", x, y, w: 2, h: 2, shape: "rect", number: "1", drill: 0, angle: 0, ...fields});
  const film = (large, small, items) => {
    const p = project([...items, zone("large", rect(2, 2, 48, 38), "GND", "Top", {pourIndex: 0, ...large}), zone("small", rect(10, 10, 30, 30), "GND", "Top", {pourIndex: 1, ...small})]), d = pcb(p);
    P.apply(d, defs(p), {project: p});
    const pours = F.analyse(p, d, {}).layers.get("Top").filter(f => f.t === "pour"), gerber = Object.entries(films(p)).find(([name]) => name.endsWith(".GTL"))[1];
    // The film's origin is the lower left corner of the 50 x 40 board.
    const step = .1, w = 500, h = 400, dark = compare.rasterize(compare.parseGerber(gerber).shapes, {x0: 0, y0: 0, w, h, s: step});
    const name = f => Math.max(...f.rings[0]) > 40 ? "large" : "small";
    let covered = 0;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const x = (i + .5) * step, y = 40 - (j + .5) * step;
      const edge = pours.some(f => f.rings.some(r => r.some((v, k) => k % 2 === 0 && WaffleGeometry.pointSegmentDistanceSquared(x, y, v, r[k + 1], r[(k + 2) % r.length], r[(k + 3) % r.length]) < .0004)));
      if (edge) continue;
      const copper = pours.some(f => f.rings.reduce((odd, r) => odd !== WaffleGeometry.inFlatRing(x, y, r), false)) ||
        items.some(it => it.kind === "pad" ? Math.max(Math.abs(x - it.x), Math.abs(y - it.y)) < it.w / 2 : Math.hypot(x - it.x, y - it.y) < it.diameter / 2);
      if (!items.some(it => Math.abs(Math.hypot(x - it.x, y - it.y) - (it.diameter || 0) / 2) < .02)) assert.equal(!!dark[j * w + i], copper, "film copper at " + x + ", " + y);
      covered += copper;
    }
    assert.ok(covered > 1e4);
    return {gerber, order: pours.map(name), cut: pours.filter(f => f.cut).map(name), joined: pours.flatMap(f => f.cut ? [[f.cut.size, f.rings.length - 1]] : []), arcs: pours.some(f => f.arcs)};
  };
  const pads = [pad("p1", 20, 20), pad("p2", 42, 20)];
  const plain = film({}, {}, pads), relief = film({connectStyle: "direct"}, {}, pads);
  assert.deepEqual([plain.order, plain.cut], [["large", "small"], []], "holes over no copper leave the largest region first");
  assert.deepEqual([relief.order, relief.cut], [["small", "large"], []], "a relief of the small pour does not cut the pad off the large one");
  // The large pour's relief lies on the small pour, and the small pour's wider clearance on the large one.
  const both = film({clearance: .2}, {clearance: .6, connectStyle: "direct"}, [pad("p1", 14, 20), via("sig", 24, 20, "SIG")]);
  assert.deepEqual([both.cut.length, both.arcs], [1, true]);
  assert.match(both.gerber.slice(both.gerber.lastIndexOf("%LPD*%")), /G0[23]X/, "the uncleared region keeps its true arcs");
  // Both pours have a hole at the cutout, over no copper of the other: it is cleared, as in any pour.
  const apart = film({clearance: .2}, {clearance: .6, connectStyle: "direct"}, [pad("p1", 14, 20), via("sig", 24, 20, "SIG"),
    zone("cutout", rect(16, 14, 20, 17), "", "Top", {cutout: true})]);
  assert.deepEqual([apart.cut, apart.joined], [["small"], [[1, 2]]], "only the hole over the other pour's copper is left out of the outline");
  const hatched = film({clearance: .6, removeDeadCopper: false}, {fillMode: "hatched", hatchWidth: .6, hatchPitch: 2, clearance: .2, removeDeadCopper: false}, [via("sig", 20, 20, "SIG")]);
  assert.deepEqual(hatched.cut, ["large"], "the hatched pour's many openings are cleared, not cut in");
}

// A hole along another region's outline: the copper it covers counts by its width there, not by its length.
function edgeOverlaps() {
  const order = (overlap, tab) => {
    const long = [[0, 1], [190, 1], [190, 30], ...(tab ? [[50.2, 30], [50.2, 30.2], [50, 30.2], [50, 30]] : []), [0, 30]];
    const p = project([]), d = pcb(p);
    d.pcbDrawing = {annotations: {}, pours: [R.region([long], "Top", "GND"), R.region([rect(1, 29, 159, 45), rect(2, 30 - overlap, 158, 40).reverse()], "Top", "GND")]};
    return F.analyse(p, d, {}).layers.get("Top").filter(f => f.t === "pour").map(f => f.cut ? "cut" : f.rings.length);
  };
  assert.deepEqual([order(.0004, false), order(.0004, true), order(.01, false)], [[1, 2], [2, 1], [2, 1]]);
}

// A plane's rings are indexed once, not once for each region in its openings.
function manyRegions() {
  const p = project([]), openings = [], islands = [], {create} = WaffleSpatial;
  for (let i = 0; i < 100; i++) {
    const x = 3 + i % 10 * 4, y = 3 + Math.floor(i / 10) * 3;
    openings.push(rect(x - 1, y - 1, x + 1, y + 1).reverse());
    islands.push(R.region([rect(x - .8, y - .8, x + .8, y + .8), rect(x - .2, y - .2, x + .2, y + .2).reverse()], "Top", "N" + i));
  }
  pcb(p).pcbDrawing = {annotations: {}, pours: [...islands, R.region([rect(0, 0, 50, 40), ...openings], "Top", "GND")]};
  let indexed = 0;
  WaffleSpatial.create = (items, ...rest) => { indexed += items.length; return create(items, ...rest); };
  try { assert.equal(F.analyse(p, pcb(p), {}).layers.get("Top").filter(f => f.t === "pour").length, 101); }
  finally { WaffleSpatial.create = create; }
  assert.ok(indexed < 1000, indexed + " boxes indexed for 301 rings");
}

// Joining many holes to an outline, and finding the holes over other copper, read each edge a few times and not once a hole.
function manyHoles() {
  let reads = 0;
  const counted = list => new Proxy(list, {get: (target, key) => { if (typeof key === "string" && key >= "0" && key < ":") reads++; return Reflect.get(target, key); }});
  const N = 30, holes = Array.from({length: N * N}, (_, i) => { const x = 1 + i % N, y = 1 + Math.floor(i / N); return rect(x - .3, y - .2, x + .3, y + .2).reverse(); });
  const outline = rect(0, 0, N + 1, N + 1), edges = ring => ring.map((a, i) => ({kind: "line", a: counted(a), b: counted(ring[(i + 1) % ring.length])}));
  const count = run => { reads = 0; const result = run(); return [result, reads]; };
  const [path, exact] = count(() => WaffleBoardShapeSources.cutInContours(edges(outline), holes.map(edges)));
  assert.equal(path.length, 4 + 6 * N * N + N, "each hole adds its edges and two cut-in lines, and the last of a row splits the outline");
  const grid = ring => ring.map(p => counted(p.map(v => v * 1e4)));
  const [joined, whole] = count(() => F.cutIns(grid(outline), holes.map(grid)));
  assert.equal(joined.contained.length, N * N);
  // Regions side by side along a slanted edge: no hole is over other copper, and no overlay is needed to see that.
  const p = project([]), slant = [[0, 0], ...Array.from({length: 2001}, (_, i) => [40 + i * .01, 40 + i * .01])];
  pcb(p).pcbDrawing = {annotations: {}, pours: [R.region([[...slant, [0, 60]]], "Top", "GND"),
    R.region([[[2, 0], [60, 0], [60, 58]], ...Array.from({length: 400}, (_, i) => { const x = 28 + i % 20, y = 2 + Math.floor(i / 20); return rect(x - .2, y - .2, x + .2, y + .2).reverse(); })], "Top", "VCC")]};
  let overlays = 0;
  globalThis.WafflePCBPours = {...R, contours: r => R.contours(r).map(ring => counted(Array.from(ring)))};
  globalThis.WafflePolygonPour = {...P, boolean: (...args) => { overlays++; return P.boolean(...args); }};
  let order;
  try { [, order] = count(() => F.analyse(p, pcb(p), {})); }
  finally { globalThis.WafflePCBPours = R; globalThis.WafflePolygonPour = P; }
  assert.equal(overlays, 0);
  for (const [name, reads, limit] of [["cutInContours", exact, 1e6], ["cutIns", whole, 1.5e6], ["the pour order", order, 1e5]]) assert.ok(reads < limit, name + " read " + reads + " coordinates");
}

function shelvedPlane() {
  const track = {id: "t", kind: "track", layer: "Inner 1", net: "SIG", width: .2, points: [[10, 10], [20, 10]]};
  const lands = fields => {
    const p = project([via("v", 10, 10, "SIG"), track, zone("plane", rect(0, 0, 30, 20), "GND", "Inner 1", {powerPlane: {}, ...fields})]);
    return F.analyse(p, pcb(p), {}).layers.get("Inner 1").filter(f => f.t === "flash").length;
  };
  assert.deepEqual([lands({}), lands({shelved: true}), lands({cutout: true})], [0, 1, 1], "only a plane that is poured replaces the lands of its layer");
}

require("../support/async-suite.cjs")(async () => {
  overlappingPours(); edgeOverlaps(); manyRegions(); manyHoles(); shelvedPlane();
  await checkEdits(); importedFilms(); olderStamps(); changedRegion();
  console.log("pour-fabrication: staged edits, smart thermals, undo/redo, save/reopen, older stamps, mutable rings, overlapping pours, shelved planes and PiDP-11 reference copper passed");
});
