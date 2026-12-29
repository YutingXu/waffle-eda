"use strict";
// The kernel's packed store (app/kernel/model/packed-store.js) on the demo board and, when they are in
// ~/.cache/waffle, three real Altium boards. A scripted series of edits runs through the real undo
// journal; after each one every row equals what the owners compute from the items afresh, the rows the
// store derived and its rebuilds are counted against the edit, and a mirror fed only snapshot() and
// delta() equals a fresh snapshot. Then the bytes per item of the store and of the copies it is meant
// to replace, and that the store of a closed project is collected.
// Run: node tests/core/packed-store.cjs [--quick]   (--quick: no real boards)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
const oracle = require("../support/pour-oracle.cjs");
for (const name of ["undo-store", "edit-summary", "connectivity-live"]) require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");
require(appFile("packed-store.js"));
require("../pcb/dense-board.js");
const U = WaffleUndoStore, J = WaffleJournal, S = WafflePackedStore, PCB = WafflePCBAppearance, quick = process.argv.includes("--quick");
require("v8").setFlagsFromString("--expose-gc");
const gc = require("vm").runInNewContext("gc");
const corpus = path.join(os.homedir(), ".cache/waffle/permissive-corpus/altium");
const BOARDS = ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"];

function demo() {
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb");
  return {project, board, defs: new Map(project.library.map(d => [d.id, d]))};
}
const load = file => oracle.load([{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(file))}]);
// The kernel audit's dense board (14,400 objects), with nets, for the memory figures on any machine.
function dense() {
  const {d: board, defs: catalogue} = makeWaffleBenchmarkBoard(120), net = y => "N" + Math.floor(y / 3.44) % 9;
  for (const i of board.items) { if (i.kind === "part") i.pinNets = {"1": net(i.y), "2": net(i.y)}; else i.net = net(i.y ?? i.points[0][1]); }
  const library = [...new Set(board.items.filter(i => i.kind === "part").map(i => i.def))].map(id => Waffle.clone(catalogue.get(id)));
  return {project: {format: "atrium", version: 1, name: "Dense", id: "dense", library, documents: [board]}, board, defs: new Map(library.map(d => [d.id, d]))};
}

// Each item's row as the owners give it now: one fresh resolver for the board, as online DRC builds it.
// Lengths in nanometres; a box clamped outwards to the Int32 range, and a row whose points, width or
// drill do not fit marked beyond, without them.
const LIMIT = 2 ** 31 - 1, nm = (mm, round = Math.round) => round(mm * 1e6) + 0;
const clamp = n => Math.min(LIMIT, Math.max(-LIMIT, n)), fits = n => Math.abs(n) <= LIMIT;
const outward = b => [nm(b[0], Math.floor), nm(b[1], Math.floor), nm(b[2], Math.ceil), nm(b[3], Math.ceil)].map(clamp);
// Resolved ink as the store decodes it: an arc's end angle (WaffleGeometryCurves.arcEndAngle) as its end.
function exact(ink) {
  const edges = list => list.map(e => e.kind === "arc" ? {...e, end: WaffleGeometryCurves.arcEndAngle(e)} : {...e});
  const area = islands => islands.map(({outer, holes}) => ({outer: edges(outer), holes: holes.map(edges)}));
  if (ink.kind === "stroke") return {...ink, centerline: edges(ink.centerline)};
  if (ink.kind === "region") return {...ink, islands: area(ink.islands)};
  return {...ink, aperture: area(ink.aperture)};
}
// What an item makes, as the store decodes it (made): the owner's features and bores, the owner of each
// key left out (it is the item's) and bounds as the box in nanometres.
function made({features, bores}) {
  return {
    features: features.map(f => ({member: f.key.member, role: f.key.role, layer: f.key.layer, net: f.net, polarity: f.polarity,
      ink: exact(f.ink), box: outward(f.bounds), ...(f.text ? {text: f.text} : null)})),
    bores: bores.map(({bore: b, bounds}) => ({member: b.key.member, from: b.from, to: b.to, z: b.z, operation: b.operation, plated: b.plated,
      treatment: b.treatment, ...(b.primary ? {primary: b.primary.member} : null),
      cutter: b.cutter.kind === "slot" ? {...b.cutter, centerline: exact({kind: "stroke", centerline: b.cutter.centerline}).centerline} : b.cutter,
      box: outward(bounds)}))
  };
}
function expected(project, doc) {
  const resolve = WaffleGeometryReceipts.boardItemGeometry(project, doc, new Map(project.library.map(d => [d.id, d])));
  return doc.items.map(item => {
    const geometry = resolve(item), box = geometry.bounds, path = Array.isArray(item.points);
    const points = path ? WaffleGeometryCurves.pathPoints(item, .001) : Number.isFinite(item.x) ? [[item.x, item.y]] : [];
    const xy = points.flatMap(([x, y]) => [nm(x), nm(y)]), width = path ? nm(PCB.boardStrokeWidth(item) ?? 0) : 0, drill = item.drill > 0 ? nm(item.drill) : 0;
    const beyond = ![...xy, width, drill].every(fits);
    return {id: item.id, kind: item.kind, layer: WaffleLayers.boardLayer(item), net: typeof item.net === "string" ? item.net : "",
      flags: (box ? S.flags.box : 0) | (item.keepout ? S.flags.keepout : 0) | (item.cutout ? S.flags.cutout : 0) | (beyond ? S.flags.beyond : 0) |
        (path ? S.flags.path : 0),
      box: box ? outward(box) : [0, 0, 0, 0], xy: beyond ? [] : xy, width: beyond ? 0 : width, drill: beyond ? 0 : drill, made: made(geometry)};
  });
}
// A message's row k, with what it makes, as a receiver decodes it.
const rowAt = (C, F, T, k, id) => ({id, ...S.row(C, T, k), made: S.made(C, F, T, k)});
function equivalent(store, project, doc, label) {
  const want = expected(project, doc);
  assert.equal(store.count, want.length, label + ": one row per item");
  for (const row of want) {
    const slot = store.slot(row.id);
    assert.ok(slot >= 0, label + ": " + row.id + " has a row");
    assert.deepEqual({id: row.id, ...store.row(slot), made: store.made(slot)}, row, label + ": the row of " + row.id);
  }
}

// The copper the store holds (resolved geometry's) against the two packages that derive their own:
// connectivity's features (connectivity.js) and the DRC's (rules.js extract, physical). Per item and copper
// plane, the union of each one's boxes; they agree within the flattening tolerance but for differences of
// five kinds, counted here: a land its drill removes whole (resolved geometry keeps its flash; the two
// packages drop it), the wall of a plated drill where no land covers it (the two packages'), a copper stroke of zero width (an imported outline: resolved geometry keeps it), copper
// text (the DRC's, read from the same placed texts, WafflePCBText.placedTexts; connectivity does not read
// it), and a filled copper shape with an outline width (the packages grow the fill by half the width;
// resolved geometry keeps the fill alone). items: the items compared (all of the board's by default).
function agreement(store, project, doc, label, items = doc.items) {
  const defs = new Map(project.library.map(d => [d.id, d])), planes = WaffleStackup.copperLayers(doc, defs).map(l => WaffleLayers.index(l.name ?? l));
  const union = (m, plane, b) => { const o = m.get(plane); m.set(plane, o ? [Math.min(o[0], b[0]), Math.min(o[1], b[1]), Math.max(o[2], b[2]), Math.max(o[3], b[3])] : b.slice()); };
  const spanned = (span, add) => { for (const p of planes) if (p >= span[0] && p <= span[1]) add(p); };
  const kinds = {}, count = kind => { kinds[kind] = (kinds[kind] || 0) + 1; };
  for (const item of items) {
    const fp = item.kind === "part" ? Waffle.resolveFootprint(defs.get(item.def), item) : null;
    const source = member => member.length === 0 ? item : fp?.[member[0] === "pad" ? "pads" : "shapes"]?.[+member[1]];
    const ours = new Map(), text = new Map(), connectivity = new Map(), drc = new Map(), grown = new Set();
    for (const f of store.made(store.slot(item.id)).features) {
      const p = WaffleLayers.index(f.layer), from = source(f.member);
      if (p < 0 || !["land", "track", "drawing", "text", "legend"].includes(f.role)) continue;
      const land = f.role === "land" && from ? WaffleResolvedLand.effective(from, f.layer) : from;
      if (f.role === "land" && from && WaffleResolvedLand.taken(from, land)) { count("a land its drill removes"); continue; }
      if (f.ink.kind === "stroke" && f.ink.width === 0) { count("a zero-width copper stroke"); continue; }
      if (f.role === "text" || f.role === "legend") { count("copper text"); union(text, p, f.box.map(v => v / 1e6)); continue; }
      if (f.ink.kind === "region" && from?.fill && from.width > 0) { grown.add(p); count("a filled copper shape with a width"); }
      union(ours, p, f.box.map(v => v / 1e6));
    }
    const B = WaffleConnectivity.kit.builder(doc, defs, false);
    B.item(item);
    for (const f of B.features) spanned(f.layerSpan || f.layers, p => union(connectivity, p, f.box));
    for (const f of WaffleRules.kit.extract({...doc, items: [item]}, defs, {physical: true, project}).copper) spanned(f.span, p => union(drc, p, f.box));
    const walled = new Map(ours), parent = fp ? item : null;
    for (const pad of fp ? fp.pads || [] : ["pad", "via"].includes(item.kind) ? [item] : []) for (const layer of WaffleResolvedLand.bareLayers(pad, parent, () => WaffleStackup.copperLayers(doc, defs), doc)) {
      count("a bare barrel"); for (const [x, y] of WafflePCBAppearance.padDrillCore(pad, parent)) union(walled, WaffleLayers.index(layer), [x - pad.drill / 2, y - pad.drill / 2, x + pad.drill / 2, y + pad.drill / 2]);
    }
    const inked = new Map(walled);
    for (const [p, b] of text) union(inked, p, b);
    for (const [name, mine, theirs] of [["connectivity", walled, connectivity], ["the DRC", inked, drc]]) for (const p of new Set([...mine.keys(), ...theirs.keys()])) {
      const a = mine.get(p), b = theirs.get(p), at = label + ": " + (item.ref || item.kind + " " + item.id) + " on plane " + p;
      assert.ok(a && b, at + ": copper in both the store and " + name);
      if (!grown.has(p)) assert.ok(a.every((v, k) => Math.abs(v - b[k]) <= .0021), at + ": the same extent as " + name);
    }
  }
  console.log("  " + label + ": " + (items === doc.items ? "" : items.length + " item(s): ") + "copper agrees with connectivity and the DRC but for " +
    (Object.entries(kinds).map(([k, n]) => n + " × " + k).join(", ") || "nothing"));
}

// A receiver that holds only what snapshot() and delta() sent it, as a worker would.
function mirror(snapshot) {
  const m = {revision: snapshot.revision, tables: Object.fromEntries(Object.keys(snapshot.tables).map(name => [name, []])), rows: new Map()};
  take(m, snapshot.tables);
  snapshot.ids.forEach((id, slot) => { if (id !== undefined) m.rows.set(slot, rowAt(snapshot.columns, snapshot.features, m.tables, slot, id)); });
  return m;
}
function take(m, tables) {
  for (const [name, {from, values}] of Object.entries(tables)) {
    assert.equal(from, m.tables[name].length, "a delta's " + name + " strings follow the receiver's");
    m.tables[name].push(...values);
  }
}
function follow(m, d) {
  take(m, d.tables);
  for (const slot of d.removed) assert.ok(m.rows.delete(slot), "a removed slot was held");
  const slots = [...d.added, ...d.changed];
  slots.forEach((slot, k) => {
    const id = k < d.added.length ? d.ids[k] : m.rows.get(slot)?.id;
    assert.ok(id !== undefined, "a changed slot was held");
    m.rows.set(slot, rowAt(d.columns, d.features, m.tables, k, id));
  });
  m.revision = d.revision;
}
// As postMessage delivers it: the buffer is transferred, and the store goes on with its own. Its columns
// (and a delta's added, changed and removed) as arrays.
function posted({message, transfer}) {
  const m = structuredClone(message, {transfer}), {added, changed, removed, ...columns} = S.views(m);
  return {...m, columns, features: S.views({buffer: m.buffer, columns: m.features}), added, changed, removed};
}
// What a delta since r says changed: {added, changed, removed} slots.
const since = (store, r) => { const d = store.delta(r); return d && posted(d); };

// The scripted edits, each recorded as the editor records it; derived: the rows it must derive, rebuild:
// whether the store must derive the whole board again.
function script(project, doc) {
  const history = [], future = [], items = k => doc.items.filter(i => i.kind === k), lib = project.library;
  const part = items("part").find(p => lib.some(d => d.id !== p.def && d.footprint)), track = items("track")[0];
  const net = [...new Set(doc.items.map(i => i.net).filter(Boolean))][0], netItems = () => doc.items.filter(i => i.net === net);
  const placed = def => items("part").filter(p => p.def === def.id).length;
  // The objects besides these that show a field (WaffleNoteFields.shownNames): a library change derives them again.
  // The objects besides these that show a field (WaffleNoteFields.shownNames): a library change derives them
  // again; of item: those that show a field of an object of its names (namesOf), which follow its edits.
  const shows = i => WaffleNoteFields.shownNames(i, new Map(lib.map(d => [d.id, d])), doc);
  const showing = (...besides) => doc.items.filter(i => !besides.includes(i) && shows(i).size).length;
  const showingOf = item => doc.items.filter(i => i !== item && WaffleNoteFields.namesOf(item).some(n => shows(i).has(n))).length;
  let pasted = [], removed = [], copper = null, n = 0;
  const step = (name, edit) => ({name, edit, history, future});
  return [
    step("move a via", () => { const v = items("via")[0]; v.x += .1; return {hint: {doc, items: [v]}, derived: 1}; }),
    step("undo", () => { assert.ok(U.jump(history, future, U.mark(project), -1)); return {derived: 1, jump: true}; }),
    step("redo", () => { assert.ok(U.jump(history, future, U.mark(project), 1)); return {derived: 1, jump: true}; }),
    step("paste", () => {
      pasted = doc.items.filter(i => i.kind === "track" || i.kind === "via").slice(0, 5).map(i => ({...Waffle.clone(i), id: "pasted-" + ++n}));
      for (const i of pasted) { if (i.points) i.points = i.points.map(([x, y]) => [x + 1, y]); else i.x += 1; }
      doc.items.push(...pasted);
      return {hint: {doc, items: pasted}, derived: pasted.length};
    }),
    step("delete", () => {
      removed = pasted.slice(0, 3);
      for (const i of removed) doc.items.splice(doc.items.indexOf(i), 1);
      return {hint: {doc, items: removed}, derived: 0, removed: removed.length};
    }),
    step("undo the delete", () => { assert.ok(U.jump(history, future, U.mark(project), -1)); return {derived: removed.length, jump: true}; }),
    step("net rename", () => {
      const list = netItems();
      for (const i of list) i.net = net + "-renamed";
      return {hint: {doc, items: list}, derived: list.length};
    }),
    step("layer change", () => { track.layer = track.layer === "Bottom" ? "Top" : "Bottom"; return {hint: {doc, items: [track]}, derived: 1}; }),
    step("footprint swap", () => {
      part.def = lib.find(d => d.id !== part.def && d.footprint).id;
      return {hint: {doc, items: [part]}, derived: 1 + showingOf(part)};
    }),
    // A new definition and the part placed with it: the part, then the parts of the definition the library change names.
    step("footprint swap to a new definition", () => {
      const def = {...Waffle.clone(lib.find(d => d.id === part.def)), id: "swapped-" + ++n};
      lib.push(def); part.def = def.id;
      return {hint: [{doc, items: [part]}, {library: [def]}], derived: 2 + showing(part)};
    }),
    step("a footprint edited in the library", () => {
      const def = lib.filter(d => d.footprint?.pads?.length).sort((a, b) => placed(b) - placed(a))[0], pad = def.footprint.pads[0];
      pad.x = (pad.x || 0) + 5;
      return {hint: {library: [def]}, derived: placed(def) + showing(...items("part").filter(p => p.def === def.id))};
    }),
    // A filtered copy of the list reads as removals (undo-store.js documentItems).
    step("the item list replaced", () => {
      doc.items = doc.items.filter(i => i !== pasted[4]);
      return {derived: 0, removed: 1};
    }),
    // The journal cannot place what came before a change to the document list (a gap): the store derives
    // the board again, and drops the rows of the items that went meanwhile.
    step("a document added", () => {
      project.documents.push({id: "added-" + ++n, kind: "schematic", name: "Added", items: []});
      doc.items.splice(doc.items.indexOf(pasted[3]), 1);
      return {derived: doc.items.length, rebuild: true, changes: 0, removed: 1};
    }),
    step("a rule (solder mask expansion)", () => {
      const book = WaffleRules.migrate(WaffleRules.stored(doc, project));
      book.list.find(rule => rule.type === "solderMask").expansion = .5;
      WaffleRules.store(doc, project, book);
      return {derived: doc.items.length, rebuild: true, changes: true};
    }),
    // A rule of the project changed in place: the project's version.
    step("a rule edited in place", () => {
      project.rules.list.find(rule => rule.type === "solderMask" && rule.expansion === .5).expansion = .3;
      return {hint: {fields: ["rules"]}, derived: doc.items.length, rebuild: true, changes: true};
    }),
    step("a label showing a project parameter", () => {
      const label = {id: "title-" + ++n, kind: "label", x: 5, y: 5, text: ".Title", size: 1, layer: "Silk"};
      doc.items.push(label);
      return {hint: {doc, items: [label]}, derived: 1};
    }),
    step("the project parameter it shows", () => {
      project.parameters = {Title: "A considerably longer title"};
      return {hint: {fields: ["parameters"]}, derived: doc.items.length, rebuild: true, changes: true};
    }),
    // Text on a copper layer is the DRC's copper (rules.js extract), from the texts resolved geometry
    // places: a label put on copper, moved off and back, edited, and the value it shows changed; a
    // footprint with text on copper; a designator placed on copper. agree: the items compared after.
    step("a label on copper showing a part's value", () => {
      copper = {id: "copper-" + ++n, kind: "label", x: part.x + 2, y: part.y, text: part.ref + ".Value", size: 1, width: .2, layer: "Top"};
      doc.items.push(copper);
      return {hint: {doc, items: [copper]}, derived: 1, agree: [copper]};
    }),
    step("the label moved off copper", () => { copper.layer = "Silk"; return {hint: {doc, items: [copper]}, derived: 1, agree: [copper]}; }),
    step("the label moved onto the bottom copper", () => { copper.layer = "Bottom"; return {hint: {doc, items: [copper]}, derived: 1, agree: [copper]}; }),
    step("the label's text edited", () => { copper.text = "Cu " + part.ref + ".Value"; return {hint: {doc, items: [copper]}, derived: 1, agree: [copper]}; }),
    // The part the label shows: the schematic's of that designator where there is one (WaffleNoteFields.resolve
    // prefers it), else the board's. Every object that shows a field follows another document's edit.
    step("the value the label shows", () => {
      const printed = () => WafflePCBText.projectItem(copper, project, null, doc).text, was = printed();
      const sheet = project.documents.find(d => d.kind === "schematic" && d.items.some(i => i.kind === "part" && i.ref === part.ref));
      const shown = sheet ? sheet.items.find(i => i.kind === "part" && i.ref === part.ref) : part;
      shown.value = "A considerably longer value";
      return {hint: {doc: sheet || doc, items: [shown]}, derived: sheet ? showing() : 1 + showingOf(part), agree: [copper],
        recorded: () => assert.notEqual(printed(), was, "the label prints the new value")};
    }),
    step("a footprint with text on copper", () => {
      const def = Waffle.clone(lib.find(d => d.id === part.def));
      def.id = "copper-text-" + ++n;
      def.footprint.shapes = [...def.footprint.shapes || [], {kind: "text", text: "CU", x: 0, y: 0, size: 1, width: .2, layer: "Top"}];
      lib.push(def); part.def = def.id;
      return {hint: [{doc, items: [part]}, {library: [def]}], derived: 2 + showing(part), agree: [part]};
    }),
    step("a designator placed on copper", () => {
      part.boardLabels = [{field: "ref", at: [0, 0], angle: 0, size: 1, width: .2, layer: "Top"}];
      return {hint: {doc, items: [part]}, derived: 1 + showingOf(part), agree: [part]};
    }),
    step("the board outline", () => {
      doc.outline = doc.outline.map(([x, y], k) => k === 1 ? [x + .01, y] : [x, y]);
      return {hint: {doc, fields: ["outline"]}, derived: doc.items.length, rebuild: true, changes: 0};
    })
  ];
}

function run({project, board: doc}, label) {
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc);
  assert.ok(store, label + ": the store reads the board");
  assert.equal(store.counts.rebuilds, 1, label + ": built once");
  equivalent(store, project, doc, label + ", after load");
  agreement(store, project, doc, label);
  assert.equal(store.delta(store.revision - 1), null, label + ": the load is not logged (a follower starts from a snapshot)");
  // m follows every step; late takes one delta of the whole series at the end.
  let m = mirror(posted(store.snapshot())), snapshots = 1;
  const late = mirror(posted(store.snapshot()));
  const via = store.slot(doc.items.find(i => i.kind === "via").id), generation = store.generation(via);
  for (const {name, edit, history, future} of script(project, doc)) {
    const before = U.mark(project), was = {...store.counts}, at = store.revision;
    const told = edit();
    if (!told.jump) U.checkpoint(history, future, before, name);
    J.record(project, told.hint);
    told.recorded?.();
    assert.equal(S.read(project, doc), store, label + ", " + name + ": the same store");
    equivalent(store, project, doc, label + ", " + name);
    assert.equal(store.counts.rebuilds - was.rebuilds, told.rebuild ? 1 : 0, label + ", " + name + ": rebuilds");
    assert.equal(store.counts.derived - was.derived, told.derived, label + ", " + name + ": rows derived");
    const c = since(store, at);
    if (told.removed) assert.equal(c.removed.length, told.removed, label + ", " + name + ": slots removed");
    if (!told.rebuild) assert.ok(c.added.length + c.changed.length <= told.derived, label + ", " + name + ": changed rows within those derived");
    if (told.changes !== undefined) assert.ok(told.changes ? c.changed.length > 0 : !c.changed.length && !c.added.length,
      label + ", " + name + ": a rebuild sends the rows it changed and no others");
    const d = store.delta(m.revision);
    if (d) follow(m, posted(d)); else { m = mirror(posted(store.snapshot())); snapshots++; }
    assert.deepEqual(m, mirror(posted(store.snapshot())), label + ", " + name + ": the mirror fed deltas equals a fresh snapshot");
    if (told.agree) agreement(store, project, doc, label + ", " + name, told.agree);
    console.log("  " + label + ", " + name + ": " + (store.counts.derived - was.derived) + " rows derived, " + (c.added.length + c.changed.length + c.removed.length) + " in the delta");
  }
  assert.equal(snapshots, 1, label + ": every step was sent as a delta");
  follow(late, posted(store.delta(late.revision)));
  assert.deepEqual(late, m, label + ": one delta of the whole series brings a receiver to the same rows");
  assert.ok(store.current(via, generation), label + ": a via's slot handle holds through edits that keep the via");
  // An item removed and another placed: the new one takes the freed slot, and the old handle is stale.
  const gone = doc.items.find(i => i.kind === "via"), slot = store.slot(gone.id), held = store.generation(slot);
  const placed = {...Waffle.clone(gone), id: "placed-via"};
  doc.items.splice(doc.items.indexOf(gone), 1, placed); J.record(project, {doc, items: [gone, placed]});
  S.read(project, doc);
  assert.equal(store.slot(placed.id), slot, label + ": a new item takes the freed slot");
  assert.ok(!store.current(slot, held), label + ": a removed item's slot handle is stale");
  // A project replaced (Open): the new board gets its own store, built once.
  const next = demo();
  U.reset(); J.touch(next.project); J.sync(next.project);
  const other = S.read(next.project, next.board);
  assert.ok(other && other !== store && other.counts.rebuilds === 1, label + ": a replaced project's board gets a new store");
  equivalent(other, next.project, next.board, label + ", project replaced");
  U.reset();
}

// One track edited many times, from its own points to a long run of them and back: each pool (points,
// feature rows, ink) reclaims what the edits discard (values moved stay within those written, and the
// store within a few times the bytes of one built afresh), and the log keeps a bounded tail (a revision
// before its floor answers null) and is counted in the store's bytes. A drag in progress reads nothing.
function churn() {
  const {project, board: doc} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc), first = store.revision, track = doc.items.find(i => i.kind === "track");
  // A via moved 1,100 times keeps the length of each of its runs, so only the log (1,024 rows) grows.
  const via = doc.items.find(i => i.kind === "via"), bytes = store.bytes;
  for (let k = 0; k < 1100; k++) { via.x += .001; J.record(project, {doc, items: [via]}); S.read(project, doc); }
  assert.ok(store.bytes > bytes, "the store's bytes count its log");
  const base = track.points.map(p => p.slice()), [x, y] = base.at(-1), moved = store.counts.moved;
  const long = [...base, ...Array.from({length: 400}, (_, k) => [x + .01 * (k + 1), y + k % 2 * .01])];
  let written = 0;
  for (let k = 0; k < 1500; k++) {
    const at = store.revision;
    track.points = (k % 2 ? base : long).map(p => p.slice());
    J.record(project, {doc, items: [track]});
    S.read(project, doc);
    const {columns: C} = since(store, at);
    written += C.length[0] + C.fcount[0] + C.ilength[0];
  }
  equivalent(store, project, doc, "demo, churn");
  // A pool holds 4 bytes or more per value, so bytes / 4 bounds the values the pools hold.
  assert.ok(store.counts.moved - moved <= written + store.bytes / 2, "the pools moved no more than the edits wrote, plus their growth");
  assert.equal(store.delta(first), null, "the log's floor moved past the first revision");
  assert.equal(since(store, store.revision - 1).changed.length, 1, "the last revision is still in the log");
  const host = globalThis.WaffleNavHost;
  const dragHost = {project: () => project, drag: () => ({before: {}})};
  globalThis.WaffleNavHost = dragHost;
  const prevEditor = WaffleKernelHost.provide("editor", dragHost);
  try { assert.equal(S.read(project, doc), null, "a drag in progress reads nothing"); }
  finally { globalThis.WaffleNavHost = host; WaffleKernelHost.provide("editor", prevEditor); }
  track.points = long;
  const held = store.bytes, fresh = afresh(project, doc);
  assert.ok(held <= 3 * fresh, "the store holds within a few times the bytes of one built afresh with the long track (" + held + " for " + fresh + ")");
}
// The bytes of a store built afresh from a copy of the board: what the store holds without its history.
function afresh(project, doc) {
  const copy = structuredClone(project);
  U.reset(); J.touch(copy); J.sync(copy);
  const bytes = S.read(copy, copy.documents[project.documents.indexOf(doc)]).bytes;
  U.reset();
  return bytes;
}

// A text's placement is numbers in the ink, not part of its string: a label and a part (whose designator
// and value are text) moved many times leave the string tables as they were. Text edited many times adds
// a string each time until a rebuild, which starts the tables afresh (a follower takes a snapshot); a
// rebuild of tables that hold little more than the board uses keeps them, and a follower's delta.
function interned() {
  const {project, board: doc} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc), label = doc.items.find(i => i.kind === "label"), part = doc.items.find(i => i.kind === "part");
  const size = () => Object.fromEntries(Object.entries(posted(store.snapshot()).tables).map(([name, {values}]) => [name, values.length]));
  const at = size();
  for (let k = 0; k < 200; k++) { label.x += .01; part.x += .01; J.record(project, {doc, items: [label, part]}); S.read(project, doc); }
  assert.deepEqual(size(), at, "200 moves of a label and a part add no strings");
  equivalent(store, project, doc, "demo, after 200 moves of a label and a part");
  const m = mirror(posted(store.snapshot()));
  for (let k = 0; k < 200; k++) { label.text = "Edited " + k; J.record(project, {doc, items: [label]}); S.read(project, doc); }
  assert.ok(size().meta >= at.meta + 200, "text edited adds its strings");
  const parameter = value => { project.parameters = {...project.parameters, Revision: value}; J.record(project, {fields: ["parameters"]}); S.read(project, doc); };
  parameter("B");
  assert.ok(size().meta <= at.meta + 1, "a rebuild starts the tables afresh, with the strings the board uses (" + size().meta + ")");
  assert.equal(store.delta(m.revision), null, "a follower of the tables before is told to take a snapshot");
  equivalent(store, project, doc, "demo, tables started afresh");
  const r = store.revision;
  parameter("C");
  assert.ok(store.delta(r), "a rebuild keeps tables that hold what the board uses, and a follower's delta");
  U.reset();
}

// The store hands out none of its arrays (a read reallocates a column or pool that grows, and rewrites
// rows in place): a row asked for before a read that grows every pool is the row as it was, the same row
// asked for after it is the row as it is, and a message sent before it decodes as it was sent.
function reading() {
  const {project, board: doc} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc);
  for (const key in store) if (typeof store[key] !== "function")
    assert.ok(typeof store[key] === "number" || Object.values(store[key]).every(v => typeof v === "number"), "the store hands out no array: " + key);
  const track = doc.items.find(i => i.kind === "track"), slot = store.slot(track.id), bytes = store.bytes;
  const before = {id: track.id, ...store.row(slot), made: store.made(slot)}, sent = posted(store.snapshot());
  const many = Array.from({length: 400}, (_, k) => ({...Waffle.clone(track), id: "grown-" + k, points: track.points.map(([x, y]) => [x + k, y + 1])}));
  doc.items.push(...many); J.record(project, {doc, items: many}); S.read(project, doc);
  track.points = track.points.map(([x, y]) => [x + 3, y]); J.record(project, {doc, items: [track]}); S.read(project, doc);
  assert.ok(store.bytes > 2 * bytes, "the reads grew the store's arrays");
  assert.notDeepEqual(store.row(slot), before, "a row asked for again is as it is now");
  equivalent(store, project, doc, "demo, after its arrays grew");
  assert.deepEqual(mirror(sent).rows.get(slot), before, "a message sent before decodes as it was sent");
  U.reset();
}

// What an item makes, in forms the demo board lacks: a part placed turned and mirrored (its lands'
// flashes mirror), artwork that clears, an arc whose authored end is not its start plus its sweep, and
// two lands alike but for a -0 (two apertures). Each row equals its owner's; lines that meet share their
// point in the ink; and a part placed and removed many times leaves each pool within a few times its live
// values.
function shapes() {
  const {project, board: doc} = demo();
  const arc = {kind: "arc", c: [0, 0], r: 1.2, start: 350, end: 10, ccw: true}, sweep = Waffle.arcSweep(arc);
  const points = Array.from({length: 9}, (_, k) => { const a = (arc.start + sweep * k / 8) * Math.PI / 180; return [arc.r * Math.cos(a), -arc.r * Math.sin(a)]; });
  const pad = (number, x, poly) => ({number, x, y: 0, w: 1, h: 1, shape: "custom", poly, angle: 0, layer: "Top"});
  project.library.push({id: "shapes", name: "Shapes", footprint: {name: "Shapes", shapes: [
    {kind: "path", points, arc, style: "silk", width: .1, layer: "Silk"},
    {kind: "path", points: [[-1, -1], [1, -1], [1, 1]], style: "silk", width: .1, layer: "Silk", polarity: "clear"}],
    pads: [pad("1", 0, [[-.5, -.5], [.5, -.5], [.5, .5], [-0, .5]]), pad("2", 3, [[-.5, -.5], [.5, -.5], [.5, .5], [0, .5]])]}});
  const part = {id: "shapes-1", kind: "part", def: "shapes", ref: "P1", x: 20, y: 20, angle: 30, mirror: true};
  doc.items.push(part);
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc);
  equivalent(store, project, doc, "shapes");
  const {features} = store.made(store.slot(part.id)), slot = store.slot(part.id), sent = posted(store.snapshot());
  const arcs = features.flatMap(f => f.ink.centerline || []).filter(e => e.kind === "arc");
  assert.ok(arcs.length && arcs.every(e => e.end !== e.start + e.sweep), "an arc keeps its authored end");
  assert.ok(features.some(f => f.ink.kind === "flash" && f.ink.mirrorLocalX), "a mirrored part's lands flash mirrored");
  assert.ok(features.some(f => f.polarity === "clear"), "artwork that clears");
  assert.ok(sent.tables.aperture.values.some(a => a.some(v => Object.is(v, -0))), "an aperture keeps a -0");
  const k = sent.columns.fstart[slot] + features.findIndex(f => f.polarity === "clear");
  assert.equal(sent.features.size[k], 1 + 5 + 3, "a stroke of two lines that meet: its count, the first line, then the second's end");
  for (let n = 0; n < 600; n++) {
    const copy = {...part, id: "copy-" + n};
    doc.items.push(copy); J.record(project, {doc, items: [copy]}); S.read(project, doc);
    doc.items.pop(); J.record(project, {doc, items: [copy]}); S.read(project, doc);
  }
  equivalent(store, project, doc, "shapes, after a part placed and removed 600 times");
  const {columns: C} = posted(store.snapshot());
  for (let slot = 0; slot < store.rows; slot++) if (store.id(slot) === undefined)
    assert.equal(C.length[slot] + C.fcount[slot] + C.ilength[slot], 0, "a freed slot holds no runs");
  // Edits that change only what an item makes: a pin's net (its lands' nets), and a move below the
  // nanometre grid (the exact ink; the box and points round as before).
  const at = store.revision;
  part.pinNets = {"1": "PIN-NET"}; J.record(project, {doc, items: [part]}); S.read(project, doc);
  assert.deepEqual(Array.from(since(store, at).changed), [slot], "a pin's net changes the part's row");
  const moved = store.revision;
  part.x += 1e-9; J.record(project, {doc, items: [part]}); S.read(project, doc);
  assert.deepEqual(Array.from(since(store, moved).changed), [slot], "a move below the nanometre grid changes the part's row");
  equivalent(store, project, doc, "shapes, after a pin's net and a move below the grid");
  const held = store.bytes, fresh = afresh(project, doc);
  assert.ok(held <= 3 * fresh, "the store holds within a few times the bytes of one built afresh after removals (" + held + " for " + fresh + ")");
}

// A read that throws (an owner failing for one item; a duplicate id found by a rebuild after the items
// before it): the store is as it was, at the same revision, and a receiver of it is unaffected. Once the
// cause is undone, the next read goes on from there and a receiver's delta brings it to a fresh snapshot.
// A write that throws drops the store instead.
function failed() {
  const {project, board: doc} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const store = S.read(project, doc), history = [], future = [];
  const m = mirror(posted(store.snapshot()));
  // The store before a read that throws, and the same after it.
  let sent;
  const hold = () => { sent = posted(store.snapshot()); };
  const unchanged = what => {
    assert.deepEqual(posted(store.snapshot()), sent, what + ": the store is as it was");
    const d = posted(store.delta(sent.revision));
    assert.equal(d.added.length + d.changed.length + d.removed.length, 0, what + ": a delta since its revision is empty");
    for (const name in d.tables) assert.deepEqual(d.tables[name].values, [], what + ": no strings were interned");
  };
  const via = doc.items.find(i => i.kind === "via");
  // A paste of three vias, the second of which its owner fails on.
  const pasted = ["a", "b", "c"].map(id => ({...Waffle.clone(via), id: "pasted-" + id, x: via.x + 1, net: "PASTED-" + id}));
  const before = U.mark(project);
  doc.items.push(...pasted);
  U.checkpoint(history, future, before, "paste"); J.record(project, {doc, items: pasted});
  hold();
  const layers = WaffleLayers;
  globalThis.WaffleLayers = {...layers, boardLayer: item => { if (item === pasted[1]) throw Error("an owner failed"); return layers.boardLayer(item); }};
  try { assert.throws(() => S.read(project, doc), /an owner failed/, "the owner's error reaches the reader"); }
  finally { globalThis.WaffleLayers = layers; }
  unchanged("after an owner failed");
  U.jump(history, future, U.mark(project), -1);
  assert.equal(S.read(project, doc), store, "the read after the undo keeps the store");
  equivalent(store, project, doc, "demo, after an owner failed and the paste was undone");
  // A duplicate id, met by a rebuild (a parameter edit) after it has derived the items before it.
  const twin = {...Waffle.clone(doc.items.at(-1))};
  doc.items.push(twin); via.x += .5;
  project.parameters = {...project.parameters, Revision: "B"};
  // The twin and the moved via are left out of the declaration on purpose, which a strict run refuses.
  const verify = globalThis.ATRIUM_UNDO_VERIFY;
  globalThis.ATRIUM_UNDO_VERIFY = false;
  try { J.record(project, {fields: ["parameters"]}); J.sync(); } finally { globalThis.ATRIUM_UNDO_VERIFY = verify; }
  hold();
  assert.throws(() => S.read(project, doc), /duplicate authored item IDs/, "a duplicate id is refused");
  unchanged("after a rebuild met a duplicate id");
  doc.items.pop(); J.record(project, {doc, items: [twin, via]});
  S.read(project, doc);
  equivalent(store, project, doc, "demo, after the duplicate left");
  // More distinct kinds than the kind column holds: refused before anything is written.
  const many = Array.from({length: 256}, (_, k) => ({id: "kind-" + k, kind: "kind-" + k, x: 0, y: 0}));
  doc.items.push(...many); J.record(project, {doc, items: many});
  hold();
  assert.throws(() => S.read(project, doc), /Too many distinct values of kind/, "a 256th kind is refused");
  unchanged("after too many kinds");
  doc.items.length -= many.length; J.record(project, {doc, items: many});
  S.read(project, doc);
  const d = store.delta(m.revision);
  follow(m, posted(d));
  assert.deepEqual(m, mirror(posted(store.snapshot())), "a receiver of the store before the failures follows it to a fresh snapshot");
  // A write that throws: the log (2,048 values, 1,024 rows) cannot double partway through writing a paste
  // of 1,100 vias. The store is dropped, the next read builds a new one, and its receiver is told to take
  // a snapshot.
  const flood = Array.from({length: 1100}, (_, k) => ({...Waffle.clone(via), id: "flood-" + k, x: via.x + .01 * k}));
  doc.items.push(...flood); J.record(project, {doc, items: flood});
  starved(Uint32Array, 4096, () => assert.throws(() => S.read(project, doc), /allocation failed/, "the allocation's error reaches the reader"));
  const rebuilt = S.read(project, doc);
  assert.ok(rebuilt && rebuilt !== store && rebuilt.counts.rebuilds === 1, "after a write threw, the next read builds a new store");
  equivalent(rebuilt, project, doc, "demo, after a write threw");
  assert.equal(rebuilt.delta(m.revision), null, "a receiver of the dropped store is told to take a snapshot");
  U.reset();
}
// Runs fn while allocating a typed array of type T with n or more elements fails, as when memory runs out.
function starved(T, n, fn) {
  const real = globalThis[T.name];
  globalThis[T.name] = class extends real { constructor(...a) { if (a[0] >= n) throw RangeError("Array buffer allocation failed"); super(...a); } };
  try { return fn(); } finally { globalThis[T.name] = real; }
}

// Lengths beyond the Int32 nanometre range (2.147 m) are ones the model accepts: the store still builds,
// boxes clamp outwards, and a row whose points do not fit is marked beyond. A query within the range
// meets a clamped box exactly when it meets the true one.
function beyond() {
  const meets = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  for (const [what, edit] of [
    ["a via pasted far away", doc => { const via = doc.items.find(i => i.kind === "via"); doc.items.push({...Waffle.clone(via), id: "far", x: 2147.4}, {...Waffle.clone(via), id: "farther", x: -5e4, y: 9e7}); }],
    ["a board imported in micrometres as millimetres", doc => { for (const i of doc.items) { if (Number.isFinite(i.x)) { i.x *= 1000; i.y *= 1000; } if (i.points) i.points = i.points.map(([x, y]) => [1000 * x, 1000 * y]); } }]
  ]) {
    const {project, board: doc} = demo();
    edit(doc);
    U.reset(); J.touch(project); J.sync(project);
    const store = S.read(project, doc);
    assert.ok(store, what + ": the store builds");
    equivalent(store, project, doc, what);
    const bounds = WaffleGeometryReceipts.boardItemBounds(project, doc, new Map(project.library.map(d => [d.id, d])));
    let marked = 0, clamped = 0;
    for (const item of doc.items) {
      const row = store.row(store.slot(item.id)), box = bounds(item);
      if (row.flags & S.flags.beyond) { marked++; assert.equal(row.xy.length, 0, what + ": a row beyond the range holds no points"); }
      if (!box) continue;
      const truth = [nm(box[0], Math.floor), nm(box[1], Math.floor), nm(box[2], Math.ceil), nm(box[3], Math.ceil)], held = row.box;
      if (truth.some(v => Math.abs(v) > LIMIT)) clamped++;
      // Queries within the range: each corner and the middle of the box, clamped; the range's edges; and
      // a box a nanometre inside each edge of the range.
      const edge = LIMIT - 1, queries = [[-edge, -edge, edge, edge], [-edge, -edge, -edge, -edge], [edge, edge, edge, edge],
        [edge, -edge, edge, edge], [-edge, edge, edge, edge]];
      for (const v of [truth[0], truth[2]]) for (const w of [truth[1], truth[3]]) {
        const x = Math.max(1 - edge, Math.min(edge - 1, v)), y = Math.max(1 - edge, Math.min(edge - 1, w));
        queries.push([x, y, x, y], [x - 1, y - 1, x + 1, y + 1]);
      }
      for (const q of queries) assert.equal(meets(q, held), meets(q, truth), what + ": a query within the range meets " + item.id + " as its true box does");
    }
    assert.ok(marked && clamped, what + ": some rows are beyond the range (" + marked + ") and some boxes clamped (" + clamped + ")");
    console.log("  " + what + ": " + marked + " rows beyond the range, " + clamped + " boxes clamped");
  }
  U.reset();
}

// Revisions are counted across stores: a follower of one store asking another (a new project object
// through sync, a worker switching boards) is told to take a snapshot.
function identity() {
  const {project, board: doc} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const first = S.read(project, doc), r = first.revision;
  const same = {...project, documents: project.documents, library: project.library};
  doc.items.find(i => i.kind === "via").x += 3;
  J.sync(same);
  const second = S.read(same, doc);
  assert.ok(second !== first && second.revision > r, "a new project object gets a new store, after every revision before it");
  assert.equal(second.delta(r), null, "the new store does not answer a follower of the old one");
  // Two boards read in turn: a revision one hands out falls between two of the other's.
  const other = demo(), board = {...Waffle.clone(other.board), id: "second-board"};
  other.project.documents.push(board);
  U.reset(); J.touch(other.project); J.sync(other.project);
  const third = S.read(other.project, other.board), fourth = S.read(other.project, board), edits = [];
  for (const [store, doc] of [[third, other.board], [fourth, board], [third, other.board]]) {
    const via = doc.items.find(i => i.kind === "via");
    via.x += 1; J.record(other.project, {doc, items: [via]});
    assert.equal(S.read(other.project, doc), store);
    edits.push(store.revision);
  }
  assert.ok(edits[0] < edits[1] && edits[1] < edits[2], "the two boards' revisions interleave");
  assert.equal(third.delta(edits[1]), null, "a board does not answer a revision of another one read between its own");
  for (const store of [first, second, fourth]) assert.equal(third.delta(store.revision), null, "a worker switching boards is told to take a snapshot");
  U.reset();
}

// Bytes held per item: the store, and what it is meant to replace (measured on the same board, each built
// through its owner's API). Heap after gc plus array buffers, which varies from run to run, so it is only
// printed; each copy is held until all are measured, so none is credited with another's collection. The
// undo shadow is printed too, but the store cannot replace it: its rows lose what an undo needs.
function used() { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; }
// The owners' own caches (lands, text) are warmed first by an extent pass, as online DRC makes one.
function measure({project, board: doc, defs}, label) {
  const n = doc.items.length, per = (a, b) => Math.round((b - a) / n), out = {}, held = [];
  let t = used(); U.reset(); J.touch(project); J.sync(project); out["undo shadow"] = per(t, used());
  const extent = WaffleGeometryReceipts.boardItemBounds(project, doc, defs);
  for (const item of doc.items) extent(item);
  t = used(); const store = S.read(project, doc); out["packed store"] = per(t, used());
  const box = item => { const row = store.row(store.slot(item.id)); return row.flags & S.flags.box ? row.box.map(v => v / 1e6) : null; };
  t = used(); held.push(WaffleSpatial.create(doc.items, box, 4)); out["spatial index"] = per(t, used());
  // The editor's rows, and the same rows once every owner's result is kept (as a full read of the view keeps them).
  t = used(); const view = WaffleResolvedGeometry.readEditor(project, doc); held.push(view); out["resolved-geometry rows"] = per(t, used());
  t = used(); for (const feature of view.features()) void feature; out["resolved-geometry results"] = per(t, used());
  t = used(); held.push(WaffleConnectivityLive.inspect(doc, defs, J, {project})); out["live connectivity"] = per(t, used());
  t = used(); held.push(structuredClone(project)); out["one worker mirror"] = per(t, used());
  console.log("  " + label + ": " + n + " items; bytes per item: " + Object.entries(out).map(([k, v]) => k + " " + v).join(", ") +
    "; the store's typed arrays " + Math.round(store.bytes / n) + " B per item");
  assert.equal(store.count, n, label + ": one id per item");
  assert.ok(store.bytes < 1024 * n, label + ": the store's typed arrays, its features included, hold under 1 KB per item");
  held.length = 0; U.reset();
  return out;
}

// One track grown to L points and shrunk to 3, for each L: whichever of growing, compacting and
// doubling the pool does, the rows equal the owners'.
function grown() {
  for (let L = 50; L <= 1200; L++) {
    const {project, board: doc} = demo();
    U.reset(); J.touch(project); J.sync(project);
    const store = S.read(project, doc), track = doc.items.find(i => i.kind === "track"), [x, y] = track.points[0];
    track.points = Array.from({length: L}, (_, k) => [x + .01 * k, y + k % 2 * .01]);
    J.record(project, {doc, items: [track]}); S.read(project, doc);
    track.points = [[x, y], [x + 1, y], [x + 1, y + 1]];
    J.record(project, {doc, items: [track]}); S.read(project, doc);
    equivalent(store, project, doc, "demo, a track grown to " + L + " points and shrunk");
  }
  U.reset();
}

// The store of a closed project is collected (the stores are keyed by document).
async function released() {
  const tick = () => new Promise(r => setImmediate(r));
  let {project, board} = demo();
  U.reset(); J.touch(project); J.sync(project);
  const held = new WeakRef(S.read(project, board));
  await tick(); gc();
  assert.ok(held.deref(), "the store lives while its project does");
  U.reset(); project = board = null;
  for (let k = 0; k < 4 && held.deref(); k++) { await tick(); gc(); }
  assert.equal(held.deref(), undefined, "the store of a closed project is collected");
}

require("../support/async-suite.cjs")(async () => {
  const boards = [["demo", demo]];
  if (!quick) for (const file of BOARDS) {
    const at = path.join(corpus, file);
    if (fs.existsSync(at)) boards.push([path.basename(file), () => load(at)]);
    else console.log("  skip " + file + ": not in " + corpus);
  }
  for (const [label, open] of boards) run(open(), label);
  churn();
  interned();
  reading();
  shapes();
  grown();
  failed();
  beyond();
  identity();
  for (const [label, open] of [["dense board", dense], ...boards.slice(1)]) {
    const bytes = measure(open(), label);
    // The copies the store can replace: the two workers (DRC, refill) each hold a mirror.
    console.log("    copies it can replace: " + (bytes["spatial index"] + bytes["resolved-geometry rows"] + bytes["resolved-geometry results"] +
      bytes["live connectivity"] + 2 * bytes["one worker mirror"]) + " B per item");
  }
  await released();
  console.log("PASS the packed store equals its owners after every edit, costs what an edit changed, and is collected with its project");
});
