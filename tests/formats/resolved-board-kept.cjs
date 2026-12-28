"use strict";
// The board row of the editor's resolved geometry after an edit of items (resolved-geometry.js,
// sourceBoardAgain): a board with poured copper keeps its other fields, its layers and its rules,
// and reads only its copper afresh. Seeded random edits run through the real undo journal (moves,
// new and removed objects, layers, pour edits, a refill, field and rule edits, undo and redo), on a
// small board and on one of thousands of objects; after every step the editor's view must equal a
// fresh snapshot of the same project: its features in board order, its bores and its layers.
// Run: node tests/formats/resolved-board-kept.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "impedance",
  "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "design-query-record",
  "panel", "net-intent", "signals", "rules", "viastack", "undo-store", "edit-summary", "polygon-pour"]) require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");
const {board} = require("../support/stitched-ground.cjs");
const P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, G = WaffleResolvedGeometry, quick = process.argv.includes("--quick");

// Before query support loads, editor geometry must request it for exactly the boards in use.
{
  const source = Waffle.sheet("pcb", "Logic"), plain = Waffle.sheet("pcb", "Plain"), panel = Waffle.sheet("panel", "Array");
  const rule = {id: "width", type: "width", enabled: true, boards: [source.id], scope: {languageVersion: 1, source: 'object where component.designator = "J1"'}};
  const project = {documents: [source, plain, panel], rules: {version: 3, list: [rule]}};
  panel.panel = {rows: 1, cols: 2, board: source.id, cells: {"0,0": {board: plain.id}, "0,1": {board: "missing"}}};
  assert.equal(WaffleGeometryReceipts.requiresRuleQuery(project, panel), false, "the unused default has no effect");
  panel.panel.board = plain.id;
  panel.panel.cells["0,0"].board = "logic";
  assert.equal(WaffleGeometryReceipts.requiresRuleQuery(project, panel), true, "resolve board names even in an incomplete panel");
  assert.throws(() => WafflePanel.sourceBoards(project, panel), /missing/, "output still requires all cells");
}
require(appFile("query.js"));

function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// Each item owner's resolved features and bores as text, with its layers.
function byOwner(view) {
  const out = new Map(), entry = owner => { const key = JSON.stringify(owner); let e = out.get(key); if (!e) out.set(key, e = {owner, parts: [], layers: new Set()}); return e; };
  for (const feature of view.features()) { const e = entry(feature.key.owner); e.parts.push(feature); e.layers.add(feature.key.layer); }
  for (const bore of view.bores()) entry(bore.key.owner).parts.push(bore);
  for (const e of out.values()) e.text = JSON.stringify(e.parts);
  return out;
}
function run(extra, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const {project, doc, defs} = board({twoNets: seed % 2 === 0});
  let uid = 0;
  for (let k = 0; k < extra; k++) {
    const x = 29 + r() * 10, y = 1 + r() * 18;
    doc.items.push(k % 3 ? {id: "xt" + k, kind: "track", layer: pick(["Top", "Bottom"]), net: "S" + (k % 7), width: .15, points: [[x, y], [x + r(), y + r() * .3]]}
      : k % 2 ? {id: "xv" + k, kind: "via", x, y, diameter: .5, drill: .25, layer: "Multi", net: "S" + (k % 7)}
        : {id: "xg" + k, kind: "graphic", layer: pick(["Top Silk", "Mechanical 3"]), width: .1, points: [[x, y], [x + .4, y]]});
  }
  // A part whose footprint draws on a layer no other object uses.
  const pkg = {id: "pkg-own-layer", name: "PKG", footprint: {pads: [{number: "1", x: 0, y: 0, w: .6, h: .6, shape: "rect", layer: "Top"}],
    shapes: [{kind: "path", layer: "Mechanical 5", width: .1, points: [[-1, -1], [1, -1]]}]}};
  project.library.push(pkg); defs.set(pkg.id, pkg);
  if (extra) P.apply(doc, defs, {project});
  P.live.reset(); U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  const kinds = k => doc.items.filter(i => i.kind === k);
  const ops = [
    ["move a via", () => { const v = pick(kinds("via")); v.x += (r() - .5); return [v]; }],
    ["move a track", () => { const t = pick(kinds("track")); t.points = t.points.map(p => [p[0] + .05, p[1]]); return [t]; }],
    ["a track changes layer", () => { const t = pick(kinds("track")); t.layer = pick(["Top", "Bottom"]); return [t]; }],
    ["a graphic on a layer of its own comes", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9", "Top Silk", "Bottom Paste"]), width: .1, points: [[30, 2 + r() * 10], [31, 3]]}; doc.items.push(g); return [g]; }],
    ["a graphic comes in the middle of the list", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9", "Top Silk"]), width: .1, points: [[30, 2 + r() * 10], [31, 3]]}; doc.items.splice(Math.floor(r() * doc.items.length), 0, g); return [g]; }],
    ["a graphic changes layer", () => { const l = kinds("graphic"); if (!l.length) return undefined; const g = pick(l); g.layer = pick(["Mechanical 3", "Mechanical 9", "Top", "Bottom Paste"]); return [g]; }],
    ["a part comes", () => { if (r() < .5) return undefined; const part = {id: "np" + (++uid), kind: "part", def: pkg.id, ref: "U" + uid, x: 31 + r() * 6, y: 3 + r() * 12, pinNets: {"1": "S1"}}; doc.items.push(part); return [part]; }],
    ["a part goes", () => { const l = kinds("part"); if (!l.length) return undefined; const part = pick(l); doc.items.splice(doc.items.indexOf(part), 1); return [part]; }],
    ["a graphic goes", () => { const l = kinds("graphic"); if (!l.length) return undefined; const g = pick(l); doc.items.splice(doc.items.indexOf(g), 1); return [g]; }],
    ["a via comes", () => { const v = {id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S1"}; doc.items.push(v); return [v]; }],
    ["a via comes in the middle of the list", () => { const v = {id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S2"}; doc.items.splice(Math.floor(r() * doc.items.length), 0, v); return [v]; }],
    // The order of the board's layers of their own is the order their first objects are met in.
    ["a graphic comes first on a layer of its own", () => { const g = {id: "ng" + (++uid), kind: "graphic", layer: pick(["Mechanical 3", "Mechanical 9"]), width: .1, points: [[30, 3], [31, 3]]}; doc.items.splice(Math.floor(r() * 3), 0, g); return [g]; }],
    ["the first object on a layer of its own goes", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; const g = l[0]; doc.items.splice(doc.items.indexOf(g), 1); return [g]; }],
    ["the first object on a layer of its own changes layer", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; l[0].layer = pick(["Mechanical 3", "Mechanical 9", "Top"]); return [l[0]]; }],
    ["objects come at the start of the list", () => { const l = [0, 1, 2].map(() => ({id: "nv" + (++uid), kind: "via", x: 30 + r() * 8, y: 2 + r() * 16, diameter: .5, drill: .25, layer: "Multi", net: "S1"})); doc.items.unshift(...l); return l; }],
    ["a graphic comes just before or after the first on its layer", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; const g = {id: "ng" + (++uid), kind: "graphic", layer: l[0].layer, width: .1, points: [[30, 4], [31, 4]]}; doc.items.splice(doc.items.indexOf(l[0]) + (r() < .5 ? 0 : 1), 0, g); return [g]; }],
    ["the first object on a layer of its own moves later in the list", () => { const l = kinds("graphic").filter(g => /^Mechanical/.test(g.layer)); if (!l.length) return undefined; doc.items.splice(doc.items.indexOf(l[0]), 1); doc.items.push(l[0]); return [l[0]]; }],
    ["a track moves to a layer of its own", () => { const t = pick(kinds("track")); t.layer = pick(["Mechanical 3", "Mechanical 9", "Top"]); return [t]; }],
    ["two objects change places in the list", () => { const k = Math.floor(r() * (doc.items.length - 1)), a = doc.items[k], b = doc.items[k + 1]; doc.items[k] = b; doc.items[k + 1] = a; return [a, b]; }],
    ["an object moves elsewhere in the list", () => { const k = Math.floor(r() * doc.items.length), i = doc.items[k]; doc.items.splice(k, 1); doc.items.splice(Math.floor(r() * doc.items.length), 0, i); return [i]; }],
    ["a via goes", () => { const l = kinds("via").filter(v => String(v.id).startsWith("nv")); if (!l.length) return undefined; const v = pick(l); doc.items.splice(doc.items.indexOf(v), 1); return [v]; }],
    ["a pour's outline", () => { if (r() < .6) return undefined; const p = pick(kinds("polygon")); p.points = p.points.map((q, k) => k === 2 ? [q[0], q[1] + (r() < .5 ? .1 : -.1)] : q); return [p]; }],
    // The copper is poured again: the pours and their record change, with no item.
    ["a refill", () => { if (r() < .5) return undefined; P.apply(doc, defs, {project}); return null; }],
    ["a rule", () => { if (r() < .8) return undefined; const book = R.migrate(R.stored(doc, project)); book.list.find(x => x.type === "clearance").gap = pick([.2, .25, .3]); R.store(doc, project, book); return null; }],
    ["the outline", () => { if (r() < .85) return undefined; doc.outline = doc.outline.map((q, k) => k === 1 ? [q[0] + .01, q[1]] : q); return null; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  let n = 0, incremental = 0, copper = 0, since = null, firsts = 0, damaged = 0;
  const damage = {since: null, view: null, owned: null}, filmValues = {maskExpansion: .07};
  const check = name => {
    const view = G.readEditor(project, doc);
    assert.ok(view, label + ", " + name + ": the editor's view is read");
    const fresh = G.read({kind: "snapshot", project, root: doc, revision: view.revision});
    const mine = [...view.features()], theirs = [...fresh.features()];
    assert.deepEqual(mine, theirs, label + ", " + name + ": the features are a fresh snapshot's");
    assert.deepEqual([...view.bores()], [...fresh.bores()], label + ", " + name + ": the bores");
    assert.deepEqual(view.layers, fresh.layers, label + ", " + name + ": the layers");
    // The first object met on each layer of its own, kept from edit to edit, where it stood when last brought up to date.
    const kept = G.keptFirsts(project, doc);
    if (kept && kept.seq === J.recordedChanges(doc, null).seq) {
      const M = WaffleGeometryMaterial, first = new Map();
      const own = name => !!name && name !== "Multi" && WaffleLayers.index(name) < 0 && !["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"].includes(name);
      doc.items.forEach((item, k) => M.itemLayers(doc, defs, item, name => { if (own(name) && !first.has(name)) first.set(name, [name, item.id, k]); }));
      assert.deepEqual(kept.rows.sort(), [...first.values()].sort(), label + ", " + name + ": the first object on each layer of its own");
      firsts++;
    }
    if (since && view.changes(since).kind === "incremental") incremental++;
    if (mine.some(f => f.key.role === "pour")) copper++;
    since = view.revision; n++;
    // A second editor view (other film values) whose rows nothing reads but its changes: a row an
    // edit replaces was never resolved, so its damage comes from the object as it was. Every object
    // whose resolved geometry changed is named, with its old and new extents and layers.
    const quiet = G.readEditor(project, doc, filmValues);
    const now = G.read({kind: "snapshot", project, root: doc, revision: quiet.revision}, filmValues), owned = byOwner(now);
    // As the GPU scene does, it reads some tracks once: their rows keep only their extents.
    for (const [key, e] of owned) if (e.owner.kind === "item" && /^x?t/.test(e.owner.id) && r() < .3)
      assert.equal(JSON.stringify(quiet.owner(e.owner, true)?.features), JSON.stringify(e.parts.filter(p => p.ink)), label + ", " + name + ": a track read once");
    if (damage.since) {
      const delta = quiet.changes(damage.since);
      if (delta.kind === "incremental") {
        const owners = new Set(delta.owners.map(o => JSON.stringify(o))), boxes = new Set(delta.bounds.map(b => b.join(","))), layers = new Set(delta.layers);
        for (const key of new Set([...damage.owned.keys(), ...owned.keys()])) {
          const was = damage.owned.get(key), is = owned.get(key);
          if (was?.text === is?.text) continue;
          const owner = (was || is).owner;
          if (owner.kind !== "item") continue;
          assert.ok(owners.has(JSON.stringify(owner)), label + ", " + name + ": the changes name " + owner.id);
          for (const [view, side] of [[damage.view, was], [now, is]]) {
            if (!side) continue;
            const box = WaffleGeometryReceipts.ownerBounds(view, owner);
            if (box) assert.ok(boxes.has(box.join(",")), label + ", " + name + ": the changes hold the extent of " + owner.id + (side === was ? " as it was" : " as it is"));
            for (const layer of side.layers) assert.ok(layers.has(layer), label + ", " + name + ": the changes hold layer " + layer + " of " + owner.id);
          }
          damaged++;
        }
      }
    }
    damage.since = quiet.revision; damage.view = now; damage.owned = owned;
  };
  check("first");
  for (let k = 0; k < steps; k++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .6) J.record(project, {doc, items: told}); else J.record(project);
    check(name + " (step " + k + ")");
  }
  console.log("ok - " + label + ": " + doc.items.length + " objects, " + n + " views equal a fresh snapshot, " + incremental + " brought up to date from the journal, " + copper + " with current copper, " + firsts + " kept first objects checked, " + damaged + " changes of objects no one resolved");
  assert.ok(firsts > steps / 30, label + ": the first objects of the layers of their own were kept and checked (" + firsts + ")");
  assert.ok(damaged > steps / 4, label + ": the changes of objects no one had resolved were checked (" + damaged + ")");
  // What the rows keep: the live objects, read through copies; tracks read once keep only an extent.
  const kept = G.keptRows(project, doc);
  assert.ok(kept.track.shared > kept.track.rows / 2, label + ": most rows read the live objects");
  // The rows of the editor's main view (features read at every step) keep results; the second view's tracks read once keep extents.
  if (extra) assert.ok(kept.track.extents > 0, label + ": tracks read once keep their extents");
  // The views read the live objects and keep what they resolved: none of it may freeze an object or definition.
  const frozen = (v, depth = 0) => v !== null && typeof v === "object" && (Object.isFrozen(v) || depth < 8 && Object.values(v).some(x => frozen(x, depth + 1)));
  assert.ok(!doc.items.some(i => frozen(i)), label + ": no part of a live object is frozen");
  assert.ok(!project.library.some(d => frozen(d)), label + ": no part of a live library definition is frozen");
  assert.ok(incremental > n * .5, label + ": most views were brought up to date, not rebuilt");
  assert.ok(copper > 0 && copper < n, label + ": the copper was current at some steps and not at others");
  U.reset();
}
// A drag moves live objects outside the journal; one that ends where it started leaves no record.
// What the editor's view resolves meanwhile is not kept: once the drag is over the view still
// equals a fresh snapshot.
{
  const {project, doc} = board({twoNets: true});
  P.live.reset(); U.reset(); J.touch(project); J.sync(project);
  const view = G.readEditor(project, doc), host = globalThis.WaffleNavHost;
  const moved = doc.items.filter(i => i.kind === "track" || i.kind === "via");
  let dragging = false;
  const dragHost = {project: () => project, drag: () => dragging ? {before: true} : null};
  globalThis.WaffleNavHost = dragHost;
  const prevEditor = WaffleKernelHost.provide("editor", dragHost);
  try {
    dragging = true;
    for (const i of moved) { if (i.points) i.points = i.points.map(q => [q[0] + 1, q[1]]); else i.x += 1; }
    assert.ok([...view.features()].length > 0, "the view reads during the drag");
    for (const i of moved) { if (i.points) i.points = i.points.map(q => [q[0] - 1, q[1]]); else i.x -= 1; }
    dragging = false;
    const fresh = G.read({kind: "snapshot", project, root: doc, revision: view.revision});
    // (The board's own copper report is read once per revision, whenever it is first asked for.)
    const items = v => [...v.features()].filter(f => f.key.owner.kind === "item");
    assert.deepEqual(items(view), items(fresh), "after a drag that ends where it started, the objects' features are a fresh snapshot's");
    assert.deepEqual([...view.bores()], [...fresh.bores()], "and the bores");
  } finally { globalThis.WaffleNavHost = host; WaffleKernelHost.provide("editor", prevEditor); U.reset(); }
}
// The kept steps: a change of the whole board (its outline) answers the readers one step behind it, and
// the next edit lets its rows go. Edits of a few objects each stay, to the step limit.
{
  const {project, doc} = board({}), tracks = [];
  for (let k = 0; k < 5000; k++) { const t = {id: "many" + k, kind: "track", layer: "Top", net: "S1", width: .1, points: [[k * .01, 40], [k * .01, 41]]}; tracks.push(t); doc.items.push(t); }
  U.reset(); J.touch(project); J.sync(project);
  const step = items => { if (items) for (const t of items) t.points = t.points.map(q => [q[0], q[1] + .5]); J.touch(project, items ? {doc, items} : undefined); J.sync(project); return G.readEditor(project, doc); };
  const first = G.readEditor(project, doc).revision;
  doc.outline = doc.outline.map((q, k) => k === 1 ? [q[0] + 1, q[1]] : q);
  const whole = step(null), second = whole.revision;
  assert.equal(whole.changes(first).kind, "incremental", "a change of the whole board names what it changed");
  assert.ok(whole.changes(first).owners.length > 5000);
  let view = step([tracks[0]]);
  assert.equal(view.changes(second).kind, "incremental");
  assert.equal(view.changes(first).kind, "cold", "its rows are not kept past the next edit");
  for (let k = 1; k < 20; k++) view = step([tracks[k]]);
  const items = since => view.changes(since).owners.filter(owner => owner.kind === "item").length;
  assert.equal(items(second), 20, "small edits are all kept");
  for (let k = 0; k < 3; k++) view = step(tracks.slice(0, 1500));
  assert.equal(view.changes(second).kind, "cold", "and go once the steps together hold most of the board");
  const third = view.revision; view = step([tracks[0]]);
  assert.equal(items(third), 1);
  U.reset();
}
// Shared live tracks, vias with tent and non-keepout polygons resolve without cloning or freezing live fields;
// pour-only advances reuse board metadata, and partial pour boardDamage matches unchanged regions directly.
{
  const {project, doc} = board({twoNets: true});
  const via = doc.items.find(i => i.kind === "via");
  via.tent = {top: true, bottom: false};
  const track = doc.items.find(i => i.kind === "track");
  P.apply(doc, new Map(), {project});
  P.live.reset(); U.reset(); J.touch(project); J.sync(project);
  const origClone = Waffle.clone;
  let clones = 0, clonedMeta = 0;
  Waffle.clone = v => { clones++; if (v && typeof v === "object" && (v.outline || v.stackup)) clonedMeta++; return origClone(v); };
  try {
    let view = G.readEditor(project, doc);
    clones = 0;
    const tv = view.owner({documentId: doc.id, instancePath: [], kind: "item", id: track.id}, true);
    const vv = view.owner({documentId: doc.id, instancePath: [], kind: "item", id: via.id}, true);
    assert.ok(tv.features.length > 0 && vv.bores.length > 0, "shared track and via resolve");
    assert.equal(clones, 0, "shared track and via with tent resolve without Waffle.clone");
    assert.ok(!Object.isFrozen(track.points[0]) && !Object.isFrozen(via.tent), "live item sub-objects stay unfrozen");
    // Read board copper at r0 before mutating pours so r0's copper report is populated.
    view.owner({documentId: doc.id, instancePath: [], kind: "board"}, true);
    const r0 = view.revision, prior = doc.pcbDrawing.pours;
    assert.ok(prior.length >= 2, "board has multiple pours for partial diff");
    doc.pcbDrawing.pours = [prior[0]];
    doc.sourcePourSignature = "updated-pour-sig";
    J.touch(project, {doc, pours: true}); J.sync(project);
    clonedMeta = 0;
    view = G.readEditor(project, doc);
    const ch = view.changes(r0);
    assert.equal(ch.kind, "incremental");
    assert.ok(ch.layers.length > 0 && ch.bounds.length > 0, "partial pour change reports damage");
    assert.equal(clonedMeta, 0, "pour-only advance and partial pour damage clone no board metadata");
    // Verify sourcePourSignature stayed in sync on pour-only advance (not stale).
    assert.equal(G.read({kind: "snapshot", project, root: doc, revision: view.revision}).layers.length, view.layers.length);
  } finally { Waffle.clone = origClone; U.reset(); }
}
// Blocker 4: in-place library def mutation with unresolved part/history must fall back to cold (no stale before-extent),
// and preview() must not leak into committed ExtentTable.
{
  const project = Waffle.project("LiveDefMutation"), doc = project.documents.find(d => d.kind === "pcb");
  const def = {id: "D1", name: "D1", kind: "component", footprint: {pads: [{id: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
  project.library.push(def);
  const part = {id: "p1", kind: "part", def: "D1", ref: "U1", x: 10, y: 10, angle: 0};
  const track = {id: "tr1", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]]};
  doc.items.push(part, track);
  U.reset(); J.touch(project); J.sync(project);
  let v0 = G.readEditor(project, doc);
  const r0 = v0.revision;
  // Do NOT resolve `part` before mutating `def` in place: `advance()` must fall back to cold!
  def.footprint.pads[0].x = 50;
  J.touch(project, {library: [def]}); J.sync(project);
  const v1 = G.readEditor(project, doc);
  assert.equal(v1.changes(r0).kind, "cold", "in-place def mutation with unresolved part falls back to cold instead of stale before-extent");
  // Resolve `part` via once=true, edit `track` without resolving it (unresolved row in history), then mutate `def`: must fall back to cold.
  v1.owner({documentId: doc.id, instancePath: [], kind: "item", id: part.id}, true);
  track.points = [[1, 0], [6, 0]];
  J.touch(project, {doc, items: [track]}); J.sync(project);
  const v2 = G.readEditor(project, doc), r2 = v2.revision;
  def.footprint.pads[0].x = 75;
  J.touch(project, {library: [def]}); J.sync(project);
  const v3 = G.readEditor(project, doc);
  assert.equal(v3.changes(r2).kind, "cold", "in-place def mutation with unresolved history row falls back to cold");
  // Resolve via once=true (populates ExtentTable), run many preview() calls, and verify preview does not corrupt or grow extents.
  const owner = {documentId: doc.id, instancePath: [], kind: "item", id: track.id};
  v3.owner(owner, true);
  for (let i = 0; i < 40; i++) {
    const pv = G.preview(v3, [{kind: "item", owner, value: {...track, points: [[i, 0], [i + 5, 0]]}}]);
    pv.owner(owner, true);
  }
  const afterPrev = G.readEditor(project, doc);
  assert.deepEqual(afterPrev.owner(owner, true).features.length, v3.owner(owner, true).features.length, "preview() leaves committed ExtentTable untouched");
  U.reset();
}
run(0, quick ? 80 : 300, 3, "small board");
run(0, quick ? 80 : 300, 8, "small board, two nets");
run(2500, quick ? 25 : 90, 5, "board of thousands");
console.log("PASS the board row of the editor's geometry equals a fresh snapshot after every edit");
