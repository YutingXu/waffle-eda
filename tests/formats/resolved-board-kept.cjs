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
  // The views read the live objects and keep what they resolved: none of it may freeze an object or a definition.
  const frozen = (v, depth = 0) => v !== null && typeof v === "object" && (Object.isFrozen(v) || depth < 8 && Object.values(v).some(x => frozen(x, depth + 1)));
  assert.ok(!doc.items.some(i => frozen(i)), label + ": no part of a live object is frozen");
  assert.ok(!project.library.some(d => frozen(d)), label + ": no part of a live definition is frozen");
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
// S3 #7: captureDefinitions must not reuse stale cloned def when definitionVersion returns null.
{
  const {project, doc} = board({});
  const def = {id: "d-null-ver", name: "NullVerPart", prefix: "R", footprint: {name: "FP_NV", shapes: [], pads: [
    {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top", angle: 0},
    {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, drill: 0, shape: "rect", layer: "Top", angle: 0}
  ]}};
  const part = {id: "p-null-ver", kind: "part", def: def.id, ref: "R99", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "VCC"}};
  project.library.push(def);
  doc.items.push(part);
  U.reset(); J.touch(project); J.sync(project);
  const prevJ = globalThis.WaffleJournal;
  globalThis.WaffleJournal = new Proxy({}, {get: (_, k) => k === "definitionVersion" ? () => null : J[k]});
  try {
    const v1 = G.readEditor(project, doc);
    const pad1Before = [...v1.features()].find(f => f.key.owner.kind === "item" && f.key.owner.id === part.id && f.key.layer === "Top");
    assert.ok(pad1Before);
    const wBefore = pad1Before.bounds[2] - pad1Before.bounds[0];
    // Mutate def pad width in place and bump library version while definitionVersion returns null.
    def.footprint.pads[0].w += 1.0;
    J.touch(project, {library: [def]}); J.sync(project);
    const v2 = G.readEditor(project, doc);
    const pad1After = [...v2.features()].find(f => f.key.owner.kind === "item" && f.key.owner.id === part.id && f.key.layer === "Top");
    const wAfter = pad1After.bounds[2] - pad1After.bounds[0];
    assert.ok(wAfter > wBefore + 0.5, "captureDefinitions re-clones def when definitionVersion is null (" + wBefore + " -> " + wAfter + ")");
  } finally {
    globalThis.WaffleJournal = prevJ;
    U.reset();
  }
}
// Live tracks, vias and definitions are read without a copy and without freezing them, and a change of the copper alone
// copies no board field and names the regions that went.
{
  const {project, doc} = board({twoNets: true}), via = doc.items.find(i => i.kind === "via"), track = doc.items.find(i => i.kind === "track");
  via.tent = {top: true, bottom: false}; track.maskExpansion = .1;
  P.apply(doc, new Map(), {project}); P.live.reset(); U.reset(); J.touch(project); J.sync(project);
  const {clone} = Waffle, copied = []; Waffle.clone = v => { copied.push(v); return clone(v); };
  try {
    let view = G.readEditor(project, doc);
    const key = id => ({documentId: doc.id, instancePath: [], kind: id ? "item" : "board", ...(id && {id})});
    copied.length = 0;
    assert.ok(view.owner(key(track.id), true).features.length > 1 && view.owner(key(via.id), true).bores.length > 0);
    assert.ok(copied.every(v => v !== track && v !== via), "a live object is not cloned");
    assert.ok(!Object.isFrozen(track.points[0]) && !Object.isFrozen(via.tent));
    view.owner(key(), true); // the board's copper before the change
    const since = view.revision, [kept, ...gone] = doc.pcbDrawing.pours; assert.ok(gone.length);
    doc.pcbDrawing.pours = [kept]; doc.sourcePourSignature = "changed"; J.touch(project, {doc, pours: true}); J.sync(project);
    copied.length = 0; view = G.readEditor(project, doc);
    const {kind, layers, bounds} = view.changes(since);
    assert.equal(kind, "incremental"); assert.ok(gone.every(r => layers.includes(r.layer)) && bounds.length >= 1, "the regions that went are damage");
    assert.ok(!copied.some(v => v.outline || v.stackup), "no board field is copied");
    assert.equal(JSON.stringify([...view.features()]), JSON.stringify([...G.read({kind: "snapshot", project, root: doc, revision: view.revision}).features()]));
  } finally { Waffle.clone = clone; U.reset(); }
}
// A definition edited in place: what was drawn before is the damage, also of a part that no view had resolved, now or
// when an older revision was read. Its pads' own outlines are not frozen, and a preview leaves the kept extents alone.
{
  const project = Waffle.project("Live definition"), doc = project.documents.find(d => d.kind === "pcb"), poly = [[-1, -1], [1, -1], [1, 1], [-1, 2]];
  const def = {id: "D1", name: "D1", kind: "component", footprint: {pads: [{number: "1", x: 0, y: 0, w: 2, h: 2, shape: "custom", poly, layer: "Top"}], shapes: []}}, pad = def.footprint.pads[0];
  const part = {id: "p1", kind: "part", def: "D1", ref: "U1", x: 10, y: 10, angle: 0}, track = {id: "tr1", kind: "track", layer: "Top", width: .2, points: [[0, 0], [5, 0]]};
  project.library.push(def); doc.items.push(part, track); U.reset(); J.touch(project); J.sync(project);
  const owner = id => ({documentId: doc.id, instancePath: [], kind: "item", id}), movePad = x => { pad.x = x; J.touch(project, {library: [def]}); J.sync(project); return G.readEditor(project, doc); };
  const xs = change => { assert.equal(change.kind, "incremental"); return change.bounds.map(b => Math.round((b[0] + b[2]) / 2)).sort((a, b) => a - b); };
  const first = G.readEditor(project, doc).revision, second = movePad(50);
  assert.deepEqual(xs(second.changes(first)), [10, 60], "never resolved before the edit");
  const {revision} = second;
  part.y = 12; J.touch(project, {doc, items: [part]}); J.sync(project); G.readEditor(project, doc);
  assert.deepEqual([...new Set(xs(movePad(75).changes(revision)))], [60, 85], "never resolved, from an older revision");
  const view = G.readEditor(project, doc), box = () => String(WaffleGeometryReceipts.ownerBounds(view, owner("tr1")));
  view.owner(owner("p1"), true); view.owner(owner("tr1"), true); const was = box();
  for (let i = 1; i < 40; i++) { const seen = G.preview(view, [{kind: "item", owner: owner("tr1"), value: {...track, points: [[i, 0], [i + 5, 0]]}}]); assert.equal(seen.owner(owner("tr1"), true).features[0].bounds[0], i - .1); }
  assert.equal(box(), was, "a preview keeps its extents apart");
  assert.ok(!Object.isFrozen(poly[0]) && !Object.isFrozen(poly)); U.reset();
  const B = WafflePackedBoard, path = JSON.stringify(track.points); B.packPoints(doc.items, {fresh: true, minPoints: 1}); J.touch(project); J.sync(project);
  const packed = doc.items.find(i => i.id === "tr1"); void packed.points; B.packPoints(doc.items, {minPoints: 1}); assert.ok(B.isPointsPacked(packed));
  const [line] = G.readEditor(project, doc).owner(owner("tr1")).features[0].ink.centerline;
  assert.ok(B.isPointsPacked(packed) && JSON.stringify([line.a, line.b]) === path, "a packed path is read where it lies"); U.reset();
  const alternate = {...def, footprints: [{name: "alt", pads: [], shapes: []}]}, placed = () => Waffle.placedDefinition(new Map([["D1", alternate]]), {def: "D1", footprintName: "alt"}, doc), before = placed();
  assert.equal(placed(), before); alternate.name = "renamed"; assert.equal(placed().name, "renamed", "a definition with another footprint follows an edit in place");
}
run(0, quick ? 80 : 300, 3, "small board");
run(0, quick ? 80 : 300, 8, "small board, two nets");
run(2500, quick ? 25 : 90, 5, "board of thousands");
console.log("PASS the board row of the editor's geometry equals a fresh snapshot after every edit");
