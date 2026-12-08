"use strict";
// Tallies kept by the change summary (WaffleEditSummary.tally, app/kernel/transactions/edit-summary.js)
// and the three readers that stopped reading the board after every edit: the routing layers
// (canvas.js), the layer bar's other layers (pcb-layer-bar.js), the component class names
// (component-classes.js) and the dimension sync (pcb-draw.js). Seeded random changes run through the real undo journal, undo and redo
// among them; after every step each kept answer must equal one worked out afresh from the board,
// and a step that cannot change an answer must not make its reader read the board.
// Run: node tests/checks/edit-tally.cjs [--quick]
const assert = require("node:assert/strict");
const B = require("./support/scope-board.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["geometry", "land-contours", "edit-summary", "pcb-pours", "canvas-input", "canvas", "pcb-layer-bar"]) require(appFile(m + ".js"));
const {rng, pick, defs, NETS} = B;
const U = WaffleUndoStore, E = WaffleEditSummary, CC = WaffleComponentClasses, quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const sorted = list => [...list].sort();

// A board with every kind of object, and its changes through the journal, one step at a time.
function setup(seed) {
  const r = rng(seed), S = B.board(r, B.narrow()), {doc, project} = S;
  let uid = 0;
  const id = p => p + "y" + (++uid), kinds = k => doc.items.filter(i => i.kind === k);
  doc.items.push({id: id("g"), kind: "graphic", layer: "Top Silk", width: .15, points: [[1, 1], [4, 1]]});
  // Two schematic sheets whose parts some board parts are linked to: a sheet is a class of its parts.
  const refs = new Map(kinds("part").map(p => [p, p.ref]));
  kinds("part").forEach((p, k) => { if (k % 3 === 0) p.link = "L" + (k % 5); });
  for (const [name, links] of [["Supply sheet", ["L0", "L1", "L2"]], ["Logic sheet", ["L3", "L4", "L8"]]]) {
    const sheet = Waffle.sheet("schematic", name);
    sheet.items.push(...links.map(l => ({id: id("s"), kind: "part", ref: "S" + l, def: kinds("part")[0]?.def, link: l, x: 0, y: 0})));
    project.documents.push(sheet);
  }
  U.reset(); U.touch(project); U.sync(project);
  const history = [], future = [], spare = [];
  const ops = [...B.operations(S, r),
    ["move via", () => { const v = pick(r, kinds("via")); if (!v) return undefined; v.x = r() * 60; v.y = r() * 40; }],
    ["track to an inner layer", () => { const t = pick(r, kinds("track")); t.layer = pick(r, ["Inner 1", "Inner 2", "Inner 5", "Top", "Bottom"]); }],
    ["via span", () => { const v = pick(r, kinds("via")); if (!v) return undefined; if (r() < .5) { v.fromLayer = "Top"; v.toLayer = pick(r, ["Inner 3", "Inner 4"]); } else { delete v.fromLayer; delete v.toLayer; } }],
    ["add mechanical graphic", () => { doc.items.push({id: id("m"), kind: "graphic", layer: pick(r, ["Mechanical 3", "Mechanical 7", "Top Paste", "Top Silk"]), width: .1, points: [[r() * 50, r() * 30], [r() * 50, r() * 30]]}); }],
    ["remove graphic", () => { const g = pick(r, kinds("graphic")); if (!g) return undefined; doc.items.splice(doc.items.indexOf(g), 1); }],
    ["graphic layer", () => { const g = pick(r, kinds("graphic")); if (!g) return undefined; g.layer = pick(r, ["Mechanical 3", "Bottom Silk", "Keepout", "Top"]); }],
    ["many", () => { for (let k = 0; k < 10; k++) { const t = pick(r, kinds("track")); t.net = pick(r, NETS); t.layer = pick(r, ["Top", "Bottom", "Inner 1"]); } }],
    ["move part", () => { const p = pick(r, kinds("part")); p.x += 1 + r(); p.angle = pick(r, [0, 90, 180, 270]); }],
    // The board's room is a class of the parts bound to it: by channel, by a list of parts, or by a class.
    ["bind the room", () => { const ps = kinds("part"), how = pick(r, ["channel", "members", "class", "none"]);
      doc.rooms = [{id: "room-a", name: "A", points: doc.rooms?.[0]?.points || [[0, 0], [30, 0], [30, 20], [0, 20]], layer: "Top",
        ...(how === "channel" ? {channel: "CH1"} : how === "members" ? {members: [pick(r, ps).id, pick(r, ps).id]} : how === "class" ? {componentClass: pick(r, ["Supplies", "Loads"])} : {})}]; }],
    ["give a part a channel, or take it away", () => { const p = pick(r, kinds("part")); if (r() < .5) p.channel = pick(r, ["CH1", "CH2"]); else delete p.channel; }],
    ["link a part into a channel", () => { const p = pick(r, kinds("part")); p.link = pick(r, ["L0", "L3"]) + pick(r, ["@CH1/U1", "@CH2", ""]); }],
    ["take a part away, or put one back", () => { const ps = kinds("part"); if (ps.length > 6 && r() < .5) { const p = pick(r, ps); spare.push(p); doc.items.splice(doc.items.indexOf(p), 1); } else if (spare.length) doc.items.push(spare.pop()); }],
    ["put a part in the room's place, or elsewhere", () => { const p = pick(r, kinds("part")); if (r() < .6) { p.x = 4 + r() * 22; p.y = 4 + r() * 12; } else { p.x = 40 + r() * 15; p.y = 25 + r() * 10; } }],
    ["part class a rule names", () => { const p = pick(r, kinds("part")); p.parameters = {...p.parameters, "Component Class": pick(r, ["Supplies", "Loads", "Supplies, Loads", ""])}; }],
    ["link a part to another sheet's part, or to none", () => { const p = pick(r, kinds("part")); p.link = pick(r, ["L0", "L3", "L8", "L9", ""]); }],
    ["take a part's designator away, or give it back", () => { const p = pick(r, kinds("part")); p.ref = p.ref ? "" : refs.get(p) || "Q" + (++uid); }],
    ["part parameter class", () => { const p = pick(r, kinds("part")); p.parameters = {...p.parameters, "Component Class": pick(r, ["Analog", "Power", "Analog, Fast"])}; }],
    ["outline", () => { doc.outline = [[0, 0], [60 + r(), 0], [60, 40], [0, 40]]; }],
    ["replace an object under its id", () => { const k = Math.floor(r() * doc.items.length), was = doc.items[k]; doc.items[k] = was.kind === "part" ? {...was, x: was.x + 1} : {...was, layer: pick(r, ["Top", "Bottom", "Inner 1", "Mechanical 3", was.layer])}; }],
    ["refill", () => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [{polygon: "p", net: "GND", layer: "Top", bounds: [0, 0, 1, 1], count: Math.floor(r() * 9), data: "x"}]}; }],
    ["library footprint layer", () => { const def = project.library.find(d => d.footprint?.pads?.length); if (!def) return undefined; def.footprint.pads[0].layer = pick(r, ["Top", "Bottom", "Multi", "Inner 6", "Top Paste"]); }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  // What a step changed, read from the board before and after: "outside" (anything but this board's
  // items and its copper), else "parts" (a part among the items), else "refill" (the copper alone), else "items".
  const outside = () => JSON.stringify({...project, documents: project.documents.map(d => ({...d, items: d === doc ? null : d.items, pcbDrawing: null}))});
  const itemsOf = () => new Map(doc.items.map(i => [i, JSON.stringify(i)]));
  function step() {
    const [name, apply] = pick(r, ops), before = U.mark(project), was = [outside(), itemsOf(), JSON.stringify(doc.pcbDrawing ?? null)], result = apply();
    if (result !== "jump") U.checkpoint(history, future, before, name);
    U.record(project);
    const now = [outside(), itemsOf(), JSON.stringify(doc.pcbDrawing ?? null)], changed = [];
    for (const [i, text] of now[1]) if (was[1].get(i) !== text) changed.push(i);
    for (const i of was[1].keys()) if (!now[1].has(i)) changed.push(i);
    // "same": the bytes did not change. The journal may still have recorded something (a container
    // replaced by an equal one), so nothing is claimed about such a step.
    const kind = now[0] !== was[0] ? "outside" : changed.some(i => i.kind === "part") ? "parts" : changed.length ? "items" : now[2] !== was[2] ? "refill" : "same";
    // classes: a part came or went, or the fields a part's automatic classes are read from changed.
    const brings = t => { const p = t && JSON.parse(t); return p?.kind === "part" ? JSON.stringify([p.link, p.def, p.parameters, !!p.ref, p.channel]) : ""; };
    const classes = changed.some(i => brings(was[1].get(i)) !== brings(now[1].get(i)));
    return {name, kind, classes};
  }
  return {S, doc, project, r, step, env: {defs, project}};
}
const fresh = (doc, keys) => { const m = new Map(), add = k => m.set(k, (m.get(k) || 0) + 1); for (const i of doc.items) keys(i, doc, defs, add); return m; };
const plain = m => sorted([...m].map(([k, n]) => k + "=" + n));

test("a tally kept from edit to edit equals one counted afresh, for a reader at every step and one behind", () => {
  const keys = (i, d, f, add) => { add("kind:" + i.kind); add("layer:" + (i.layer || "")); if (i.kind === "part") add("def:" + i.def); else add("net:" + (i.net || "")); };
  let rebuilt = 0, kept = 0, moved = 0;
  for (let seed = 1; seed <= (quick ? 3 : 10); seed++) {
    const T = setup(seed), {doc, env} = T;
    // These keys read the object alone: nothing outside the items changes them.
    const every = E.tally({keys, outside: () => false}), behind = E.tally({keys, outside: () => false}), cautious = E.tally({keys});
    let version = every.read(doc, env).version, names = sorted(fresh(doc, keys).keys()).join();
    behind.read(doc, env); cautious.read(doc, env);
    for (let k = 1; k <= (quick ? 120 : 300); k++) {
      const {name} = T.step(), want = fresh(doc, keys), label = "seed " + seed + " step " + k + " (" + name + ")";
      const before = E.stats().tallies, state = every.read(doc, env);
      assert.deepEqual(plain(state.counts), plain(want), label);
      assert.ok(state.kept, label + ": kept");
      assert.equal(E.stats().tallies, before, label + ": the board was not read again");
      // The version moves exactly when a key enters or leaves.
      const now = sorted(want.keys()).join();
      assert.equal(state.version !== version, now !== names, label + ": version");
      if (now !== names) moved++;
      version = state.version; names = now; kept++;
      if (k % 3 === 0) assert.deepEqual(plain(behind.read(doc, env).counts), plain(want), label + ": a reader three steps behind");
      // By default any change outside the items makes the tally count again.
      const c0 = E.stats().tallies, careful = cautious.read(doc, env);
      assert.deepEqual(plain(careful.counts), plain(want), label + ": the cautious tally");
      rebuilt += E.stats().tallies - c0;
    }
    // An edit that is not recorded yet: the journal cannot say, so the board is read, and read again.
    doc.items[0].layer = "Bottom"; U.touch(T.project);
    const loose = every.read(doc, env);
    assert.equal(loose.kept, false); assert.deepEqual(plain(loose.counts), plain(fresh(doc, keys)));
    U.sync(T.project);
    assert.ok(every.read(doc, env).kept);
  }
  // A list of thousands, where objects come and go: the tally still follows without counting again.
  {
    const project = Waffle.project("Large"), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
    doc.kind = "pcb"; doc.items = Array.from({length: 3000}, (_, k) => ({id: "v" + k, kind: "via", x: k % 60, y: Math.floor(k / 60), net: "N" + k % 9, layer: "Multi"}));
    U.reset(); U.touch(project); U.sync(project);
    const env = {defs, project}, T = E.tally({keys, outside: () => false}), record = () => { U.touch(project); U.sync(project); };
    T.read(doc, env);
    const counted = E.stats().tallies, extra = [];
    for (let k = 0; k < 40; k++) {
      if (k % 4 === 0) { const t = {id: "t" + k, kind: "track", net: "T" + k, layer: k % 8 ? "Top" : "Inner " + k, width: .2, points: [[0, 0], [1, 1]]}; extra.push(t); doc.items.splice(k % 8 ? doc.items.length : 100 + k, 0, t); }
      else if (k % 4 === 1) doc.items[k * 50].net = "M" + k;
      else if (k % 4 === 2) doc.items.splice(doc.items.indexOf(extra[extra.length - 1]), 1);
      else doc.items = doc.items.filter(i => i.id !== "v" + k);
      record();
      const state = T.read(doc, env);
      assert.deepEqual(plain(state.counts), plain(fresh(doc, keys)), "large list, step " + k);
      assert.ok(state.kept);
    }
    assert.equal(E.stats().tallies, counted, "3,000 objects were never counted again");
  }
  assert.ok(kept > 300 && moved > 20 && rebuilt > 10, JSON.stringify({kept, moved, rebuilt}));
  console.log("  " + kept + " steps, the key set changed in " + moved + "; the cautious tally counted again " + rebuilt + " times");
});

// A board whose parts read their definitions: a library of footprints on many layers, mirrors read with
// the definition they mirror, many parts of each definition, and changes to the library and the board
// through the journal, declared or compared, undo and redo among them.
function libraryBoard(seed, size) {
  const r = rng(seed), project = Waffle.project("Library " + seed), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
  const LAYERS = ["Top", "Bottom", "Inner 1", "Inner 2", "Inner 3", "Top Paste", "Bottom Silk", "Mechanical 2", "Mechanical 9", "Keepout"];
  let uid = 0;
  const shapes = () => r() < .3 ? [] : [{kind: "line", layer: pick(r, LAYERS), width: .1, points: [[0, 0], [1, 1]]}];
  const footprint = () => ({name: "FP" + (++uid), shapes: shapes(),
    pads: Array.from({length: 1 + Math.floor(r() * 3)}, (_, k) => ({number: String(k + 1), layer: pick(r, LAYERS), x: k, y: 0, w: .5, h: .5, shape: "rect"}))});
  const definition = () => ({id: "d" + (++uid), name: "D" + uid, prefix: "U", footprint: footprint()});
  doc.kind = "pcb"; doc.items = [];
  project.library = Array.from({length: 30}, definition);
  for (let k = 0; k < 6; k++) { const m = definition(); m.mirrorOf = pick(r, project.library).id; project.library.push(m); }
  const part = () => ({id: "p" + (++uid), kind: "part", def: pick(r, project.library).id, ref: "U" + uid, x: r() * 60, y: r() * 40, angle: 0});
  for (let k = 0; k < Math.max(24, size >> 3); k++) doc.items.push(part());
  const other = () => r() < .5 ? {id: "t" + (++uid), kind: "track", net: "", layer: pick(r, LAYERS.slice(0, 5)), width: .2, points: [[0, 0], [1, 1]]} :
    {id: "v" + (++uid), kind: "via", net: "", layer: "Multi", x: r() * 60, y: r() * 40, diameter: .6, drill: .3};
  while (doc.items.length < size) doc.items.push(other());
  U.reset(); U.touch(project); U.sync(project);
  const parts = () => doc.items.filter(i => i.kind === "part"), history = [], future = [];
  let taken = null;
  const ops = [
    ["a definition's pad layer", () => { const d = pick(r, project.library); if (!d.footprint?.pads?.length) return undefined; pick(r, d.footprint.pads).layer = pick(r, LAYERS); return [{library: [d]}]; }],
    ["a definition's drawing", () => { const d = pick(r, project.library); if (!d.footprint) return undefined; d.footprint.shapes = shapes(); return [{library: [d]}]; }],
    ["a definition replaced under its id", () => { const k = Math.floor(r() * project.library.length), old = project.library[k];
      project.library[k] = {...JSON.parse(JSON.stringify(old)), footprint: footprint()}; return [{library: [old, project.library[k]]}]; }],
    ["a definition loses its footprint, or gains one", () => { const d = pick(r, project.library); if (d.footprint) delete d.footprint; else d.footprint = footprint(); return [{library: [d]}]; }],
    ["a definition's id", () => { const d = pick(r, project.library); d.id = "d" + (++uid); return [{library: [d]}]; }],
    ["a definition added", () => { const d = definition(); if (r() < .5) { const p = pick(r, parts()); if (p) d.id = p.def + "-again"; } if (r() < .6) d.parameters = {"Component Class": pick(r, ["Power", "Added"])}; project.library.push(d); return [{library: [d]}]; }],
    ["a definition replaced under its id, with another class", () => { const k = Math.floor(r() * project.library.length), old = project.library[k], next = JSON.parse(JSON.stringify(old));
      next.parameters = {...next.parameters, "Component Class": pick(r, ["Power", "Replaced", ""])}; project.library[k] = next; return [{library: [old, next]}]; }],
    ["a definition removed", () => { if (project.library.length < 12) return undefined; const d = pick(r, project.library); project.library.splice(project.library.indexOf(d), 1); return [{library: [d]}]; }],
    ["a mirror reads another definition", () => { const m = pick(r, project.library.filter(d => d.mirrorOf)); if (!m) return undefined; m.mirrorOf = pick(r, project.library).id; return [{library: [m]}]; }],
    ["a definition becomes a mirror", () => { const d = pick(r, project.library); d.mirrorOf = pick(r, project.library).id; return [{library: [d]}]; }],
    // A definition's classes (component-classes.js reads them for its parts), and another parameter of it.
    ["a definition's class", () => { const d = pick(r, project.library); d.parameters = {...d.parameters, "Component Class": pick(r, ["Power", "Analog", "", "Power, Fast"])}; return [{library: [d]}]; }],
    ["a definition's value", () => { const d = pick(r, project.library); d.parameters = {...d.parameters, Value: "v" + (++uid)}; return [{library: [d]}]; }],
    ["a definition's lifecycle", () => { const d = pick(r, project.library); d.state = pick(r, ["draft", "review", "released"]); return [{library: [d]}]; }],
    ["a part takes another definition", () => { const p = pick(r, parts()); p.def = taken = r() < .1 ? p.def + "-again" : pick(r, project.library).id; return [{doc, items: [p]}]; }],
    ["the definition a part took last gets a class", () => { const d = project.library.find(x => x.id === taken); if (!d) return undefined; d.parameters = {...d.parameters, "Component Class": pick(r, ["Taken", "Power", ""])}; return [{library: [d]}]; }],
    ["a part and a definition", () => { const p = pick(r, parts()), d = pick(r, project.library); p.def = d.id; if (d.footprint) d.footprint.shapes = shapes(); return [{doc, items: [p]}, {library: [d]}]; }],
    ["a part added", () => { const p = part(); doc.items.push(p); return [{doc, items: [p]}]; }],
    ["a part removed", () => { const p = pick(r, parts()); if (!p || parts().length < 12) return undefined; doc.items.splice(doc.items.indexOf(p), 1); return [{doc, items: [p]}]; }],
    ["a track to another layer", () => { const t = pick(r, doc.items.filter(i => i.kind === "track")); if (!t) return undefined; t.layer = pick(r, LAYERS); return [{doc, items: [t]}]; }],
    ["two definitions and a track", () => { const a = pick(r, project.library), b = pick(r, project.library), t = pick(r, doc.items.filter(i => i.kind === "track"));
      for (const d of [a, b]) if (d.footprint?.pads?.length) d.footprint.pads[0].layer = pick(r, LAYERS); if (t) t.layer = pick(r, LAYERS); return [{library: [a, b]}, {doc, items: t ? [t] : []}]; }],
    // A key of the project set: the journal has a gap there, and cannot name what changed the library.
    ["a key of the project", () => { if (r() > .3) return undefined; project.memo = "m" + (++uid); return "whole"; }],
    ["the library list replaced by a copy", () => { project.library = project.library.slice(); return "whole"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1 - Math.floor(r() * Math.min(3, history.length)))); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  function step() {
    for (;;) {
      const [name, apply] = pick(r, ops), before = U.mark(project), floor = U.documentVersions(doc, project).floor, hint = apply();
      if (hint === undefined) continue;
      if (hint !== "jump") U.checkpoint(history, future, before, name);
      // Declared as the editor declares it, or compared whole: the journal records the same either way.
      if (hint === "jump" || hint === "whole" || r() < .4) U.record(project); else U.record(project, hint);
      return {name, gap: U.documentVersions(doc, project).floor !== floor};
    }
  }
  return {doc, project, step, defs: () => new Map(project.library.map(d => [d.id, d]))};
}

test("a tally of what parts read from their definitions follows library changes by the parts of the definitions they change", () => {
  // Keys a part reads from its definition and from the one a mirror is read with.
  const keys = (i, d, defs, add) => {
    add("kind:" + i.kind); if (i.layer) add("layer:" + i.layer);
    if (i.kind !== "part") return;
    const def = defs.get(i.def);
    if (!def) { add("no definition"); return; }
    for (const p of def.footprint?.pads || []) add("pad:" + p.layer);
    const from = def.mirrorOf != null ? defs.get(def.mirrorOf) : null;
    if (from) for (const s of from.footprint?.shapes || []) add("mirrored:" + s.layer);
  };
  const C = WaffleCanvas, LB = WafflePCBLayerBar, rooms = WaffleRooms.list;
  // (component-classes.js reads the rooms once each time it works the classes out.)
  let roomReads = 0, classesKept = 0;
  WaffleRooms = {...WaffleRooms, list: doc => { roomReads++; return rooms(doc); }};
  // The classes each part's definition names, by part, and by definition: a step that changes none of them
  // leaves the class names as they were worked out.
  const classesOf = (doc, project) => { const byId = new Map(project.library.map(d => [d.id, d])), text = d => JSON.stringify(d?.parameters?.["Component Class"] ?? null);
    return JSON.stringify([doc.items.filter(i => i.kind === "part").map(p => p.id + ":" + text(byId.get(p.def))), project.library.map(d => d.id + ":" + text(d)).sort()]); };
  let followed = 0, gaps = 0, moved = 0;
  for (const [seeds, size, steps] of [[[101, 102, 103], 160, quick ? 120 : 300], [[104], 3000, quick ? 60 : 150]]) for (const seed of quick ? seeds.slice(0, 1) : seeds) {
    const T = libraryBoard(seed, size), {doc, project} = T;
    let defs = T.defs(), rev = 0, behindGap = false;
    const host = {doc: () => doc, defs: () => defs, revision: () => rev, project: () => project};
    const others = () => { const names = new Set(["Silk", "Multi", "Mechanical", "Keepout"]), other = l => l && WafflePCBAppearance.index(l) < 0;
      for (const i of doc.items) { if (other(i.layer)) names.add(i.layer); if (i.kind === "part") { const fp = defs.get(i.def)?.footprint; for (const x of [...fp?.shapes || [], ...fp?.pads || []]) if (other(x.layer)) names.add(x.layer); } }
      return sorted(names); };
    const every = E.tally({keys, outside: () => false, definitions: true}), behind = E.tally({keys, outside: () => false, definitions: true});
    let version = every.read(doc, {defs, project}).version, names = sorted(fresh(doc, (i, d, f, add) => keys(i, d, defs, add)).keys()).join();
    behind.read(doc, {defs, project}); C.routingLayers(doc, defs, {project}); LB.otherLayers(host); CC.names(doc, project);
    for (let k = 1; k <= steps; k++) {
      const classesBefore = classesOf(doc, project), {name, gap} = T.step(), label = "seed " + seed + " (" + size + " objects) step " + k + " (" + name + ")";
      // The editor's own index of the library is made again after a library change (editor.js syncDefinitionIndex).
      defs = T.defs(); rev++;
      const env = {defs, project}, want = fresh(doc, (i, d, f, add) => keys(i, d, defs, add)), before = E.stats().tallies;
      const state = every.read(doc, env);
      assert.deepEqual(plain(state.counts), plain(want), label);
      if (!gap) assert.equal(E.stats().tallies, before, label + ": the board was not counted again");
      // (A reader behind counts again after a gap anywhere in its steps.)
      behindGap ||= gap;
      if (k % 3 === 0) {
        const b0 = E.stats().tallies;
        assert.deepEqual(plain(behind.read(doc, env).counts), plain(want), label + ": a reader three steps behind");
        if (!behindGap) assert.equal(E.stats().tallies, b0, label + ": the reader behind did not count the board");
        behindGap = false;
      }
      const t0 = E.stats().tallies;
      assert.deepEqual(C.routingLayers(doc, defs, {project}), C.routingLayers(doc, defs), label + ": routing layers");
      assert.deepEqual(sorted(LB.otherLayers(host)), others(), label + ": other layers");
      const reads = roomReads, classNames = CC.names(doc, project), worked = roomReads - reads, afresh = CC.map(doc, project, {order: false});
      assert.deepEqual(classNames, [...afresh.keys()], label + ": class names");
      const members = m => [...m].map(([n, refs]) => n + ": " + sorted(refs).join(" "));
      assert.deepEqual(members(CC.map(doc, project)), members(afresh), label + ": class members");
      if (!gap && classesOf(doc, project) === classesBefore) { assert.equal(worked, 0, label + ": the classes were not worked out again"); classesKept++; }
      const now = sorted(want.keys()).join();
      // (A tally counted again has a new version whatever it counted.)
      if (!gap) assert.equal(state.version !== version, now !== names, label + ": version");
      else if (now !== names) assert.notEqual(state.version, version, label + ": version");
      if (now !== names) moved++;
      version = state.version; names = now;
      // Only a gap in the journal (a key of the project, or a step across one) has the board counted again.
      if (gap) gaps++;
      else { assert.equal(E.stats().tallies, t0, label + ": the layers were not counted again"); assert.ok(state.kept, label + ": kept"); followed++; }
    }
  }
  assert.ok(followed > (quick ? 150 : 900) && gaps > (quick ? 0 : 5) && moved > (quick ? 20 : 80), JSON.stringify({followed, gaps, moved}));
  // Named: a part takes a definition no part read before, both naming no class; the classes stand. Then that
  // definition is given a class: the part is in it.
  {
    const {doc, project} = libraryBoard(105, 160), record = hint => U.record(project, hint);
    for (const d of project.library) delete d.parameters;
    record([{library: project.library}]);
    const used = new Set(doc.items.filter(i => i.kind === "part").map(p => p.def)), fresh = project.library.find(d => !used.has(d.id)), part = doc.items.find(i => i.kind === "part");
    CC.names(doc, project);
    part.def = fresh.id; record([{doc, items: [part]}]);
    assert.deepEqual(CC.names(doc, project), [...CC.map(doc, project, {order: false}).keys()]);
    fresh.parameters = {"Component Class": "Newly read"}; record([{library: [fresh]}]);
    assert.ok(CC.names(doc, project).includes("Newly read"), "a definition a part took since is followed");
  }
  WaffleRooms = {...WaffleRooms, list: rooms};
  assert.ok(classesKept > (quick ? 80 : 400), "classes kept " + classesKept);
  console.log("  followed " + followed + " steps without counting the board, " + gaps + " gaps; the key set changed in " + moved + "; class names kept " + classesKept + " times");
});

test("an index kept from edit to edit lists the objects under each key as one read afresh, in the list's order", () => {
  // The objects under their link, their net and their kind: one key, several, or none for an object.
  const keys = (i, d, f, add) => { if (i.link) add("link:" + String(i.link).split("@")[0]); if (i.kind !== "part" && i.kind !== "track") add("net:" + (i.net || "")); if (i.kind === "via") add("net:" + (i.net || "")); };
  const fresh = doc => { const m = new Map(); for (const i of doc.items) keys(i, doc, defs, k => { const l = m.get(k) || []; if (!m.has(k)) m.set(k, l); if (!l.includes(i)) l.push(i); }); return m; };
  const same = (state, doc, label) => { const want = fresh(doc);
    for (const [k, list] of want) { const got = state.get(k); assert.equal(got.length, list.length, label + ": " + k + " count"); list.forEach((i, n) => assert.equal(got[n], i, label + ": " + k + " #" + n)); }
    for (const k of state.lists.keys()) assert.ok(want.has(k), label + ": no list under " + k);
    assert.equal(state.get("net:never").length, 0); };
  let kept = 0, read = 0;
  for (let seed = 61; seed <= (quick ? 63 : 70); seed++) {
    const T = setup(seed), {doc, env} = T;
    const every = E.index({keys, outside: () => false}), behind = E.index({keys, outside: () => false}), cautious = E.index({keys});
    every.read(doc, env); behind.read(doc, env); cautious.read(doc, env);
    for (let k = 1; k <= (quick ? 120 : 300); k++) {
      const {name} = T.step(), label = "seed " + seed + " step " + k + " (" + name + ")";
      const before = E.stats().indexes, state = every.read(doc, env);
      same(state, doc, label);
      assert.ok(state.kept, label + ": kept");
      assert.equal(E.stats().indexes, before, label + ": the list was not read again"); kept++;
      if (k % 3 === 0) same(behind.read(doc, env), doc, label + ": a reader three steps behind");
      const c0 = E.stats().indexes; same(cautious.read(doc, env), doc, label + ": the cautious index"); read += E.stats().indexes - c0;
    }
    doc.items[0].net = "LOOSE"; U.touch(T.project);
    const loose = every.read(doc, env);
    assert.equal(loose.kept, false); same(loose, doc, "an edit not recorded yet");
    U.sync(T.project);
    assert.ok(every.read(doc, env).kept);
  }
  // A list of thousands: objects arrive in the middle, leave, are replaced under their id, change their id and their key.
  {
    const project = Waffle.project("Large"), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
    doc.kind = "pcb"; doc.items = Array.from({length: 3000}, (_, k) => ({id: "v" + k, kind: "via", x: k % 60, y: Math.floor(k / 60), net: "N" + k % 9, layer: "Multi", ...(k % 7 ? {} : {link: "L" + k % 5})}));
    U.reset(); U.touch(project); U.sync(project);
    const env = {defs, project}, X = E.index({keys, outside: () => false}), record = () => { U.touch(project); U.sync(project); };
    X.read(doc, env);
    const counted = E.stats().indexes, r = rng(77);
    for (let k = 0; k < 120; k++) {
      const n = k % 6, at = Math.floor(r() * doc.items.length), v = doc.items[at];
      if (n === 0) doc.items.splice(at, 0, {id: "a" + k, kind: "via", x: 1, y: 1, net: "N" + k % 9, layer: "Multi", link: "L" + k % 5});
      else if (n === 1) v.net = "M" + k % 4;
      else if (n === 2) doc.items.splice(at, 1);
      else if (n === 3) doc.items[at] = {...v, link: "L" + k % 3};
      else if (n === 4) v.id = "renamed" + k;
      else { if (v.link) delete v.link; else v.link = "L" + k % 5 + "@CH" + k; }
      record();
      const state = X.read(doc, env);
      same(state, doc, "large list, step " + k);
      assert.ok(state.kept, "large list, step " + k + ": kept");
    }
    // An object replaced under its id is followed like any other change: the list is never read again.
    assert.equal(E.stats().indexes, counted, "3,000 objects were not read again");
    // Two objects under one id: the journal cannot tell them apart, so the list is read, and read again.
    doc.items.push({...doc.items[5], x: 99}); record();
    const twins = X.read(doc, env);
    same(twins, doc, "twins"); assert.equal(twins.kept, false, "twins are not kept");
    doc.items.pop(); record();
    same(X.read(doc, env), doc, "twins gone"); assert.ok(X.read(doc, env).kept);
  }
  assert.ok(kept > 300 && read > 10, JSON.stringify({kept, read}));
  console.log("  " + kept + " steps; the cautious index read the list again " + read + " times");
});

test("routing layers, other layers and class names are kept from edit to edit and equal a fresh reading", () => {
  const C = WaffleCanvas, LB = WafflePCBLayerBar, rooms = WaffleRooms.list;
  let roomReads = 0;
  // (component-classes.js reads the rooms once each time it works the classes out.)
  WaffleRooms = {...WaffleRooms, list: doc => { roomReads++; return rooms(doc); }};
  const told = {items: 0, parts: 0, outside: 0, refill: 0, same: 0, moved: 0, sameList: 0};
  for (let seed = 21; seed <= (quick ? 23 : 28); seed++) {
    const T = setup(seed), {doc, project} = T;
    let rev = 0;
    const host = {doc: () => doc, defs: () => defs, revision: () => rev, project: () => project};
    const others = () => { const names = new Set(["Silk", "Multi", "Mechanical", "Keepout"]), other = l => l && WafflePCBAppearance.index(l) < 0;
      for (const i of doc.items) { if (other(i.layer)) names.add(i.layer); if (i.kind === "part") { const fp = defs.get(i.def)?.footprint; for (const x of [...fp?.shapes || [], ...fp?.pads || []]) if (other(x.layer)) names.add(x.layer); } }
      return sorted(names); };
    let lastLayers = C.routingLayers(doc, defs, {project});
    LB.otherLayers(host); CC.names(doc, project);
    for (let k = 1; k <= (quick ? 100 : 250); k++) {
      const {name, kind, classes} = T.step(), label = "seed " + seed + " step " + k + " (" + name + ")";
      rev++; told[kind]++;
      const tallies = E.stats().tallies, reads = roomReads;
      const layers = C.routingLayers(doc, defs, {project}), other = LB.otherLayers(host), names = CC.names(doc, project);
      const counted = E.stats().tallies - tallies, worked = roomReads - reads;
      assert.deepEqual(layers, C.routingLayers(doc, defs), label + ": routing layers");
      assert.deepEqual(sorted(other), others(), label + ": other layers");
      // (An option makes component-classes.js work the classes out afresh.)
      const members = m => [...m].map(([name, refs]) => name + ": " + sorted(refs).join(" ")), afresh = CC.map(doc, project, {order: false});
      assert.deepEqual(names, [...afresh.keys()], label + ": class names");
      // Items changed, with or without a refill: nobody reads the board. Parts changed: only the classes do.
      if (kind === "items" || kind === "refill") assert.deepEqual([counted, worked], [0, 0], label + ": no reader read the board");
      if (kind === "parts") assert.equal(counted, 0, label + ": the layer tallies followed the parts");
      // A part that brings the same classes as before (it moved, it turned) leaves the names alone.
      if (kind === "parts" && !classes) { assert.equal(worked, 0, label + ": the classes were not worked out again"); told.moved++; }
      // The same list while the board uses the same layers: a reader compares it by identity.
      if (kind !== "outside" && layers.join() === lastLayers.join()) { assert.equal(layers, lastLayers, label + ": the same list of layers"); told.sameList++; }
      lastLayers = layers;
      assert.deepEqual(members(CC.map(doc, project)), members(afresh), label + ": class members");
    }
  }
  // Named cases, with the answer written out.
  {
    const T = setup(40), {doc, project} = T, record = () => { U.touch(project); U.sync(project); };
    const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part");
    const layers = () => C.routingLayers(doc, defs, {project}), names = () => CC.names(doc, project);
    for (const i of doc.items) if (i.layer === "Inner 4" || i.toLayer === "Inner 4" || i.fromLayer === "Inner 4") i.layer = "Top";
    delete via.fromLayer; delete via.toLayer; record();
    assert.ok(!layers().includes("Inner 4"));
    via.fromLayer = "Top"; via.toLayer = "Inner 4"; record();
    assert.ok(layers().includes("Inner 4"), "a via's span counts as layers in use");
    delete via.fromLayer; delete via.toLayer; record();
    assert.ok(!layers().includes("Inner 4"), "and no longer once the last object on a layer has left it");
    // A class that appears through a field of the board, with no item changed.
    const before = names();
    assert.ok(!before.includes("Hand made"));
    doc.componentClasses = {...doc.componentClasses, "Hand made": [part.ref]}; record();
    assert.ok(names().includes("Hand made"), "a new user class is seen");
    doc.componentClasses["Hand made too"] = [part.ref]; record();
    assert.ok(names().includes("Hand made too"), "also when the field is changed in place");
    // The members follow a designator; on a board without rooms a part that only moves leaves the kept map alone.
    {
      const lone = setup(41), d = lone.doc, p = lone.project, rec = () => { U.touch(p); U.sync(p); };
      delete d.rooms; rec();
      const q = d.items.find(i => i.kind === "part" && i.ref);
      d.componentClasses = {...d.componentClasses}; q.parameters = {...q.parameters, "Component Class": "Kept"}; rec();
      const first = CC.map(d, p);
      assert.ok(first.get("Kept").has(q.ref));
      q.x += 3; q.angle = 90; rec();
      assert.equal(CC.map(d, p), first, "a moved part: the same map");
      const old = q.ref; q.ref = "ZZ99"; rec();
      const next = CC.map(d, p);
      assert.ok(next.get("Kept").has("ZZ99") && !next.get("Kept").has(old), "a new designator is in the class, the old one is not");
      d.items.find(i => i.kind === "via").x += 1; rec();
      assert.equal(CC.map(d, p), next, "a moved via: the same map");
    }
    // The list handed out is the caller's own.
    const mine = names(); mine.length = 0; mine.push("scribble");
    via.x += 1; record();
    assert.ok(names().includes("Hand made") && !names().includes("scribble"));
  }
  WaffleRooms = {...WaffleRooms, list: rooms};
  assert.ok(told.items > 60 && told.parts > 40 && told.outside > 20 && told.refill > 2 && told.moved > 20 && told.sameList > 100, JSON.stringify(told));
  console.log("  steps by kind: " + JSON.stringify(told));
});

test("a board without an associative dimension is not read to sync them; one with them syncs only the dimensions an edit can move, as a full sync does", () => {
  for (const m of ["lazy", "pcb-text-rich", "pcb-text", "board-shape-editing", "polygon-pour", "keymap", "router", "autorouter", "pcb-edit", "zip", "kicad-export", "fab-outputs", "pcb-draw"]) require(appFile(m + ".js"));
  const D = WafflePCBDraw, T = setup(51), {doc, project} = T, env = {project};
  // How often syncDimensions goes through the item list.
  const reads = fn => { let n = 0; const items = doc.items; Object.defineProperty(items, "filter", {configurable: true, value(...a) { n++; return Array.prototype.filter.apply(this, a); }}); try { fn(); } finally { delete items.filter; } return n; };
  const record = () => { U.touch(project); U.sync(project); };
  assert.equal(D.syncDimensions(doc, env), 0);
  for (let k = 0; k < 60; k++) { T.step(); assert.equal(reads(() => assert.equal(D.syncDimensions(doc, env), 0)), 0, "step " + k + ": the board was not read"); }
  // A dimension between two vias: from then on it is synced, exactly as without the summary.
  const [a, b] = doc.items.filter(i => i.kind === "via");
  const dim = D.dimensionItem("linear", [[a.x, a.y], [b.x, b.y]], {offset: -3, refs: [{id: a.id}, {id: b.id}]});
  dim.id = "dim-1"; doc.items.push(dim); record();
  const plainly = () => { const copy = JSON.parse(JSON.stringify(doc)); return [D.syncDimensions(copy), JSON.stringify(copy.items)]; };
  let full = 0;
  for (let k = 0; k < 6; k++) {
    a.x += 1.5; b.y -= .5; record();
    const want = plainly();
    let got;
    full += reads(() => { got = D.syncDimensions(doc, env); });
    assert.deepEqual([got, JSON.stringify(doc.items)], want, "move " + k);
    record();
  }
  assert.equal(full, 1, "the board is read once, by the first sync with a dimension on it");
  // More dimensions: on a track's vertex and between a via and a third, then random edits of the board (its objects
  // replaced, removed, put back, undone and redone), moves of what the dimensions stand on, and of a dimension whole.
  const vias = doc.items.filter(i => i.kind === "via"), c = vias[2] || b, t = doc.items.find(i => i.kind === "track");
  const dim2 = D.dimensionItem("aligned", [t.points[0], [c.x, c.y]], {offset: 2, refs: [{id: t.id, vertex: 0, at: t.points[0].slice()}, {id: c.id}]});
  dim2.id = "dim-2"; doc.items.push(dim2); record();
  D.syncDimensions(doc, env); record();
  const r = (seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647)(7);
  full = 0;
  for (let k = 0; k < 120; k++) {
    const live = () => doc.items.filter(i => i.dimension);
    const roll = r();
    if (roll < .35) T.step();
    else if (roll < .55) { const v = [a, b, c][Math.floor(r() * 3)]; if (doc.items.includes(v)) { v.x += r() - .5; v.y += r() - .5; } }
    else if (roll < .7) { if (doc.items.includes(t)) t.points = t.points.map((p, n) => n ? p : [p[0] + r() - .5, p[1] + r() - .5]); }
    else if (roll < .8) { const d = live()[Math.floor(r() * live().length)]; if (d) d.points = d.points.map(p => [p[0] + .7, p[1] - .3]); }
    else { const v = vias[Math.floor(r() * vias.length)]; if (doc.items.includes(v)) v.x += .1; }
    record();
    const want = plainly();
    let got;
    full += reads(() => { got = D.syncDimensions(doc, env); });
    assert.deepEqual([got, JSON.stringify(doc.items)], want, "random step " + k);
    record();
  }
  console.log("  dimension syncs that read the board: " + full + " of 120"); assert.ok(full <= 3, "the summary names the dimensions to sync (" + full + " syncs read the board)");
  for (const d of doc.items.filter(i => i.dimension)) doc.items.splice(doc.items.indexOf(d), 1);
  record();
  assert.equal(reads(() => assert.equal(D.syncDimensions(doc, env), 0)), 0, "and not once it is gone");
});

test("a board's stored rules stay compiled across edits that change nothing the compile read, and answer as a fresh compile", () => {
  const R = WaffleRules, K = R.kit;
  // Compiled afresh, by the same path: where the journal cannot say where it is, nothing is kept.
  const afresh = (doc, o) => { const E = globalThis.WaffleEditSummary; globalThis.WaffleEditSummary = {...E, cursor: () => null}; try { return R.compiled(doc, o); } finally { globalThis.WaffleEditSummary = E; } };
  const dragging = fn => { globalThis.WaffleNavHost = {drag: () => ({kind: "move"})}; try { return fn(); } finally { delete globalThis.WaffleNavHost; } };
  // Every rule subject of every object (as rule-scope-membership.cjs asks), and what each rule row says of it.
  const subjects = doc => { const out = [];
    for (const i of doc.items) K.ruleSubjects(i, defs, doc).forEach(base => { const at = i.kind === "part" ? [i.x, i.y] : i.points ? i.points[0] : [i.x, i.y];
      if (!base.box) Object.assign(base, {at, box: [at[0], at[1], at[0], at[1]]}); out.push(base); });
    return out; };
  const rowJSON = row => JSON.stringify(row, (k, v) => k === "m1" || k === "m2" || k === "scopePlan" || k === "scope2Plan" ? undefined : v);
  const says = (C, doc) => { const rows = Object.values(C.byType).flat(), list = subjects(doc);
    return JSON.stringify([rows.map(rowJSON), list.map(s => rows.map(row => (row.m1(s) ? "1" : "0") + (row.m2 ? row.m2(s) ? "1" : "0" : "")).join(""))]); };
  let kept = 0, again = 0;
  // The stored rules of a board in a project are the project rule book's. The test board keeps its rules
  // on the board, so they are written to the book whenever they change.
  const P = WaffleProjectRules, lengthy = r => /length/.test(JSON.stringify([r.scope, r.scope2])), noLength = doc => { if (doc.rules.list.some(lengthy)) doc.rules = {...doc.rules, list: doc.rules.list.filter(r => !lengthy(r))}; };
  const book = (doc, project) => { let was = null; return () => { const now = JSON.stringify(doc.rules); if (now === was) return; was = now;
    P.edit(project, b => P.setBoard(b, project, doc, JSON.parse(now))); U.touch(project); U.sync(project); }; };
  for (const [seeds, length] of [[[61, 62, 63, 64], false], [[65, 66], true]]) for (const seed of quick ? seeds.slice(0, 1) : seeds) {
    const T = setup(seed), {doc, project} = T, o = {defs, project}, store = book(doc, project);
    if (!length) noLength(doc);
    store();
    let last = R.compiled(doc, o);
    assert.ok(last.recheckBoardItems.usesParts && last.recheckBoardItems.length === length, "seed " + seed + ": the stored rules have scopes that test parts by class" + (length ? " and read a length" : ""));
    for (let k = 1; k <= (quick ? 60 : 160); k++) {
      const {name, kind} = T.step(), label = "seed " + seed + " step " + k + " (" + name + ")";
      if (!length) noLength(doc);
      store();
      const now = R.compiled(doc, o);
      assert.equal(R.compiled(doc, o), now, label + ": the same compile until the journal moves");
      assert.equal(says(now, doc), says(afresh(doc, o), doc), label + ": answers as a fresh compile does");
      if (now === last) kept++; else again++;
      if (kind === "outside") assert.notEqual(now, last, label + ": something outside the items changed, compiled again");
      if (kind === "items" && !length) assert.equal(now, last, label + ": only objects that are no parts changed, the compile was kept");
      last = now;
    }
  }
  // Named cases on a board whose scopes read no length.
  {
    const T = setup(67), {doc, project} = T, o = {defs, project}, record = () => { U.touch(project); U.sync(project); }, store = book(doc, project);
    noLength(doc); store();
    const via = doc.items.find(i => i.kind === "via"), track = doc.items.find(i => i.kind === "track"), part = doc.items.find(i => i.kind === "part" && i.ref);
    const first = R.compiled(doc, o);
    via.x += 1; record(); assert.equal(R.compiled(doc, o), first, "a via moved: the same compile");
    track.net = "N9"; track.layer = "Bottom"; record(); assert.equal(R.compiled(doc, o), first, "a track's net and layer: the same compile (a scope tests them when asked)");
    doc.items = doc.items.filter(i => i !== via); record(); assert.equal(R.compiled(doc, o), first, "an object removed, the list replaced");
    part.x += 2; record();
    const moved = R.compiled(doc, o);
    assert.equal(says(moved, doc), says(afresh(doc, o), doc), "a part moved (its room class may have changed)");
    part.parameters = {...part.parameters, "Component Class": "Supplies"}; record();
    assert.notEqual(R.compiled(doc, o), moved, "a part joined a class a scope names: compiled again");
    const before = R.compiled(doc, o);
    doc.rules = {...doc.rules, list: doc.rules.list.slice(0, -1)}; store();
    assert.notEqual(R.compiled(doc, o), before, "a change of the rules: compiled again");
    // Not kept: a rule set the caller passes, an edit the journal has not recorded, a drag in progress.
    assert.notEqual(R.compiled(doc, {...o, rules: doc.rules}), R.compiled(doc, {...o, rules: doc.rules}));
    track.x = 1; U.touch(project);
    assert.notEqual(R.compiled(doc, o), R.compiled(doc, o), "unrecorded");
    U.sync(project);
    const settled = R.compiled(doc, o);
    assert.notEqual(afresh(doc, o), settled, "where the journal cannot say where it is: compiled afresh");
    assert.equal(R.compiled(doc, o), settled);
    // A drag moves objects the journal has not recorded; no scope here reads what it moves.
    const held = doc.items.find(i => i.kind === "via");
    held.x += 3; part.x += 1;
    assert.equal(dragging(() => R.compiled(doc, o)), settled, "while a drag moves objects no scope reads: the same compile");
    held.x -= 3; part.x -= 1;
  }
  // A scope that reads a net's length: any edit of an object compiles again.
  {
    const T = setup(68), {doc, project} = T, o = {defs, project}, record = () => { U.touch(project); U.sync(project); };
    book(doc, project)();
    const first = R.compiled(doc, o);
    assert.ok(first.recheckBoardItems.length, "the test board has a scope that reads a length");
    doc.items.find(i => i.kind === "via").x += 1; record();
    const after = R.compiled(doc, o);
    assert.notEqual(after, first);
    // While a drag moves objects, a scope that reads a length is not answered from a kept compile, and the
    // compile made then is not kept.
    const during = dragging(() => R.compiled(doc, o));
    assert.notEqual(during, after, "while a drag moves objects a length scope reads: compiled afresh");
    assert.notEqual(dragging(() => R.compiled(doc, o)), during);
    assert.equal(R.compiled(doc, o), after, "after it, the compile of the journal's position");
  }
  assert.ok(kept > (quick ? 20 : 120) && again > (quick ? 40 : 300), JSON.stringify({kept, again}));
  console.log("  kept across " + kept + " steps, compiled again after " + again);
});

test("a collapsed overview is kept for as long as what it shows of the board stands", () => {
  const T = setup(71), {doc, project} = T, record = () => { U.touch(project); U.sync(project); };
  const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part");
  // What the editor passes: the counts and class names the overview shows (editor.js overviewFacts).
  const facts = () => { const c = U.documentItems(doc, project).counts; return [c.get("part") || 0, c.get("track") || 0, CC.names(doc, project).join("\n")]; };
  let stamp = U.trackOverview(doc, project, null, facts(), true);
  assert.equal(stamp.keep, false, "nothing to keep at first");
  const next = (reuse = true) => stamp = U.trackOverview(doc, project, stamp, facts(), reuse);
  assert.equal(next().keep, true, "no edit");
  via.x += 1; record(); assert.equal(next().keep, true, "a via moved");
  part.x += 1; part.angle = 90; record(); assert.equal(next().keep, true, "a part moved and turned");
  doc.items.push({id: "ov-via", kind: "via", x: 1, y: 1, net: "", layer: "Multi", diameter: .6, drill: .3}); record(); assert.equal(next().keep, true, "a via added");
  doc.items = doc.items.filter(i => i.id !== "ov-via"); record(); assert.equal(next().keep, true, "and removed, the list replaced");
  doc.items.push({id: "ov-track", kind: "track", points: [[0, 0], [1, 1]], width: .2, layer: "Top", net: ""}); record(); assert.equal(next().keep, false, "a track added: the count shown moves");
  assert.equal(next().keep, true);
  part.parameters = {...part.parameters, "Component Class": "Overview only"}; record(); assert.equal(next().keep, false, "a class name appears");
  assert.equal(next().keep, true);
  // A definition changed: the overview shows nothing of the library but the class names its parts take from it.
  const def = project.library.find(d => d.id === part.def), state = def.state, parameters = def.parameters;
  def.state = "review"; U.record(project, [{library: [def]}]); assert.equal(next().keep, true, "a definition's lifecycle");
  def.parameters = {...parameters, "Component Class": "From the library"}; U.record(project, [{library: [def]}]); assert.equal(next().keep, false, "a definition gives its parts a class");
  def.state = state; def.parameters = parameters; U.record(project, [{library: [def]}]); assert.equal(next().keep, false, "and takes it away");
  assert.equal(next().keep, true);
  doc.outline = [[0, 0], [61, 0], [61, 41], [0, 41]]; record(); assert.equal(next().keep, false, "the outline");
  assert.equal(next().keep, true);
  assert.equal(next(false).keep, false, "a caller that does not ask to keep it");
});

test("a name in a scope is bound through the journal's index as by reading the list", () => {
  const C = WaffleDesignQueryContext, said = x => JSON.stringify([x.diagnostic?.code ?? null, x.target?.id ?? null, x.target?.name ?? null, x.target?.docId ?? null]);
  let bound = 0, refused = 0;
  for (let seed = 91; seed <= (quick ? 92 : 96); seed++) {
    const T = setup(seed), {doc, project, r} = T, record = () => { U.touch(project); U.sync(project); };
    for (let k = 1; k <= (quick ? 30 : 80); k++) {
      const n = r(), parts = doc.items.filter(i => i.kind === "part" && i.ref);
      if (n < .2) { pick(r, doc.items).name = pick(r, ["Feed", "Guard", pick(r, parts).ref]); record(); }
      else if (n < .3) { const i = pick(r, doc.items.filter(x => x.name)); if (i) delete i.name; record(); }
      else if (n < .4) { pick(r, parts).ref = pick(r, ["R1", "R2", "ZZ" + k]); record(); }
      else T.step();
      // No geometry reader: the context binds the name itself. No journal: it reads the list.
      const indexed = C.context(project, doc, {geometry: null}), plain = C.context(project, doc, {geometry: null, store: {}});
      for (const name of [pick(r, doc.items).id, pick(r, parts).ref, "Feed", "Guard", "R1", "R2", "nowhere", pick(r, doc.items).id]) {
        const input = {name, family: "anchor", span: [0, name.length]}, got = indexed.resolveRef(input);
        assert.equal(said(got), said(plain.resolveRef(input)), "seed " + seed + " step " + k + ": " + name);
        if (got.diagnostic) refused++; else bound++;
      }
    }
  }
  assert.ok(bound > (quick ? 100 : 800) && refused > (quick ? 30 : 200), JSON.stringify({bound, refused}));
  console.log("  " + bound + " names bound, " + refused + " refused (none, or more than one)");
});

test("the signals model follows the journal across a replaced item list", () => {
  const SG = WaffleSignals, view = M => JSON.stringify([M.legacy(), M.stages(), M.issues]);
  const afresh = project => { const copy = JSON.parse(JSON.stringify(project)), board = copy.documents.find(d => d.kind === "pcb"); return view(SG.model(copy, board)); };
  let kept = 0, rebuilt = 0;
  for (let seed = 81; seed <= (quick ? 82 : 86); seed++) {
    const T = setup(seed), {doc, project, r} = T, record = () => { U.touch(project); U.sync(project); };
    let M = SG.model(project, doc);
    for (let k = 1; k <= (quick ? 40 : 120); k++) {
      const n = r();
      let parts = false, what = n < .3 ? "filter out a non-part" : n < .45 ? "filter out a part" : n < .6 ? "pin net" : "copy the list";
      const label = () => "seed " + seed + " step " + k + " (" + what + ")";
      if (n < .3) { const v = pick(r, doc.items.filter(i => i.kind !== "part")); doc.items = doc.items.filter(i => i !== v); record(); }
      else if (n < .45) { const p = pick(r, doc.items.filter(i => i.kind === "part")); if (p && doc.items.filter(i => i.kind === "part").length > 4) { doc.items = doc.items.filter(i => i !== p); parts = true; } record(); }
      else if (n < .6) { const p = pick(r, doc.items.filter(i => i.kind === "part")); const pins = Object.keys(p.pinNets || {}); if (pins.length) { p.pinNets = {...p.pinNets, [pins[0]]: pick(r, NETS)}; parts = true; } record(); }
      else if (n < .7) { doc.items = doc.items.slice(); record(); }
      else { const st = T.step(); parts = st.kind !== "items"; what = st.name + "/" + st.kind; }
      const next = SG.model(project, doc);
      assert.equal(view(next), afresh(project), label() + ": as a model built afresh");
      // An edit that takes no part away and changes none: the same model, whatever became of the list.
      if (!parts) { assert.equal(next, M, label() + ": the model was kept"); kept++; } else if (next !== M) rebuilt++;
      M = next;
    }
  }
  assert.ok(kept > (quick ? 20 : 150) && rebuilt > (quick ? 5 : 40), JSON.stringify({kept, rebuilt}));
  console.log("  kept " + kept + " times, built again " + rebuilt);
});

console.log(passed + " tests passed");
