"use strict";
// Differential test of the live session's scoped receive and commit paths (collab-crdt.js)
// against complete materialisation and diff, seeded and reproducible.
//   node tests/project/collab-scoped-equivalence.cjs [--seeds 1-200] [--steps 160] [--verbose]
const assert = require("node:assert/strict"); const {loadApp, clone, rngTools, parseSeeds, collabFixture} = require("../support/project-test.cjs");
loadApp("model", "format-2-codec", "undo-store", "collab-crdt"); const A = Waffle, C = WaffleCollabCRDT, U = WaffleUndoStore, J = WaffleJournal;
const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
const seeds = parseSeeds(arg("seeds", "1-60")), STEPS = +arg("steps", 160), verbose = argv.includes("--verbose"); const R = rngTools(1); let uid = 0; const nid = p => p + "-" + (++uid);
const fixture = () => collabFixture({name: "Equivalence", wires: 8, tracks: 8, vias: 8, parts: 1, polygon: false, hatch: true, symOnly: true});
const boards = p => p.documents.filter(d => d.kind === "pcb" || d.kind === "schematic"); const itemsOf = p => boards(p).flatMap(d => d.items.map(it => ({d, it})));
const shownIds = p => new Set([...(p.library || []), ...(p.documents || []).flatMap(d => [d, ...(d.items || [])])].map(o => o.id));
function editorEdit(p) {
  const docs = boards(p), d = R.pick(docs), r = R.rand(); if (!d) return null;
  const fresh = () => d.kind === "pcb" ? {id: nid("ev"), kind: "via", x: R.int(0, 30), y: R.int(0, 30), diameter: .5}
    : {id: nid("ew"), kind: "wire", points: [[R.int(0, 9), 0], [R.int(10, 20), 1]]};
  if (r < .3 && d.items.length) {
    const it = R.pick(d.items); if (Array.isArray(it.points)) it.points = it.points.map(([x, y]) => [x + 1, y]); else if ("x" in it) it.x += 1; else return null; return "in-place";
  }
  if (r < .45) { d.items.splice(R.int(0, d.items.length), 0, fresh()); return "add"; }
  if (r < .55 && d.items.length > 4 && d.id !== "doc-hatch") { d.items.splice(R.int(0, d.items.length - 1), 1); return "delete"; }
  if (r < .65) { d.items.splice(R.int(0, d.items.length), 0, ...Array.from({length: R.int(2, 30)}, fresh)); return "paste"; }
  if (r < .72 && d.items.length > 8 && d.id !== "doc-hatch") { const n = R.int(2, 6); d.items.splice(R.int(0, d.items.length - n), n); return "delete-block"; }
  if (r < .8 && d.items.length > 2) { const [it] = d.items.splice(R.int(0, d.items.length - 1), 1); d.items.splice(R.int(0, d.items.length), 0, it); return "reorder"; }
  if (r < .86 && d.items.length > 2) { d.items.push(fresh()); const it = R.pick(d.items); if ("x" in it) it.x -= 1; return "mixed"; }
  if (r < .91) {
    const other = docs.find(o => o !== d && o.kind === d.kind && o.id !== "doc-hatch" && d.id !== "doc-hatch"), it = d.items.find(i => i.kind !== "part"); if (!other || !it) return null;
    d.items.splice(d.items.indexOf(it), 1); other.items.splice(R.int(0, other.items.length), 0, it); return "move-doc";
  }
  if (r < .95) { p.name = "Project " + R.int(1, 99); return "meta"; } d.name = "Doc " + R.int(1, 99); return "rename";
}
function forgedEdit(p) {
  if (!p.documents.length) { p.documents.push({id: nid("doc"), kind: "schematic", name: "Sheet", grid: 1.27, items: [], outline: [], notes: []}); return; }
  if (R.rand() < .6) { editorEdit(p); return; } const docs = boards(p), all = itemsOf(p), d = R.pick(docs) || p.documents[0], some = all.length ? R.pick(all) : null;
  const add = it => d.items.splice(R.int(0, d.items.length), 0, it), hatch = () => p.documents.find(x => x.id === "doc-hatch");
  R.pick([() => { if (some?.it.kind === "via") some.it.diameter = R.pick([-1, 0, "x", .7]); else if (some) some.it.x = R.pick([1, "q", null]); },
    () => add({id: nid("bogus"), kind: "bogus", x: 1, y: 1}), () => add({id: nid("short"), kind: "track", points: [[0, 0]], width: .2, layer: "Top"}),
    () => add({id: nid("dangle"), kind: "part", def: R.pick(["missing", "def-r", "def-s"]), ref: "X1", value: "v", x: 1, y: 1, angle: 0}),
    () => { const i = p.library.findIndex(x => x.id === R.pick(["def-r", "def-s"])); if (i >= 0) p.library.splice(i, 1); },
    () => { const def = p.library.find(x => x.id === "def-r"); if (def) delete def[R.pick(["symbol", "footprint"])]; },
    () => { const def = p.library.find(x => x.id === "def-s"); if (def) def.footprint = {shapes: [], pads: []}; }, () => {
      const h = hatch(), t = h ? h.items.findIndex(i => i.id === "ht") : -1;
      if (t >= 0 && R.rand() < .5) h.items.splice(t, 1); else if (t >= 0) h.items[t].sourcePour = R.pick(["hp", "nope"]);
    }, () => { hatch()?.items.push({id: nid("hx"), kind: "via", x: 2, y: 2, diameter: .4}); }, () => { R.pick(p.documents).kind = R.pick(["drawing", "pcb", "schematic", "panel"]); },
    () => { p.name = R.pick(["Renamed", 5, ""]); }, () => { p.atriumCompat = {newer: true}; }, () => { delete p.atriumCompat; },
    () => add({id: R.pick([...p.documents.map(x => x.id), ...p.library.map(x => x.id)]), kind: "via", x: 1, y: 1, diameter: .5}),
    () => { if (some && d !== some.d) { some.d.items.splice(some.d.items.indexOf(some.it), 1); add(some.it); } },
    () => add({id: nid("frame"), kind: "textframe", role: "frame", x: 0, y: 0, w: 10, h: 10, text: "t"}), () => { if (some) some.d.items.splice(some.d.items.indexOf(some.it), 1); },
    () => {
      p.name = "Repaired"; delete p.atriumCompat; const orig = fixture(); for (const def of orig.library) if (!p.library.some(x => x.id === def.id)) p.library.push(def);
      for (const doc of p.documents) {
        const o = orig.documents.find(x => x.id === doc.id); if (o) doc.kind = o.kind;
        doc.items = doc.items.filter(i => { try { A.validate({...clone(orig), documents: [{...clone(doc), items: [clone(i)]}]}); return true; } catch { return false; } });
      }
      const h = hatch(); if (h && !h.items.some(i => i.id === "ht")) h.items.push({id: "ht", kind: "track", points: [[0, 0], [1, 1]], width: .2, layer: "Top", sourcePour: "hp"});
    }
  ])();
}
function hostile(b) {
  const h = clone(b), op = R.pick(h.ops), r = R.rand();
  if (r < .15) op.v = JSON.parse('{"__proto__": {"polluted": 1}}');
  else if (r < .3) op.o = "bad id with spaces"; else if (r < .4) op.ts.c = 2 ** 60; else if (r < .5) op.t = "teleport";
  else if (r < .6) op.f = JSON.parse('{"constructor": 1}'); else if (r < .7) op.ts.r = "mallory"; else if (r < .8) op.n = -1;
  else if (r < .9) h.ops = "nope"; else op.k = "__proto__"; return h;
}
const totals = {refreshed: 0, rebuilt: 0, batches: 0, rejected: 0, scopedCommits: 0, structural: 0, sameOps: 0, differentOps: 0, hiddenStates: 0, fallbackCommits: 0};
function run(seed) {
  R.reset(seed); uid = 0; const base = fixture(); const author = C.create({replica: "a", project: base}), forger = C.create({replica: "m", project: base});
  const S = C.create({replica: "s", project: base}), F = C.create({replica: "f", project: base, incremental: false});
  const editor = clone(base), tS = clone(base), tF = clone(base), sent = [], trace = []; U.reset(); U.mark(editor); let cursor = J.itemEdits(editor).cursor;
  const fail = msg => assert.fail(msg + " (seed " + seed + ")\n  reproduce: node tests/project/collab-scoped-equivalence.cjs --seeds " + seed + " --verbose"
    + (verbose ? "\n" + trace.slice(-25).join("\n") : ""));
  const syncAuthor = touched => { author.preparePatch(editor, touched).apply(); J.record(editor); cursor = J.itemEdits(editor, null, true).cursor; };
  function deliver(b, who) {
    let a, b1, e1, e2; try { a = S.receive(clone(b), {author: who}); } catch (e) { e1 = e.message; }
    try { b1 = F.receive(clone(b), {author: who}); } catch (e) { e2 = e.message; } if (e1 !== e2) fail("scoped and full replicas disagree: " + e1 + " / " + e2);
    totals.batches++; if (e1) { totals.rejected++; return; }
    S.preparePatch(tS, a.touched).apply(); F.patch(tF, b1.touched, undefined, {full: true}); const ps = C.canon(S.project()), pf = C.canon(F.project());
    if (ps !== pf) fail("scoped view differs from complete materialisation");
    if (S.hiddenCount() !== F.hiddenCount()) fail("different objects set aside: " + S.hiddenCount() + " / " + F.hiddenCount()); if (S.hiddenCount()) totals.hiddenStates++;
    if (C.canon(tS) !== C.canon(tF)) fail("scoped patch plan differs from complete sync"); if (C.canon(tS) !== ps) fail("patched editor differs from replica");
  }
  for (let step = 0; step < STEPS; step++) {
    const r = R.rand();
    if (r < .45) {
      if (C.canon(author.project()) !== C.canon(editor)) {
        const held = shownIds(editor), shown = shownIds(author.project());
        fail("author replica and editor disagree before edit (replica " + JSON.stringify([...shown].filter(id => !held.has(id)).slice(0, 8))
          + ", editor " + JSON.stringify([...held].filter(id => !shown.has(id)).slice(0, 8)) + ")");
      }
      const kind = editorEdit(editor); if (!kind) continue; J.record(editor); const range = J.itemEdits(editor, cursor, true);
      const reference = C.create({replica: "a", snapshot: author.snapshot(), resume: true}); reference.hiddenCount();
      if (C.canon(reference.project()) !== C.canon(author.project())) fail("snapshot materialises differently");
      const full = reference.commit(clone(editor)), b = author.commit(editor, {updates: range.updates, structure: range.structure});
      if (b?.related?.length) syncAuthor(b.related); else cursor = J.itemEdits(editor, null, true).cursor; if (range.updates) totals.scopedCommits++; else totals.fallbackCommits++;
      if (range.structure?.length) totals.structural++; if (C.canon(author.project()) !== C.canon(reference.project())) fail("scoped commit (" + kind + ") differs from full diff");
      if (!author.hiddenCount() && C.canon(author.project()) !== C.canon(editor)) {
        const x = author.project(), keys = new Set([...Object.keys(x), ...Object.keys(editor)]);
        fail("author replica differs from editor after " + kind + ": " + [...keys].filter(k => C.canon(x[k]) !== C.canon(editor[k])).join(", "));
      }
      if (C.canon(b) === C.canon(full)) totals.sameOps++;
      else { totals.differentOps++; if (!["reorder", "move-doc", "mixed"].includes(kind)) fail("scoped " + kind + " stamps different ops"); }
      trace.push(step + " author " + kind + " " + (b?.ops.length || 0) + " ops"); if (b) sent.push([b, "a"]);
    } else if (r < .7) {
      const p = forger.project(); forgedEdit(p);
      const b = R.rand() < .15 && forger.hiddenCount() ? forger.discardHidden()
        : R.rand() < .1 && forger.canUndo() ? forger.undo() : R.rand() < .05 && forger.canRedo() ? forger.redo() : forger.commit(p);
      trace.push(step + " forger " + (b?.ops.length || 0) + " ops"); if (b) { if (R.rand() < .3) sent.push([hostile(b), "m"]); sent.push([b, "m"]); }
    } else if (r < .78 && author.canUndo()) {
      const b = R.rand() < .8 ? author.undo() : author.redo();
      if (b) {
        syncAuthor(author.touches(b)); sent.push([b, "a"]); trace.push(step + " author undo/redo");
        if (C.canon(author.project()) !== C.canon(editor)) fail("author editor differs after undo/redo");
      }
    }
    while (sent.length && R.rand() < .7) {
      const [b, who] = sent.splice(R.int(0, sent.length - 1), 1)[0]; deliver(b, who); if (R.rand() < .05) deliver(b, who);
      try {
        const other = who === "a" ? forger : author, res = other.receive(clone(b), {author: who});
        if (other === author) { syncAuthor(res.touched); if (C.canon(author.project()) !== C.canon(editor)) fail("author editor differs after patch"); }
      } catch { /* hostile copies */ }
    }
  }
  for (const [b, who] of sent) deliver(b, who); totals.refreshed += S.stats().refreshed; totals.rebuilt += S.stats().rebuilt;
}
const failures = [];
for (const seed of seeds) {
  try { run(seed); } catch (e) {
    failures.push(seed + ": " + e.message.split("\n").slice(0, verbose ? 40 : 2).join("\n    ")); if (seeds.length === 1) { console.error(verbose ? e.stack : e.message); process.exit(1); }
  }
}
U.reset(); if (failures.length) { console.error("collab-scoped-equivalence: " + failures.length + " of " + seeds.length + " seeds failed:\n  " + failures.join("\n  ")); process.exit(1); }
assert.ok(totals.rejected && totals.hiddenStates && totals.structural && totals.refreshed > totals.batches / 4);
console.log("collab-scoped-equivalence: ok (" + seeds.length + " seeds, " + STEPS + " steps; " + Object.entries(totals).map(([k, v]) => k + " " + v).join(", ") + ")");
