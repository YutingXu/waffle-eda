"use strict";
// What follows an edit, stale teardrops and attached dimensions, found from what the edit names (settle in
// app/kernel/model/board-edit.js): an index of what hangs off which object, kept by the
// change summary (WaffleEditSummary.tally with members), and the journal's reading of what a declared
// edit did to the item list before it is recorded (WaffleJournal.declaredItems).
// Seeded random edits run as the editor runs them (mark, edit and settle, checkpoint, record), undo
// and redo among them. After each, the board must equal a copy of it that was settled by reading
// every teardrop and dimension, an edit that names its objects must not make settle read the board, planning what
// follows must change nothing, and one undo or redo must move the edit and what followed it together.
// Run: node tests/checks/edit-settle.cjs [--quick]
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "rules", "router", "edit-selection",
  "smart-guides", "via-fence", "undo-store", "edit-summary", "pcb-edit", "pcb-draw", "teardrops"]) require(appFile(m + ".js"));
const A = Waffle, B = WaffleBoardEdit, T = WaffleTeardrops, U = WaffleUndoStore, J = WaffleJournal, E = WaffleEditSummary, R = WaffleRules;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const defsOf = p => new Map(p.library.map(d => [d.id, d]));
const byId = list => [...list].sort((a, b) => a.id < b.id ? -1 : 1);
const boardOf = p => p.documents.find(d => d.kind === "pcb");

// The example board with every teardrop the planner places, some of them locked, loose vias and tracks, and dimensions
// (some locked) between the objects teardrops hang off, the parts and the loose vias.
function make(seed) {
  const r = rng(seed), project = WaffleParts.example(), doc = boardOf(project);
  T.apply(doc, T.plan(doc, defsOf(project), {}));
  for (let k = 0; k < 30; k++) doc.items.push({id: "loose" + k, kind: "via", x: 200 + k * 2, y: 5, diameter: .6, drill: .3, net: "", layer: "Multi"},
    {id: "stub" + k, kind: "track", points: [[200 + k * 2, 5], [200 + k * 2, 9]], width: .2, layer: "Top", net: ""});
  const drops = doc.items.filter(T.isTeardrop);
  for (let k = 0; k < drops.length; k += 7) drops[k].locked = true;
  // Some as before teardrops remembered their settings: removed when stale, never made again.
  for (let k = 3; k < drops.length; k += 4) delete drops[k].teardropStyle;
  const D = WafflePCBDraw, ends = doc.items.filter(i => i.kind === "via" || i.kind === "track" && i.points.length > 1 || i.kind === "part");
  const ref = i => i.kind === "track" ? {id: i.id, vertex: 1, at: i.points[1].slice()} : i.kind === "part" ? {id: i.id, local: [1, 0]} : {id: i.id};
  for (let k = 0; k < 24; k++) {
    const refs = [pick(r, ends), pick(r, ends)].map(ref), dim = D.dimensionItem(k % 2 ? "linear" : "aligned", [[0, 0], [9, 4]], {offset: 2, refs});
    if (k % 8 === 0) Object.assign(dim, D.dimensionItem("radial", [[0, 0], [1, 0]], {circle: "loose" + k}));
    if (k % 5 === 0) dim.locked = true;
    doc.items.push(Object.assign(dim, {id: "dim" + k}));
  }
  B.followDimensions(project);
  return {r, project, doc};
}
// How settle found the stale teardrops: by reading the board ("all"), from the index ("named"), or without
// looking at any teardrop ("none").
function watch(fn) {
  const real = R.staleTeardrops;
  let how = "none";
  const wrapped = {...R, staleTeardrops: (doc, defs, o) => { how = o?.drops ? "named" : "all"; return real(doc, defs, o); }};
  WaffleRules = wrapped;
  const prev = WaffleKernelHost.provide("rulesEngine", wrapped);
  try { return [fn(), how]; } finally { WaffleRules = R; WaffleKernelHost.provide("rulesEngine", prev); }
}

test("a dimension on another dimension goes along with it, wherever the two are in the list", () => {
  const via = (id, x, y) => ({id, kind: "via", x, y, diameter: .6, drill: .3, net: ""}), D = WafflePCBDraw;
  const on = (id, a, b) => ({...D.dimensionItem("aligned", [[0, 0], [9, 4]], {offset: 2, refs: [a, b]}), id});
  for (const last of [false, true]) for (const named of [false, true]) {
    const project = A.project("Chain"), doc = boardOf(project), item = id => doc.items.find(i => i.id === id);
    const chain = [on("d1", {id: "a"}, {id: "c"}), on("d2", {id: "d1", vertex: 1, at: [20, 12]}, {id: "e"}), on("d3", {id: "d2", vertex: 0, at: [20, 12]}, {id: "a"})];
    doc.items.push(via("a", 10, 10), via("c", 20, 12), via("e", 40, 40), ...(last ? chain.reverse() : chain));
    B.followDimensions(project);
    U.reset(); J.touch(project); J.sync(project); B.recorded(doc, project, new Map());
    item("c").x = 25;
    const [got, how] = watch(() => B.settle(doc, project, defsOf(project), {touched: named ? [item("c")] : undefined}));
    assert.deepEqual([item("d1").points[1], item("d2").points[0], item("d3").points[0]], [[25, 12], [25, 12], [25, 12]]);
    assert.deepEqual([got.followed.length, how === "all"], [3, !named]);
    // Two that stand on each other end where they are, without going round.
    item("d1").dimension.refs[0] = {id: "d3", vertex: 1, at: item("d3").points[1].slice()};
    item("e").x = 41; B.settle(doc, project, defsOf(project)); assert.equal(item("d2").points[1][0], 41);
  }
});
test("settle after an edit that names its objects leaves the board as a settle that reads every teardrop does", () => {
  const seen = {none: 0, named: 0, all: 0}, removed = {n: 0}, kinds = {};
  let unheard = 0;
  for (let seed = 1; seed <= (quick ? 3 : 12); seed++) {
    const {r, project, doc} = make(seed), history = [], future = [];
    let uid = 0;
    U.reset(); J.touch(project); J.sync(project);
    const live = () => doc.items.filter(T.isTeardrop), of = k => doc.items.filter(i => i.kind === k), undone = [], redone = [], state = () => JSON.stringify(project);
    const hung = () => { const ids = new Set(live().flatMap(t => [t.teardropTrack, String(t.teardropAnchor).split(/[@:]/)[0]])); return doc.items.filter(i => ids.has(i.id)); };
    // Each edit is [name, what it does to a board (given by ids, so that a copy can replay it), the ids it
    // names (null: it does not say), whether it may read the board].
    const edits = [
      () => { const i = pick(r, hung()); if (!i) return null; const dx = 1 + r() * 3; return ["move an object that carries teardrops", d => { const o = d.items.find(x => x.id === i.id); if (o.points) o.points = o.points.map(p => [p[0] + dx, p[1]]); else o.x += dx; }, [i.id]]; },
      () => { const i = pick(r, hung()); if (!i) return null; return ["nudge it by less than the tolerance", d => { const o = d.items.find(x => x.id === i.id); if (!o.points) o.x += 1e-4; }, [i.id]]; },
      () => { const i = pick(r, of("via").filter(v => v.id.startsWith("loose"))); return ["move a loose via", d => { d.items.find(x => x.id === i.id).x += .5; }, [i.id]]; },
      () => { const t = pick(r, hung().filter(i => i.kind === "track")); if (!t) return null; return ["delete a track, by splice", d => { d.items.splice(d.items.findIndex(x => x.id === t.id), 1); }, [t.id]]; },
      () => { const t = pick(r, hung().filter(i => i.kind === "track")); if (!t) return null; return ["delete a track, by filter", d => { d.items = d.items.filter(x => x.id !== t.id); }, [t.id]]; },
      () => { const list = hung().filter(i => i.kind === "track").slice(0, 3 + Math.floor(r() * 4)).map(i => i.id); if (!list.length) return null; return ["delete several tracks", d => { d.items = d.items.filter(x => !list.includes(x.id)); }, list]; },
      () => { const t = pick(r, hung().filter(i => i.kind === "track")); if (!t) return null; return ["change a track's net", d => { d.items.find(x => x.id === t.id).net = "OTHER"; }, [t.id]]; },
      () => { const t = pick(r, hung().filter(i => i.kind === "track")); if (!t) return null; return ["change a track's layer", d => { const o = d.items.find(x => x.id === t.id); o.layer = o.layer === "Top" ? "Bottom" : "Top"; }, [t.id]]; },
      () => { const t = pick(r, live()); if (!t) return null; return ["delete a teardrop", d => { d.items.splice(d.items.findIndex(x => x.id === t.id), 1); }, [t.id]]; },
      () => { const t = pick(r, live()); if (!t) return null; return ["spoil a teardrop's outline", d => { const o = d.items.find(x => x.id === t.id); o.points = o.points.map(p => [p[0] + 4, p[1] + 4]); }, [t.id]]; },
      () => { const t = pick(r, live()); if (!t) return null; return ["point a teardrop at another track", d => { d.items.find(x => x.id === t.id).teardropTrack = "stub3"; }, [t.id]]; },
      () => { const id = "new" + (++uid), x = 300 + uid; return ["add a via and a track", d => { d.items.push({id, kind: "via", x, y: 20, diameter: .6, drill: .3, net: "", layer: "Multi"}, {id: id + "t", kind: "track", points: [[x, 20], [x, 24]], width: .2, layer: "Top", net: ""}); }, [id, id + "t"]]; },
      () => { const p = pick(r, of("part")), dx = 2 + r(); return ["move a part", d => { d.items.find(x => x.id === p.id).x += dx; }, [p.id]]; },
      () => { const p = pick(r, of("part")), v = pick(r, of("via")); return ["move a part and a via, named as one scope", d => { d.items.find(x => x.id === p.id).y += 1.5; d.items.find(x => x.id === v.id).y += 1.5; }, [p.id, v.id], "scope"]; },
      () => { const i = pick(r, hung().filter(x => x.kind === "via")); if (!i) return null; const to = "renamed" + (++uid); return ["give an object another id", d => { d.items.find(x => x.id === i.id).id = to; }, [to], "reads"]; },
      () => { const i = pick(r, hung()); if (!i) return null; return ["move an object, saying nothing", d => { const o = d.items.find(x => x.id === i.id); if (o.points) o.points = o.points.map(p => [p[0], p[1] + 2]); else o.y += 2; }, null, "reads"]; },
      () => { const g = pick(r, doc.items.filter(i => i.dimension)); if (!g) return null; return ["move a dimension", d => { const o = d.items.find(x => x.id === g.id); o.points = o.points.map(p => [p[0] + 1, p[1] - 2]); }, [g.id]]; },
      () => { const g = pick(r, doc.items.filter(i => i.dimension)); if (!g || r() < .7) return null; return ["delete a dimension", d => { d.items.splice(d.items.findIndex(x => x.id === g.id), 1); }, [g.id]]; },
      () => ["name nothing, change nothing", () => {}, []],
      () => { const t = pick(r, live().filter(x => String(x.teardropAnchor).includes(":"))); if (!t) return null; const [pid, pad] = String(t.teardropAnchor).split(":"), def = doc.items.find(i => i.id === pid)?.def, dx = 1 + r();
        const way = pick(r, ["library", "nothing", "field"]);
        return ["move a pad in the library, naming " + way, (d, p) => { const f = p.library.find(x => x.id === def)?.footprint.pads.find(x => String(x.number) === pad); if (f) f.x += dx; }, [], way]; },
      () => { const i = pick(r, hung()); if (!i) return null; return ["an object leaves that the edit does not name", d => { d.items = d.items.filter(x => x.id !== i.id); }, ["loose1"], "reads"]; },
      () => { const i = pick(r, hung()); if (!i) return null; const id = "mid" + (++uid), x = 400 + uid; return ["an object is put in the middle of the list", d => { d.items.splice(3, 0, {id, kind: "via", x, y: 1, diameter: .6, drill: .3, net: "", layer: "Multi"}); const o = d.items.find(x => x.id === i.id); if (!o.points) o.x += 3; }, [i.id, id], "reads"]; },
      () => history.length ? ["undo"] : null,
      () => future.length ? ["redo"] : null];
    B.recorded(doc, project, defsOf(project));
    for (let k = 1; k <= (quick ? 60 : 140); k++) {
      const made = pick(r, edits)();
      if (!made) continue;
      const [name, apply, ids, mode] = made, label = "seed " + seed + " step " + k + " (" + name + ")";
      kinds[name] = (kinds[name] || 0) + 1;
      if (!apply) {
        const [from, to] = name === "undo" ? [undone, redone] : [redone, undone];
        to.push(state());
        assert.ok(U.jump(history, future, U.mark(project), name === "undo" ? -1 : 1), label);
        assert.deepEqual(JSON.parse(state()), JSON.parse(from.pop()), label + ": the edit and what followed it, in one step");
        J.record(project);
        B.recorded(doc, project, defsOf(project));
        continue;
      }
      // The same edit on a copy, settled by reading every teardrop.
      const copy = JSON.parse(JSON.stringify(project)), copyDoc = boardOf(copy);
      apply(copyDoc, copy);
      const want = B.settle(copyDoc, copy, defsOf(copy));
      undone.push(state()); redone.length = 0;
      const before = U.mark(project), defs = defsOf(project), was = new Map(doc.items.map(i => [i.id, i]));
      let touched, got, how;
      J.duringEdit(() => {
        apply(doc, project);
        const items = ids && ids.map(id => doc.items.find(i => i.id === id) || was.get(id)).filter(Boolean);
        touched = !ids ? undefined : mode === "scope" ? [{doc, items}] : mode === "library" ? [{doc, items}, {library: true}] : mode === "field" ? [{doc, items, fields: ["stackup"]}] : items;
        const held = new Set(live().map(t => t.id)), edited = state(), plan = B.followPlan(doc, project, defs, {touched});
        assert.equal(state(), edited, label + ": planning what follows changes nothing");
        [got, how] = watch(() => B.settle(doc, project, defs, {touched}));
        if (!got.mirrors.length) assert.deepEqual([byId(plan.changed), plan.removed], [byId(got.followed), got.teardrops.filter(id => !got.rebuilt.includes(id))], label + ": what settle did is what was planned");
        // What settle reports is what it took away or made again, whatever the teardrop remembers.
        for (const t of live()) held.delete(t.id);
        assert.deepEqual(got.teardrops.filter(id => !got.rebuilt.includes(id)).sort(), [...held].sort(), label + ": every teardrop taken away is reported");
      });
      assert.deepEqual(got.teardrops, want.teardrops, label + ": the teardrops removed or made again");
      assert.deepEqual(got.rebuilt, want.rebuilt, label + ": those made again");
      assert.equal(JSON.stringify(doc.items), JSON.stringify(copyDoc.items), label + ": the board");
      if (mode !== "reads") assert.notEqual(how, "all", label + ": the board was not read for its teardrops");
      if (["library", "nothing", "field"].includes(mode) && live().length) assert.equal(how, "named", label + ": every teardrop is checked, from the index");
      else if (ids === null) assert.equal(how, "all", label + ": an edit that says nothing is checked in full");
      seen[how]++; removed.n += got.teardrops.length;
      U.checkpoint(history, future, before, name);
      // As the editor records it: what the edit named and what followed it; what settle took away is found by the journal.
      if (touched && mode === "scope") J.record(project, [...touched, {doc, items: got.followed}]); else if (touched && !mode) J.record(project, {doc, items: [...touched, ...got.followed]}); else J.record(project);
      B.recorded(doc, project, defs);
      // Now and then a change is recorded that the index is not told of (a teardrop added by another
      // hand, hanging off a track). The next settle must not answer from the index it has.
      if (r() < .06) {
        const t = pick(r, live()), mark = U.mark(project);
        if (t) {
          undone.push(state());
          const late = {...JSON.parse(JSON.stringify(t)), id: "late" + seed + "-" + k}, track = doc.items.find(i => i.id === t.teardropTrack);
          doc.items.push(late); U.checkpoint(history, future, mark, "late"); J.record(project, {doc, items: [late]});
          if (track) {
            const copy = JSON.parse(JSON.stringify(project)), copyDoc = boardOf(copy), move = d => { const o = d.items.find(x => x.id === track.id); o.points = o.points.map(q => [q[0] + 5, q[1] + 5]); };
            move(copyDoc);
            undone.push(state());
            const want = B.settle(copyDoc, copy, defsOf(copy)), before = U.mark(project);
            let got, how;
            J.duringEdit(() => { move(doc); [got, how] = watch(() => B.settle(doc, project, defs, {touched: [track]})); });
            assert.equal(how, "all", label + ": an index the journal has moved past is not used");
            assert.equal(JSON.stringify(doc.items), JSON.stringify(copyDoc.items), label + ": the board after a change the index was not told of");
            assert.deepEqual(got.teardrops, want.teardrops, label);
            U.checkpoint(history, future, before, "after late"); J.record(project);
            unheard++;
          }
          B.recorded(doc, project, defs);
        }
      }
    }
  }
  assert.ok(quick || seen.named > 100 && seen.none > 60 && seen.all > 20 && removed.n > 60 && unheard > 10, JSON.stringify({seen, removed, unheard}));
  console.log("  settles: " + JSON.stringify(seen) + ", teardrops removed or made again: " + removed.n);
});

// A live number, a peer's change, a document read from its folder, a project shown: what each host hands over. The
// dimensions follow as after an edit that says nothing (it reads every one), the journal hears of them, and a released
// design stays as it was.
test("a board that changes outside an edit has its dimensions follow, told to the journal, and a released one stays", () => {
  const seen = {}, dims = d => d.items.filter(i => i.dimension);
  try {
    globalThis.ATRIUM_UNDO_VERIFY = "throw";
    for (let seed = 81; seed <= (quick ? 83 : 90); seed++) {
      const {r, project, doc} = make(seed), history = [], future = [];
      U.reset(); J.touch(project); J.sync(project); B.recorded(doc, project, defsOf(project));
      for (let k = 1; k <= (quick ? 40 : 100); k++) {
        const items = Array.from({length: 1 + Math.floor(r() * 3)}, () => pick(r, doc.items.filter(i => i.kind === "via" || i.kind === "part")));
        const move = d => { for (const i of items) d.items.find(x => x.id === i.id).x += 1.5; };
        const way = pick(r, ["edit", "released", "objects", "scope", "board", "nothing"]), label = "seed " + seed + " step " + k + " (" + way + ")";
        const copy = JSON.parse(JSON.stringify(project)), before = U.mark(project), hints = {objects: {doc, items}, scope: [{doc, items}, {doc, fields: ["stackup"]}], board: [{doc}]}[way];
        move(boardOf(copy));
        if (way !== "released") B.settle(boardOf(copy), copy, defsOf(copy));
        let moved = [];
        if (way === "edit") { J.duringEdit(() => { move(doc); B.settle(doc, project, defsOf(project), {touched: items}); }); U.checkpoint(history, future, before, way); J.record(project); }
        else {
          project.revision = {letter: "A", status: way === "released" ? "released" : "draft"};
          J.record(project, {fields: ["revision"]});
          const outside = () => { move(doc); moved = B.followDimensions(project, hints); };
          if (way === "board") U.reconcile(project, outside, {doc});
          else { outside(); J.record(project, [...(hints ? [hints].flat() : [{doc, items}]), ...moved]); }
        }
        assert.deepEqual(dims(doc), dims(boardOf(copy)), label + ": the dimensions");
        B.recorded(doc, project, defsOf(project));
        const n = moved.reduce((n, h) => n + h.items.length, 0);
        if (way === "released") assert.equal(n, 0, label);
        seen[way] = (seen[way] || 0) + (way === "released" || way === "edit" ? 1 : n);
        // A released design that opens again as a draft: what was left behind is behind until then.
        if (way === "released") { project.revision = {letter: "A", status: "draft"}; J.record(project, [{fields: ["revision"]}, ...B.followDimensions(project)]); B.recorded(doc, project, defsOf(project)); }
      }
    }
  } finally { delete globalThis.ATRIUM_UNDO_VERIFY; }
  assert.ok(quick || ["released", "objects", "scope", "board", "nothing"].every(way => seen[way] > 20), JSON.stringify(seen));
  console.log("  " + JSON.stringify(seen));
});

test("a board without teardrops: settle reads nothing for an edit that names none, and finds those an edit adds", () => {
  let quiet = 0, named = 0;
  for (let seed = 71; seed <= (quick ? 72 : 76); seed++) {
    const {r, project, doc} = make(seed), history = [], future = [];
    const templates = doc.items.filter(T.isTeardrop).map(t => JSON.parse(JSON.stringify(t)));
    doc.items = doc.items.filter(i => !T.isTeardrop(i));
    U.reset(); J.touch(project); J.sync(project);
    B.recorded(doc, project, defsOf(project));
    let uid = 0;
    for (let k = 1; k <= (quick ? 40 : 100); k++) {
      const live = doc.items.filter(T.isTeardrop), n = r(), label = "seed " + seed + " step " + k;
      if (n < .1 && history.length) { assert.ok(U.jump(history, future, U.mark(project), -1), label); J.record(project); B.recorded(doc, project, defsOf(project)); continue; }
      let apply, ids;
      if (n < .25) { const t = {...pick(r, templates), id: "drop" + seed + "-" + (++uid)}; apply = d => { d.items.push(JSON.parse(JSON.stringify(t))); }; ids = [t.id]; }
      else if (n < .5 && live.length) { const t = pick(r, live), track = doc.items.find(i => i.id === t.teardropTrack); if (!track) continue; apply = d => { const o = d.items.find(x => x.id === track.id); o.points = o.points.map(q => [q[0] + 3, q[1]]); }; ids = [track.id]; }
      else { const v = pick(r, doc.items.filter(i => i.kind === "via" || i.kind === "track")); apply = d => { const o = d.items.find(x => x.id === v.id); if (o.points) o.points = o.points.map(q => [q[0], q[1] + .5]); else o.y += .5; }; ids = [v.id]; }
      const copy = JSON.parse(JSON.stringify(project)), copyDoc = boardOf(copy);
      apply(copyDoc, copy);
      const want = B.settle(copyDoc, copy, defsOf(copy)), before = U.mark(project), defs = defsOf(project);
      let got, how, items;
      J.duringEdit(() => { apply(doc, project); items = ids.map(id => doc.items.find(i => i.id === id)).filter(Boolean); [got, how] = watch(() => B.settle(doc, project, defs, {touched: items})); });
      assert.deepEqual(got.teardrops, want.teardrops, label + ": the teardrops removed or made again");
      assert.equal(JSON.stringify(doc.items), JSON.stringify(copyDoc.items), label + ": the board");
      assert.notEqual(how, "all", label + ": the board was not read for its teardrops");
      if (!live.length && !items.some(T.isTeardrop)) { assert.equal(how, "none", label + ": a board without teardrops has none to check"); quiet++; } else named++;
      U.checkpoint(history, future, before, "step"); J.record(project, {doc, items: [...items, ...got.followed]}); B.recorded(doc, project, defs);
    }
  }
  assert.ok(quick || quiet > 50 && named > 50, JSON.stringify({quiet, named}));
  console.log("  without teardrops: " + quiet + " settles read nothing, " + named + " read the named teardrops");
});

test("the index of teardrops by the object they hang off equals one read from the board, at every step", () => {
  const keys = (i, d, f, add) => { if (T.isTeardrop(i)) { add("*"); add("=" + i.teardropTrack); add("=" + String(i.teardropAnchor).split(/[@:]/)[0]); } };
  const fresh = doc => { const m = new Map(); for (const i of doc.items) keys(i, doc, null, k => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(i.id); }); return m; };
  const plain = m => [...m].map(([k, s]) => k + ":" + [...s].sort().join(",")).sort();
  let steps = 0;
  for (let seed = 31; seed <= (quick ? 32 : 36); seed++) {
    const {r, project, doc} = make(seed), history = [], future = [], env = {project, defs: defsOf(project)};
    U.reset(); J.touch(project); J.sync(project);
    const tally = E.tally({keys, outside: () => false, members: true}), behind = E.tally({keys, outside: () => false, members: true});
    tally.read(doc, env); behind.read(doc, env);
    const counted = E.stats().tallies;
    for (let k = 1; k <= (quick ? 80 : 200); k++) {
      const before = U.mark(project), drops = doc.items.filter(T.isTeardrop), n = r();
      let jumped = false;
      if (n < .2 && drops.length) doc.items.splice(doc.items.indexOf(pick(r, drops)), 1);
      else if (n < .4 && drops.length) pick(r, drops).teardropTrack = pick(r, ["stub1", "stub2", "stub3"]);
      else if (n < .5 && drops.length) { const t = pick(r, drops); t.teardropAnchor = pick(r, ["loose4", "loose5:2", "stub6@1"]); }
      else if (n < .6 && drops.length) { const t = pick(r, drops); doc.items.push({...JSON.parse(JSON.stringify(t)), id: "copy" + seed + "-" + k}); }
      else if (n < .7 && drops.length) { const t = pick(r, drops); t.teardrop = false; }
      else if (n < .8) pick(r, doc.items).locked = r() < .5;
      else if (n < .9 && history.length) { assert.ok(U.jump(history, future, before, -1)); jumped = true; }
      else if (future.length) { assert.ok(U.jump(history, future, before, 1)); jumped = true; }
      if (!jumped) U.checkpoint(history, future, before, "step");
      J.record(project);
      const label = "seed " + seed + " step " + k, state = tally.read(doc, env), want = fresh(doc);
      assert.deepEqual(plain(state.members), plain(want), label);
      assert.deepEqual([...state.counts.keys()].sort(), [...want.keys()].sort(), label + ": its keys are those counted");
      if (k % 4 === 0) assert.deepEqual(plain(behind.read(doc, env).members), plain(want), label + ": a reader four steps behind");
      steps++;
    }
    assert.equal(E.stats().tallies, counted, "the board was read once");
  }
  console.log("  " + steps + " steps");
});

test("the journal says what an edit that names its objects did to the list, before it is recorded", () => {
  let said = 0, silent = 0;
  for (let seed = 51; seed <= (quick ? 53 : 60); seed++) {
    const r = rng(seed), project = A.project("List"), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
    doc.kind = "pcb";
    doc.items = Array.from({length: seed % 2 ? 40 : 1200}, (_, k) => ({id: "v" + k, kind: "via", x: k % 60, y: Math.floor(k / 60), net: "N" + k % 9, layer: "Multi"}));
    U.reset(); J.touch(project); J.sync(project);
    let uid = 0;
    for (let k = 0; k < (quick ? 40 : 120); k++) {
      if (doc.items.length < 12) { for (let j = 0; j < 30; j++) doc.items.push({id: "more" + seed + "-" + (++uid), kind: "via", x: uid, y: 50, net: "", layer: "Multi"}); J.touch(project); J.sync(project); }
      const was = new Set(doc.items), named = [], n = r();
      let honest = true;
      const some = count => { const out = new Set(); count = Math.min(count, doc.items.length - 2); while (out.size < count) out.add(pick(r, doc.items)); return [...out]; };
      const add = () => ({id: "a" + seed + "-" + (++uid), kind: "via", x: uid, y: 99, net: "", layer: "Multi"});
      if (n < .2) { for (const i of some(1 + Math.floor(r() * 4))) { i.x += 1; named.push(r() < .5 ? i : i.id); } }
      else if (n < .4) { const gone = some(1 + Math.floor(r() * 5)); named.push(...gone); if (r() < .5) doc.items = doc.items.filter(i => !gone.includes(i)); else for (const i of gone) doc.items.splice(doc.items.indexOf(i), 1); }
      else if (n < .55) { const fresh = [add(), add()]; doc.items.push(...fresh); named.push(...fresh); }
      else if (n < .7) { const gone = some(2), fresh = [add()], moved = some(2).filter(i => !gone.includes(i)); doc.items = doc.items.filter(i => !gone.includes(i)); doc.items.push(...fresh); for (const i of moved) i.y += 1; named.push(...gone, ...fresh, ...moved); }
      else if (n < .8) { const gone = some(1); doc.items = doc.items.filter(i => !gone.includes(i)); named.push(...some(1).filter(i => !gone.includes(i))); honest = false; }
      else if (n < .9) { const fresh = add(); doc.items.splice(Math.floor(r() * (doc.items.length - 1)), 0, fresh); named.push(fresh); honest = false; }
      else { const [a, b] = some(2), i = doc.items.indexOf(a), j = doc.items.indexOf(b); doc.items[i] = b; doc.items[j] = a; named.push(a, b); honest = false; }
      const told = J.declaredItems(doc, named), label = "seed " + seed + " step " + k;
      if (!honest) { assert.equal(told, null, label + ": a list changed in a way the names do not bear out"); silent++; }
      else {
        assert.ok(told, label);
        const now = new Set(doc.items), want = new Map();
        for (const h of named) { const o = typeof h === "string" ? [...was].find(i => i.id === h) : h; want.set(o, [now.has(o), !was.has(o)]); }
        for (const i of doc.items) if (!was.has(i)) want.set(i, [true, true]);
        assert.equal(told.items.length, want.size, label + ": every named object once");
        for (const [o, here, fresh] of told.items) assert.deepEqual([here, fresh], want.get(o), label + ": " + o.id);
        said++;
      }
      J.record(project);
    }
  }
  assert.ok(quick || said > 150 && silent > 60, JSON.stringify({said, silent}));
  console.log("  " + said + " edits read from their names, " + silent + " refused");
});

test("mirrored footprints stand over an edit that names its objects, as a settle that checks every one leaves them", () => {
  require(appFile("stackup.js"));
  const S = WaffleStackup, seen = {stood: 0, checked: 0}, kinds = {};
  let regenerated = 0;
  for (let seed = 1; seed <= (quick ? 4 : 16); seed++) {
    const r = rng(seed * 31), project = WaffleParts.example(), doc = boardOf(project), stored = seed % 4 !== 0;
    // Four parts on the other side (their footprints get mirrors), one footprint with inner-layer copper,
    // and on most boards a stored stackup (without one the inner layers are counted from the objects).
    const parts = doc.items.filter(i => i.kind === "part").slice(0, 4), first = project.library.find(d => d.id === parts[0].def);
    first.footprint.shapes = [...(first.footprint.shapes || []), {kind: "line", layer: "Inner 1", points: [[0, 0], [1, 0]], width: .1}];
    doc.items.push({id: "deep", kind: "track", layer: "Inner 2", points: [[1, 1], [2, 1]], width: .2, net: ""});
    B.applyTransform(doc, project, B.transformPlan(doc, defsOf(project), parts.map(p => p.id), {mirror: true, about: "each"}), defsOf(project));
    const stack = n => { const t = S.derive({...doc, items: [{layer: "Inner " + n}]}, defsOf(project)); delete t.derived; return t; };
    if (stored) doc.stackup = stack(2);
    assert.equal(!!S.stored(doc), stored, "seed " + seed + ": the stackup is stored");
    assert.ok(project.library.filter(d => d.mirrorOf).length >= 1, "seed " + seed + ": the library has mirrored footprints");
    B.settle(doc, project, defsOf(project));
    const originals = () => project.library.filter(d => !d.mirrorOf && project.library.some(m => m.mirrorOf === d.id));
    const edits = [
      () => { const i = pick(r, doc.items.filter(x => x.kind === "part" || x.kind === "via")), dx = r(); return ["move an object", d => { d.items.find(x => x.id === i.id).x += dx; }, [i.id]]; },
      () => { const i = pick(r, doc.items.filter(x => x.kind === "track")), layer = pick(r, ["Top", "Inner 1", "Inner 3", "Inner 4"]); return ["put a track on another layer", d => { d.items.find(x => x.id === i.id).layer = layer; }, [i.id]]; },
      () => { const id = "new" + seed + "_" + Math.floor(r() * 1e9), layer = pick(r, ["Top", "Inner 5"]); return ["add a track", d => { d.items.push({id, kind: "track", layer, points: [[3, 3], [4, 3]], width: .2, net: ""}); }, [id]]; },
      () => { const def = pick(r, originals()).id, dx = r(), way = pick(r, ["library", "nothing", "field", "unsaid"]);
        return ["change a mirrored footprint's original, naming " + way, (d, p) => { p.library.find(x => x.id === def).footprint.pads[0].x += dx; }, way === "unsaid" ? null : [], way]; },
      () => { if (!stored) return null; const n = 1 + Math.floor(r() * 4); return ["change the stored layer count", d => { d.stackup = stack(n); }, [], "field"]; },
    ];
    for (let k = 0; k < (quick ? 40 : 90); k++) {
      const made = pick(r, edits)();
      if (!made) continue;
      const [name, apply, ids, mode] = made, label = "seed " + seed + " step " + k + " (" + name + ")";
      kinds[name] = (kinds[name] || 0) + 1;
      const copy = JSON.parse(JSON.stringify(project)), copyDoc = boardOf(copy);
      apply(copyDoc, copy);
      const want = B.settle(copyDoc, copy, defsOf(copy));
      apply(doc, project);
      const items = ids && ids.map(id => doc.items.find(i => i.id === id)).filter(Boolean);
      const touched = !ids ? undefined : mode === "library" ? [{doc, items}, {library: true}] : mode === "field" ? [{doc, items, fields: ["stackup"]}] : items;
      // Whether settle went through the library for its mirrors.
      let looked = 0;
      project.library.filter = function (f) { looked++; return Array.prototype.filter.call(this, f); };
      const got = B.settle(doc, project, defsOf(project), {touched});
      delete project.library.filter;
      regenerated += got.mirrors.length;
      assert.deepEqual(got.mirrors.map(d => d.id), want.mirrors.map(d => d.id), label + ": the mirrors made again");
      assert.equal(JSON.stringify(project.library), JSON.stringify(copy.library), label + ": the library");
      const objects = !!ids && ids.length > 0 && !mode;
      if (objects && stored) { assert.equal(looked, 0, label + ": the library was not gone through"); seen.stood++; }
      else { assert.ok(looked > 0, label + ": every mirror was checked"); seen.checked++; }
    }
  }
  assert.ok(seen.stood > 200 && seen.checked > 200 && regenerated > 50, "both ways ran, and mirrors were made again: " + JSON.stringify(seen) + ", " + regenerated);
  console.log("  " + seen.stood + " edits left the mirrors standing, " + seen.checked + " had every mirror checked, " + regenerated + " mirrors made again");
});

console.log(passed + " tests passed");
