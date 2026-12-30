"use strict";
// Assembly variants + board revisions: content-addressed store, native folder revisions,
// per-variant outputs, title block fields, released read-only gate, compare, and headless commands.
const assert = require("node:assert/strict"); const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {loadApp, encode, decode, partByRef: part, variantKey: key, mcpCall, withGlobals, checkThrows} = require("../support/project-test.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
loadApp("@fab", "@revisions", "@commands", "sexpr", "kicad-export", "kicad-schematic", "ipc2581", "panel", "waivers",
  "drc-waivers", "output-jobs", "release", "sch-objects", "hierarchy", "sch-appearance", "diff", "format-2-upgrades", "translator-provenance", "atrium-api", "scripting", "history-edits");
const A = Waffle, V = WaffleVariants, RV = WaffleRevisions, P = WaffleProposal, M = WaffleFormat2Model;
const example = () => WaffleParts.example(), date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0));
const same = (a, b) => WaffleDiff.compare(a, b, {validate: false, geometry: false}).summary.identical; const runCmd = (p, cmd, args = {}) => WaffleCommandsHeadless.run(p, cmd, args);
const prop = (a, b, o) => P.build(a, b, o).proposal, chk = (q, pr, o) => P.applyChecked(q, pr, {validate: A.validate, ...o});
const portion = (pr, keep) => ({...pr, ops: pr.ops.filter(keep)}), r1 = q => part(q.documents[0], "R1");
const freeze = (q, o) => RV.freeze(q, {date, ...o}), nextRev = (q, from = null, o) => RV.newFrom(q, from, {date, ...o});
function assertRunReuse(p, beforeStore, a, b, editedIds) {
  const afterStore = p.revisionStore, after = RV.reach(afterStore, b.root); const runs = hs => [...hs].filter(h => afterStore[h]?.[0] === "r" || beforeStore[h]?.[0] === "r");
  const shared = runs(RV.reach(beforeStore, a.root)).filter(h => after.has(h)), added = runs(after).filter(h => !Object.hasOwn(beforeStore, h));
  assert.ok(shared.length > 0 && added.length >= editedIds.length && added.length <= 2 * editedIds.length + 2);
  for (const id of editedIds) assert.ok(added.some(h => afterStore[h].includes(id)), id); assert.ok(added.some(h => afterStore[h].includes("revision")));
}
require("../support/async-suite.cjs")(async () => {
  // 1. Duplicate label A after merge: status change targets one entry by ID
  {
    const q = example(), other = A.clone(q), left = freeze(q), right = freeze(other); q.revisions.push(right); Object.assign(q.revisionStore, other.revisionStore); A.validate(q);
    assert.throws(() => RV.setStatus(q, "A", "obsolete"), /ambiguous/); runCmd(q, "set_revision_status", {revision: right.id, status: "obsolete"});
    assert.deepEqual([q.revision.status, left.status, right.status], ["released", "released", "obsolete"]);
    RV.setStatus(q, left.id, "obsolete"); assert.equal(q.revision.status, "obsolete");
    delete q.revision.id; RV.setStatus(q, right.id, "released"); assert.equal(q.revision.status, "obsolete");
    q.revisions.pop(); RV.setStatus(q, left.id, "released"); assert.equal(q.revision.status, "released");
  }

  // 2. Work held across untracked -> first draft -> switch -> release -> legacy working record
  {
    const PS = WaffleProjectSession, letters = p => RV.list(p).map(r => r.letter + ":" + r.status);
    const open = p => {
      const s = PS.create(p, p.documents[0].id);
      const host = {activeProjectId: () => s.id, session: () => s, projectEpoch: () => s.projectEpoch, project: () => s.project,
        currentId: () => s.current, doc: () => s.project.documents[0], edit: fn => fn()};
      const held = PS.holdDraft(host), cmd = PS.command(host); return {host, current: () => { const sm = !!held(); assert.equal(cmd.isCurrent(), sm); return sm; }};
    };
    const p = example(), {host, current} = open(p), untracked = WaffleRevisionRecord.draftState(p), first = RV.start(p, {date}), tracked = PS.holdDraft(host);
    assert.deepEqual([current(), WaffleRevisionRecord.returnsToDraft(untracked, p), WaffleRevisionRecord.returnsToDraft(WaffleRevisionRecord.draftState(p), p)], [true, false, true]);
    nextRev(p); assert.deepEqual([current(), !!tracked()], [false, false]); RV.switchTo(p, first.id, {date}); assert.deepEqual([current(), tracked() !== null], [false, true]);
    const q = example(), releasing = open(q); freeze(q); assert.ok(releasing.current());
    delete q.revision; const elsewhere = open(q); nextRev(q, "A"); assert.deepEqual([elsewhere.current(), letters(q)], [false, ["A:released", "B:draft"]]);
    const old = example(); old.revision = {letter: "A", status: "draft"}; const older = open(old); RV.relabel(old, "working", "C"); const relabelled = open(old);
    freeze(old); RV.setStatus(old, old.revision.id, "obsolete"); assert.ok(old.revision.id && older.current() && relabelled.current());
    old.revision = {letter: "D", status: "draft"}; assert.ok(!older.current());
  }

  // 3. Hierarchical selection, deduplicated snapshots, pairs, BOM, release pins, cycles & parked drafts
  {
    const S = WaffleProjectSelection, instrument = A.project("Instrument"), main = A.project("Main"), card = example();
    const compact = V.create(instrument, {name: "Compact"}), low = V.create(main, {name: "Lite"}), lite = V.create(card, {name: "Lite"});
    V.setParts(card, lite.id, [key(card, "U1")], {fitted: false}); V.setActive(card, lite.id);
    const a = freeze(card); nextRev(card); r1(card).value = "22k"; const b = freeze(card); nextRev(card);
    const original = JSON.stringify(card), root = {project: instrument, variant: compact.id}, child = {id: "main", project: main, variant: low.id};
    const links = ver => ({owner}) => owner === instrument ? [child] : owner === main
      ? ["left", "right", "spare"].map(id => ({id, project: card, revision: ver, variant: id === "spare" ? lite.id : null})) : [];
    const before = S.resolve(root, {children: links(a.id)}), after = S.resolve(root, {children: links(b.id)});
    assert.deepEqual([before.map(s => s.variant?.id ?? null), before[2].project === before[3].project, before[2].project.documents === before[4].project.documents,
      r1(before[2].project).value, r1(after[3].project).value], [[compact.id, low.id, null, null, lite.id], true, true, r1(RV.designOf(card, a.id)).value, "22k"]);
    const slots = [["main", "left"], ["main", "right"], ["main", "spare"]], repeated = S.pairs(before, after).find(g => g.positions.length === 3);
    assert.deepEqual(repeated.positions.map(x => x.path), slots); const swapped = S.resolve(root, {children: s => links(a.id)(s).map(l => l.id === "left" ? {...l, variant: lite.id} : l)});
    const unchanged = S.pairs(before, swapped).find(g => g.positions.length === 3); assert.ok(same(unchanged.before, unchanged.after) && !same(repeated.before, repeated.after));
    assert.deepEqual(unchanged.positions.filter(o => o.beforeVariant !== o.afterVariant), [{path: ["main", "left"], beforeVariant: null, afterVariant: lite.id}]);
    const sep = S.pairs(before.slice(0, 3), after.slice(0, 2).concat(after.slice(3)));
    assert.deepEqual([sep.filter(g => !g.after).flatMap(g => g.positions.map(o => o.path)), sep.filter(g => !g.before).flatMap(g => g.positions).length], [[["main", "left"]], 2]);
    const bill = RV.bom(instrument, {variant: compact.id, children: links(a.id)});
    assert.deepEqual([bill.parts, bill.lines.flatMap(l => l.occurrences).filter(o => o.ref === "U1").map(o => o.path),
      bill.notFittedOccurrences.filter(o => o.ref === "U1"), RV.bom(card, {revision: a.id}).variant, RV.bom(card, {revision: "working"}).variant.id],
      [3 * RV.bom(card, {revision: a.id}).parts - 1, slots.slice(0, 2), [{path: ["main", "spare"], ref: "U1"}], null, lite.id]);
    const frozen = args => runCmd(card, "variant_bom", {revision: a.id, ...args}), base = frozen({}), chosen = frozen({variant: lite.id});
    assert.deepEqual([base.variant, frozen({variant: null}), frozen({variant: ""}), chosen.total, chosen.not_fitted, frozen({variant: "Lite"}), runCmd(card, "variant_bom").variant],
      ["base design", base, base, base.total - 1, ["U1"], chosen, "Lite"]);
    const live = A.clone(card); V.setActive(live, null); V.setParts(live, lite.id, [key(live, "U1")], {fitted: true});
    assert.deepEqual(runCmd(live, "variant_bom", {revision: a.id, variant: lite.id}), chosen);
    const hasChip = s => WaffleSTEP.model(s.project, s.project.documents[1].id).parts.some(p => p.ref === "U1"); assert.deepEqual([hasChip(before[2]), hasChip(before[4])], [true, false]);
    const job = WaffleOutputJobs.run(before[4].project, {name: "Pinned base", outputs: [{kind: "pnp", options: {variant: null}}]}, {date});
    assert.ok(job.files.some(f => /\bU1\b/.test(typeof f.data === "string" ? f.data : decode(f.data))) && JSON.stringify(card) === original);
    const pin = {id: "card", project: card, revision: a.id, variant: null};
    const inspect = (patch, release = true) => S.resolve(root, {release, children: s => s.owner === instrument ? [{...pin, ...patch}] : []});
    assert.equal(inspect({})[1].revision.root, a.root);
    checkThrows([[{revision: "working"}, true, /released revision ID/], [{revision: a.letter}, true, /released revision ID/],
      [{revision: null}, true, /released revision ID/], [{variant: undefined}, true, /variant ID/], [{variant: "Lite"}, true, /variant ID/],
      [{revision: {...a, root: b.root}}, true, /snapshot/], [{revision: "missing"}, false, /no revision/],
      [{variant: "missing"}, false, /no assembly variant/], [{project: null}, true, /Missing project/]].map(([patch, rel, re]) => [() => inspect(patch, rel), re]));
    checkThrows([[() => S.resolve(root, {children: () => [child, child]}), /unique ID/],
      [() => S.resolve(root, {children: s => s.owner === instrument ? [child] : [{...root, id: "back"}]}), /cycle/],
      [() => S.resolve(root, {children: () => [{id: "reopened", project: {...instrument}}]}), /cycle/]]);
    const chain = Array.from({length: 200}, (_, i) => ({id: String(i), project: A.project("Stage")}));
    assert.equal(S.resolve(chain[0], {children: s => chain.slice(s.path.length + 1, s.path.length + 2)}).length, chain.length);
    const first = RV.working(card).id, second = nextRev(card).id; r1(card).value = "33k"; nextRev(card); r1(card).value = "47k";
    const drafts = S.resolve(root, {children: s => s.owner === instrument
      ? [{...pin, id: "one", revision: first}, {...pin, id: "two", revision: second}, {...pin, id: "live", revision: "working"}] : []});
    assert.deepEqual([drafts.slice(1).map(s => s.revision?.id ?? null), drafts.slice(1).map(s => r1(s.project).value)], [[first, second, null], ["22k", "33k", "47k"]]);
    const forged = A.clone(card), mis = RV.find(forged, first); mis.status = "released"; card.revisionsUnavailable = [{id: b.id, reason: "missing pack"}];
    checkThrows([[() => inspect({revision: first}), /released revision ID/], [() => inspect({project: forged, revision: {id: first, root: mis.root}}), /not released/i],
      [() => RV.bom(instrument, {children: links(b.id)}), /missing pack/]]);
  }

  // 4. Slash paths, order-independent BOM, manufacturer-scoped MPN, sha256, letter series
  {
    const root = A.project("Rack"), carrier = A.project("Carrier"), card = example(); const lite = V.create(card, {name: "Lite"}), pro = V.create(card, {name: "Pro"}); pro.id = "Lite";
    V.setParts(card, lite.id, [key(card, "U1")], {fitted: false}); V.setParts(card, pro.id, [key(card, "R1")], {fitted: false}); V.setActive(card, lite.id);
    const rev = freeze(card).id, frozen = RV.designOf(card, rev); nextRev(card); part(card.documents[0], "R2").value = "470k";
    const choices = [[{}, card, lite.id], [{variant: null}, card, null], [{revision: rev}, frozen, null], [{revision: rev, variant: "Lite"}, frozen, pro]]
      .map(([options, source, variant]) => {
        const {parts, dnp} = WaffleBOM.collect(source, {variant}); return {options, expected: [...parts.map(e => [e.ref, e.comment]), ...dnp.map(e => [e.ref])]};
      });
    const sorted = rows => rows.map(r => JSON.stringify(r)).sort();
    for (const left of choices) for (const right of choices) {
      const slots = [["a/b", "c", left], ["a", "b/c", right]];
      const bill = order => RV.bom(root, {children: s => s.owner === root ? order.map(([id]) => ({id, project: carrier}))
        : s.owner === carrier ? [(() => { const [, id, c] = slots.find(([p]) => p === s.path[0]); return {id, project: card, ...c.options}; })()] : []});
      const res = bill(slots); assert.deepEqual(bill([...slots].reverse()), res);
      const rows = [...res.lines.flatMap(l => l.occurrences.map(o => [o.path, [o.ref, l.comment]])), ...res.notFittedOccurrences.map(o => [o.path, [o.ref]])];
      assert.deepEqual(sorted(rows), sorted(slots.flatMap(([a, b, c]) => c.expected.map(row => [[a, b], row]))));
    }
    const parent = A.project("Instrument"), placements = ["Alpha", "Beta"].map(id => {
      const prj = example(), src = V.create(prj, {name: "Source"});
      V.setParts(prj, src.id, [key(prj, "R1")], {params: {Manufacturer: id, MPN: "Shared-123"}}); V.setParts(prj, src.id, [key(prj, "U1")], {fitted: false});
      return {id, project: prj, variant: src.id, revision: freeze(prj).id};
    });
    placements.push({...placements[0], id: "Spare"});
    const combined = links => RV.bom(parent, {release: true, children: s => s.owner === parent ? links : []}), bill = combined(placements);
    assert.deepEqual([bill.lines.filter(l => l.mpn === "Shared-123").map(l => [l.manufacturer, l.quantity]), combined([...placements].reverse())], [[["Alpha", 2], ["Beta", 1]], bill]);
  }
  // A placement of a project with several boards counts the parts of its own board only.
  {
    const parent = A.project("Instrument"), pair = example(), main = pair.documents[1];
    const panel = {...A.clone(main), id: "front-panel", name: "Front panel", items: [{...A.clone(part(main, "R1")), id: "panel-r", ref: "R90", link: undefined}]};
    pair.documents = [main, panel]; const revision = freeze(pair).id, place = (id, board) => ({id, project: pair, revision, variant: null, board});
    const refs = links => RV.bom(parent, {release: true, children: s => s.owner === parent ? links : []}).lines
      .flatMap(l => l.occurrences.map(o => o.path[0] + " " + o.ref)).sort();
    const own = main.items.filter(i => i.kind === "part").map(i => i.ref);
    assert.deepEqual(refs([place("front", panel.id)]), ["front R90"]);
    assert.deepEqual(refs([place("a", main.id), place("front", panel.id), place("b", main.id)]),
      [...own.map(r => "a " + r), ...own.map(r => "b " + r), "front R90"].sort());
    assert.throws(() => refs([place("a", "gone")]), /no board gone/);
  }
  for (const [input, hex] of [["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"], ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["Ω µ 😀", "598b851eaefcf3b4a2c4abc1247b2a15b92bd3a1e6da3e5d5a3ba6bfc0a62010"], ["a".repeat(1000), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"]
  ]) assert.equal(RV.sha256(input), hex);
  assert.deepEqual([0, 1, 7, 8, 19, 20, 21].map(RV.letterAt), ["A", "B", "H", "J", "Y", "AA", "AB"]);
  {
    const labelled = (working, frozen, legacy = []) => ({revision: working ? {letter: working, status: "draft"} : undefined,
      revisions: frozen.map((letter, i) => ({id: "r" + i, letter, status: "released", root: "0".repeat(32)})),
      ...(legacy.length ? {releaseDescriptors: legacy.map((letter, i) => ({id: "old" + i, letter}))} : {})});
    for (const [w, f, next, leg] of [[null, [], "A"], ["A", [], "B"], ["B", ["1", "A"], "C"], ["Y", ["W"], "AA"], ["3", ["1", "2"], "4"],
      ["2", ["1", "3"], "4"], ["1", ["3", "2"], "4"], ["9", ["10"], "11"], ["1.1", [], "1.2"], ["1.2", ["1.10", "1.9"], "1.11"],
      ["1.9", ["2.1"], "2.2"], ["A-1", [], "A-2"], ["A.9", ["A.8"], "A.10"], ["B", [], "D", ["C"]], [null, [], "2", ["1"]]]) {
      const q = labelled(w, f, leg); assert.deepEqual([RV.nextLetter(q), RV.start({...q, revision: undefined}, {letter: next}).letter], [next, next]);
    }
    assert.throws(() => RV.start(labelled(null, [], ["C"]), {letter: "c"}), /Rev C already exists.*\(D\)/);
  }

  // 5. Model: start, freeze, content-addressed store, upgrades, damage, incremental reuse, label resolution, big board
  const nativeCAD = require("../support/native-cad.cjs"), p = A.validate(nativeCAD.nativeCAD("sample-sensor"));
  assert.deepEqual([RV.working(p), WaffleRevisionRecord.locked(p), RV.nextLetter(p), RV.fields(p)], [null, false, "A", {}]); RV.start(p, {notes: "First board", date});
  const {id: openId, ...open} = RV.working(p);
  assert.ok(openId); assert.deepEqual([open, RV.fields(p).Revision, RV.fields(p).RevisionStatus], [{letter: "A", status: "draft", date: "2026-11-19", notes: "First board"}, "A", "Draft"]);
  assert.throws(() => RV.start(p), /started already/); const designBefore = A.clone(RV.frozenDesign(p, date)), a = freeze(p, {time: date});
  assert.deepEqual([a.letter, a.status, a.date, WaffleRevisionRecord.locked(p), p.revision.status], ["A", "released", "2026-11-19", true, "released"]);
  assert.match(a.root, /^[0-9a-f]{32}$/); RV.validate(p); A.validate(p); const storeA = RV.storeStats(p);
  assert.ok(storeA.chunks === a.stored.chunks && storeA.chunks > 3 && same(RV.designOf(p, "A"), designBefore) && same(RV.designOf(p, a.id), designBefore));
  {
    const snap = RV.decode(p.revisionStore, a.root), kinds = [...snap.files.keys()].map(f => f.replace(/.*\./, "."));
    assert.deepEqual([[...new Set(kinds)].sort(), kinds.filter(k => k === ".wlib").length], [[".waffle", ".wlib", ".wpcb", ".wsch"], p.library.length]);
    assert.ok(!decode(snap.files.get(snap.manifestPath)).includes("boardRevision.") && !("revisions" in RV.designOf(p, "A")) && !("revisionStore" in RV.designOf(p, "A")));
    const raised = WaffleFormat2Upgrades.create("2.1", [["2.0", val => ({...val, records: val.records.map(r => r.kind === "part" && typeof r.ref === "string" ? {...r, ref: r.ref + "-up"} : r)})]]);
    assert.ok(part(M.projectOfFiles(snap.files, snap.manifestPath, {upgrades: raised}).documents.find(d => d.kind === "pcb"), "R1-up"));
    assert.ok(part(RV.designOf(p, "A").documents.find(d => d.kind === "pcb"), "R1"));
    const q = A.clone(p), h = Object.keys(q.revisionStore).find(k => q.revisionStore[k][0] === "r" && q.revisionStore[k].includes("R1"));
    q.revisionStore[h] = q.revisionStore[h].replace("R1", "R9"); assert.throws(() => RV.designOf(q, "A"), /damaged/);
    delete q.revisionStore[h]; assert.throws(() => RV.designOf(q, "A"), /missing a chunk/);
  }
  checkThrows([[() => RV.freeze(p), /already released/], [() => RV.setNotes(p, "x"), /frozen/], [() => RV.newFrom(p, null, {letter: "A"}), /already exists/]]);
  const b = nextRev(p, null, {notes: "Swap R2"}); assert.deepEqual([b.letter, b.status, b.from, WaffleRevisionRecord.locked(p)], ["B", "draft", "A", false]);
  const boardR2 = part(p.documents[1], "R2"), sheetR2 = part(p.documents[0], "R2"); boardR2.x += 2.54; sheetR2.value = "4.7k";
  const afterEdit = A.clone(RV.frozenDesign(p, date)), previousStore = {...p.revisionStore}, bytesBefore = RV.storeStats(p).bytes, rb = freeze(p);
  assert.ok(rb.stored.chunks < storeA.chunks && RV.storeStats(p).bytes - bytesBefore < storeA.bytes / 2 && same(RV.designOf(p, "A"), designBefore) &&
    same(RV.designOf(p, "B"), afterEdit) && !same(RV.designOf(p, "A"), afterEdit));
  assertRunReuse(p, previousStore, a, rb, [boardR2.id, sheetR2.id]);
  {
    const q = example(), first = freeze(q, {letter: "2"}); nextRev(q, null, {letter: "REV2"}); part(q.documents[0], "R2").value = "4.7k";
    const second = freeze(q), cmp = after => RV.headless("compare_revisions", q, {before: first.id, after});
    assert.deepEqual([cmp("REV2").total > 0, nativeCAD.nativeRoundTrip(p, rb.id).revision.letter, cmp(" rev2 "), RV.find(q, {id: "deleted", letter: "REV2"})], [true, "B", cmp(second.id), null]);
    for (const ref of ["Rev 2", "revision2", "Revision 2"]) assert.equal(RV.find(q, ref), first); const draft = {...first, id: "REV2", status: "draft"}; q.revisions.push(draft);
    assert.deepEqual([RV.find(q, "REV2"), RV.find(q, first.id)], [draft, first]); checkThrows([[() => cmp("2"), /ambiguous/], [() => RV.newFrom(q, "Rev 2"), /ambiguous/]]);
    draft.letter = "rev2"; assert.equal(RV.find(q, "Rev REV2"), second); assert.throws(() => cmp("Rev2"), /ambiguous/);
  }
  {
    const q = example(); RV.start(q, {letter: "2", date}); const openD = nextRev(q, null, {letter: "REV2"}), parked = q.revisions[0]; part(q.documents[0], "U1").dnp = true;
    const run = (n, rev) => runCmd(q, n, {revision: rev}), live = run("variant_bom"); assert.deepEqual([live.total, run("variant_bom", "Rev 2").total], [6, 7]);
    for (const ref of ["REV2", " rev2 ", "Revision REV2", openD.id, {id: openD.id}, {letter: "REV2"}]) {
      assert.deepEqual(run("variant_bom", ref), live); for (const name of ["delete_revision", "switch_revision"]) assert.throws(() => run(name, ref), /open draft/);
    }
    assert.throws(() => run("variant_bom", {id: openD.id, root: parked.root}), /no longer matches/); assert.deepEqual(q.revisions, [parked]); openD.id = "2";
    assert.deepEqual([run("variant_bom", "2"), run("delete_revision", parked.id)], [live, {deleted: "2"}]);
  }
  {
    const big = A.clone(p), brd = big.documents[1];
    for (let i = 0; i < 4000; i++) brd.items.push({id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % 50), points: [[i * .1, 0], [i * .1, 5]]});
    delete big.revision; delete big.revisions; delete big.revisionStore; RV.start(big, {date});
    const oldD = A.clone(RV.frozenDesign(big, date)), r1s = freeze(big), oldStore = {...big.revisionStore};
    nextRev(big); const tr = brd.items.find(i => i.id === "t2000"); tr.points = [[1, 1], [2, 2]]; const newD = A.clone(RV.frozenDesign(big, date)), r2 = freeze(big);
    assert.ok(r2.stored.chunks <= 8 && r2.stored.bytes < r1s.stored.bytes / 20 && same(RV.designOf(big, r1s.id), oldD) && same(RV.designOf(big, r2.id), newD));
    assertRunReuse(big, oldStore, r1s, r2, [tr.id]);
  }

  // 6. Status, start from older, GC, unloaded store, packPlan, scattered repacking, multi-drafts
  RV.setStatus(p, "A", "obsolete"); assert.equal(RV.find(p, "A").status, "obsolete"); assert.throws(() => RV.setStatus(p, "A", "draft"), /released or obsolete/);
  RV.setStatus(p, "A", "released"); nextRev(p); assert.equal(RV.working(p).letter, "C"); r1(p).value = "draft edit"; nextRev(p, "A");
  assert.deepEqual([RV.working(p).letter, RV.working(p).from, RV.find(p, "C").status, RV.list(p).length,
    r1(p).value, part(p.documents[0], "R2").value, r1(RV.designOf(p, "C")).value, RV.gc(p)],
    ["D", "A", "draft", 3, r1(example()).value, part(example().documents[0], "R2").value, "draft edit", 0]);
  A.validate(p);
  { const q = A.clone(p); q.revisions.pop(); assert.ok(RV.gc(q) > 0); RV.designOf(q, "A"); }
  {
    const q = A.clone(p); delete q.revisionStore; RV.validate(q);
    checkThrows([() => RV.designOf(q, "A"), () => RV.compare(q, "A"), () => RV.newFrom(q, "A"), () => RV.newFrom(q),
      () => RV.switchTo(q, "C"), () => RV.freeze(q), () => RV.packPlan(q)].map(f => [f, /not loaded yet/]));
  }
  {
    const line = (q, h) => h.length + q.revisionStore[h].length + 2;
    const packOf = (q, hashes) => ({ref: {sha256: RV.sha256(hashes.join()), mediaType: "application/vnd.waffle.revision-chunks+gzip", byteLength: hashes.reduce((n, h) => n + line(q, h), 0)}, hashes});
    const kept = pl => ({chunks: pl.chunks, keep: pl.keep, drop: pl.drop}), first = RV.packPlan(p), live = new Set(); for (const r of RV.list(p)) RV.reach(p.revisionStore, r.root, live);
    assert.deepEqual([first.chunks.map(([h]) => h), first.keep, first.drop, Object.values(first.entries)], [[...live].sort(), [], [], RV.list(p).map(() => ({keep: [], fresh: true}))]);
    const saved = Object.freeze(packOf(p, first.chunks.map(([h]) => h)));
    assert.deepEqual([kept(RV.packPlan(p, [saved])), Object.values(RV.packPlan(p, [saved]).entries)],
      [{chunks: [], keep: [saved.ref], drop: []}, RV.list(p).map(() => ({keep: [saved.ref.sha256], fresh: false}))]);
    const q = A.clone(p); q.revisions.pop(); RV.gc(q); assert.deepEqual(kept(RV.packPlan(q, [saved])), {chunks: [], keep: [saved.ref], drop: []});
    const extra = Object.keys(p.revisionStore).slice(0, 3), withDead = A.clone(p), dead = [];
    for (let i = 0; i < 40; i++) { const t = "v" + JSON.stringify("dead " + i + " ".repeat(2000)), h = RV.chunkHash(t); withDead.revisionStore[h] = t; dead.push(h); }
    const mostlyDead = packOf(withDead, [...extra, ...dead]), plan = RV.packPlan(withDead, [mostlyDead]);
    assert.deepEqual([plan.keep, plan.drop, plan.chunks.map(([h]) => h)], [[], [mostlyDead.ref], [...live].sort()]);
    const broken = A.clone(p); delete broken.revisionStore[RV.list(p)[0].root]; assert.throws(() => RV.packPlan(broken, [saved]), /missing a chunk/);
  }
  {
    const q = Waffle.project("Scattered", []); q.documents = Array.from({length: 20}, (_, i) => Waffle.sheet("pcb", "Board " + i)); freeze(q);
    const chunks = RV.packPlan(q).chunks, stage = rows => M.stageRevisionPacks({payloads: new Map()}, rows);
    const split = Array.from({length: 32}, (_, i) => stage(chunks.filter((_, j) => j % 32 === i))[0]), repack = RV.packPlan(q, split), next = stage(repack.chunks);
    assert.deepEqual([next.length, repack.drop, RV.packPlan(q, split.filter(x => repack.keep.includes(x.ref)).concat(next)).chunks], [1, split.map(x => x.ref), []]);
  }
  {
    const q = example(); RV.start(q, {letter: "1", date}); freeze(q); let packs = [];
    const save = () => {
      const plan = RV.packPlan(q, packs), keep = new Set(plan.keep.map(r => r.sha256)); packs = packs.filter(x => keep.has(x.ref.sha256));
      if (plan.chunks.length) packs.push({ref: {sha256: RV.sha256(plan.chunks.map(([h]) => h).join()) + RV.sha256("x"), mediaType: "application/vnd.waffle.revision-chunks",
        byteLength: plan.chunks.reduce((n, [h, t]) => n + h.length + t.length + 2, 0)}, hashes: plan.chunks.map(([h]) => h)});
      const store = Object.fromEntries([...new Set(packs.flatMap(x => x.hashes))].map(h => [h, q.revisionStore[h]]));
      for (const r of RV.list(q)) { RV.reach(store, r.root, new Set(), true); RV.designOf({...q, revisionStore: store}, r.id); } RV.validate(q);
    };
    save(); const val = () => r1(q).value; nextRev(q); r1(q).value = "two"; save(); const two = RV.working(q).id; nextRev(q); save();
    assert.deepEqual([RV.working(q).letter, RV.find(q, "2").status, val()], ["3", "draft", "two"]);
    r1(q).value = "three"; const sheet = q.documents[0], untouched = part(sheet, "R2"); q.name = "Renamed board"; const before = A.clone(q); RV.switchTo(q, "2"); save();
    assert.deepEqual([RV.working(q).letter, RV.working(q).id, val(), RV.find(q, "3").status, r1(RV.designOf(q, "3")).value, q.name, q.id,
      q.documents[0] === sheet, part(sheet, "R2") === untouched, RV.nextLetter(q)], ["2", two, "two", "draft", "three", "Renamed board", before.id, true, true, "4"]);
    checkThrows([[() => RV.switchTo(q, "1"), /not a draft/], [() => RV.relabel(q, "working", "3"), /already exists/], [() => RV.relabel(q, "1", "9"), /not a draft/]]);
    RV.relabel(q, "working", "2.1"); RV.relabel(q, "3", "3.1"); assert.deepEqual([RV.working(q).letter, RV.find(q, "3.1").status], ["2.1", "draft"]);
    RV.relabel(q, "3.1", "3"); RV.relabel(q, "working", "2"); const c = RV.compare(q, "3", "working");
    assert.deepEqual([r1(c.before).value, r1(c.after).value, c.from.startsWith("Rev 3 · Draft"), c.to], ["three", "two", true, "Rev 2 (open draft)"]);
    assert.ok(!WaffleDiff.compare(RV.designOf(q, "1"), RV.designOf(q, "3"), {validate: false}).summary.identical);
    const undone = A.clone(before); undone.revisionStore = q.revisionStore; Object.assign(q, undone); for (const k of Object.keys(q)) if (!(k in undone)) delete q[k];
    save(); assert.deepEqual([RV.working(q).letter, val()], ["3", "three"]); RV.switchTo(q, "2"); save(); nextRev(q); save(); assert.equal(RV.working(q).letter, "4");
    const r3 = RV.freezeEntry(q, "3", {date, notes: "Bench"}); save();
    assert.deepEqual([r3.status, r3.notes, RV.designOf(q, "3").revision.status, r1(RV.designOf(q, "3")).value], ["released", "Bench", "released", "three"]);
    checkThrows([[() => RV.freezeEntry(q, "3"), /not a draft/], [() => RV.remove(q, "3"), /not a draft/]]);
    assert.equal(RV.remove(q, "2").letter, "2"); save(); assert.throws(() => RV.switchTo(q, "2"), /no revision 2/);
    freeze(q); save(); assert.deepEqual([RV.list(q).map(r => r.letter + " " + r.status), RV.nextLetter(q)], [["1 released", "3 released", "4 released"], "5"]);
    RV.headless("new_revision", q, {});
    assert.deepEqual([RV.headless("new_revision", q, {notes: "Second"}), RV.headless("switch_revision", q, {revision: "5"}),
      RV.headless("list_revisions", q, {}).revisions.filter(r => r.status === "draft").map(r => r.letter), RV.headless("delete_revision", q, {revision: "6"})],
      [{before: "5 (draft)", working: "6", status: "draft", from: "5", parked: "5"}, {working: "5", status: "draft", parked: "6"}, ["6"], {deleted: "6"}]);
    RV.headless("new_revision", q, {}); const rel = RV.headless("release_revision", q, {revision: "5", overrides: []});
    assert.deepEqual([rel.revision, rel.status, RV.working(q).letter], ["5", "released", "7"]);
    {
      const k = A.clone(q), openL = RV.working(k).letter, revsBefore = JSON.stringify(k.revisions);
      let err; try { RV.relabel(k, "working", "no good!"); } catch (e) { err = e; }
      assert.equal(err.quiet, true);
      checkThrows([[() => RV.switchTo(k, openL), new RegExp("Rev " + openL + " is the open draft")],
        [() => RV.headless("switch_revision", k, {revision: openL}), /is the open draft/], [() => RV.newFrom(k, null, {letter: "5"}), /already exists/]]);
      assert.equal(JSON.stringify(k.revisions), revsBefore); const prior = A.clone(k.revision), made = RV.newFrom(k, openL, {});
      assert.deepEqual([made.from, made.fromId], [openL, prior.id]); RV.remove(k, prior.id); assert.equal(RV.fromLabel(k, RV.working(k)), "a deleted draft");
      const next = RV.nextLetter(k); k.revision = prior;
      assert.ok(RV.nextLetter(k) !== next && RV.headless("release_revision", A.clone(q), {revision: openL, overrides: []}).revision === openL);
    }
    save(); RV.headless("new_revision", q, {}); const parked = RV.list(q).find(r => r.status === "draft");
    q.revisionsUnavailable = [{id: parked.id, letter: parked.letter, reason: "its frozen copy is missing."}];
    checkThrows([[() => RV.switchTo(q, parked.letter), /unavailable: its frozen copy is missing/], [() => RV.newFrom(q, parked.letter), /unavailable/]]);
    RV.remove(q, parked.letter); delete q.revisionsUnavailable; save();
    RV.checkHistory([{...parked}], []); assert.throws(() => RV.checkHistory(RV.list(q).filter(r => r.status === "released"), []), /never deleted/);
  }

  // 7. History invariants, proposal checks, legacy IDs, partial/mismatched/parked releases (#655)
  {
    const before = A.clone(p.revisions), change = fn => { const after = A.clone(before); fn(after); return () => RV.checkHistory(before, after); };
    checkThrows([[x => x.splice(0), /never deleted/], [x => { x[0].letter = "Q"; }, /frozen: only its status/], [x => { x[0].notes = "rewritten"; }, /frozen: only its status/],
      [x => { x[0].root = "f".repeat(32); }, /frozen: only its status/], [x => { x[0].status = "draft"; }, /frozen: only its status/]].map(([fn, re]) => [change(fn), re]));
    change(x => { x[0].status = "obsolete"; })(); change(x => { x.push({id: "new", letter: "Z", status: "released", root: "0".repeat(32)}); })();
    assert.throws(() => RV.checkChunks({["0".repeat(32)]: "v1"}), /not named by its content/); RV.checkChunks({[RV.chunkHash("v1")]: "v1"});
    const checks = [{id: "drc", status: "pass"}], reviewed = (q, pr, o) => P.applyReviewed(q, pr, {validate: A.validate, edit: fn => fn(), ...o});
    {
      const q = example(), release = freeze(q); nextRev(q);
      const bad = A.clone(q), snap = RV.canon(q); bad.revision.id = release.id; const pr = prop(q, bad), dup = /open draft.*unique id/i;
      checkThrows([() => A.validate(bad), () => P.inspect(pr, q), () => chk(q, pr), () => RV.newFrom(bad), () => freeze(bad)].map(f => [f, dup]));
      assert.deepEqual([RV.canon(q), bad.revisions], [snap, q.revisions]);
    }
    for (const edit of [q => { q.revisions = []; }, q => { q.revisions[0].letter = "Q"; }, q => { q.revisions[0].root = "f".repeat(32); }]) {
      const q = A.clone(p), after = A.clone(p); edit(after); const ops = P.diff(q, after); assert.ok(ops.length);
      assert.throws(() => P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops}), /never deleted|frozen: only its status/);
      assert.equal(RV.canon(q.revisions), RV.canon(p.revisions));
    }
    {
      const q = A.clone(p); delete q.revisionStore; const after = A.clone(q); after.revisions[0].root = "f".repeat(32);
      assert.throws(() => P.apply(q, {format: "atrium-ai", version: 2, project: q.name, ops: P.diff(q, after)}), /frozen: only its status/);
    }
    {
      const draft = example(); delete draft.id; RV.start(draft, {date}); const parked = A.clone(draft), orig = JSON.stringify(draft); RV.newFrom(parked); const pr = prop(draft, parked);
      checkThrows([[() => chk(draft, portion(pr, o => o.path[0] !== "id")), /project ID/], [() => chk(draft, prop(draft, {...parked, id: A.id()})), /different project/]]);
      assert.equal(JSON.stringify(draft), orig); chk(draft, pr); assert.equal(RV.designOf(draft, "A").id, parked.id); assert.doesNotThrow(() => M.fromEditor(draft));
      freeze(draft); RV.newFrom(draft);
      assert.throws(() => chk(draft, prop(draft, {...draft, id: A.id()})), /project ID|protected field/); assert.equal(RV.designOf(draft, "B").id, parked.id);
    }
    {
      const draft = example(); RV.start(draft, {date}); const released = A.clone(draft); freeze(released, {checks});
      const old = {...released.revisions[0], id: "old", root: "f".repeat(32)}; draft.revisions = [old]; released.revisions.unshift(old);
      const stale = A.clone(released); stale.revision.id = old.id;
      assert.throws(() => chk(draft, prop(draft, stale)), /needs its frozen copy/); reviewed(draft, prop(draft, released)); assert.deepEqual(draft, released);
    }
    {
      const draft = example(); RV.start(draft, {date}); delete draft.revision.id; A.validate(draft);
      const released = A.clone(draft); r1(released).value = "88k"; RV.freeze(released, {date: "2026-11-20", notes: "Production", checks});
      const pr = prop(draft, released), modified = A.clone(released); modified.revisions[0].notes = "Changed after release";
      assert.throws(() => chk(draft, prop(draft, modified)), /does not match its frozen copy/);
      for (const f of ["id", "date", "notes"]) {
        const omit = op => op.path.join(".") === "revision." + f || f === "id" && op.target === "item";
        assert.throws(() => chk(draft, portion(pr, op => !omit(op))), /frozen copy/); assert.equal(WaffleRevisionRecord.locked(draft), false);
      }
      reviewed(draft, pr); assert.deepEqual(draft.revision, RV.designOf(draft, "A").revision);
      for (const legacy of [false, true]) {
        const openD = A.clone(draft), unlocked = fn => WaffleRevisionRecord.allow(fn, openD); if (legacy) delete openD.revision.id;
        for (const f of ["date", "notes", "from", "fromId"]) {
          const ch = A.clone(openD); ch.revision[f] = f === "date" ? "2026-12-01" : "Changed";
          assert.throws(() => unlocked(() => chk(openD, prop(openD, ch))), /frozen copy/); assert.equal(openD.revision[f], draft.revision[f]);
        }
        const obs = A.clone(openD); RV.setStatus(obs, "A", "obsolete"); const ch = prop(openD, obs); assert.throws(() => chk(openD, ch), /Rev A is released and read-only/);
        for (const f of ["revision", "revisions"]) {
          assert.throws(() => unlocked(() => chk(openD, portion(ch, op => op.path[0] === f))), /frozen copy/);
          assert.deepEqual([openD.revision.status, openD.revisions[0].status], ["released", "released"]);
        }
        unlocked(() => chk(openD, ch)); assert.deepEqual(openD, obs);
      }
    }
    {
      const draft = A.clone(p), released = A.clone(p); freeze(released, {checks});
      const pr = prop(draft, released), statusOp = o => o.path?.join(".") === "revision.status", only = portion(pr, statusOp); assert.equal(only.ops.length, 1);
      withGlobals({WaffleRevisions: undefined}, () => {
        const wrongId = A.clone(released); wrongId.revision.id = "other-release"; const corrupt = A.clone(draft); corrupt.revisionStore[corrupt.revisions[0].root] += "changed";
        checkThrows([[() => P.inspect(only, draft), /frozen copy/], [() => P.prepare(draft, only, A.validate), /frozen copy/],
          [() => chk(draft, only), /frozen copy/], [() => P.inspect(prop(draft, wrongId), draft), /frozen copy/],
          [() => chk(A.clone(released), prop(released, wrongId)), /frozen copy/], [() => P.apply(draft, prop(draft, corrupt)), /not named by its content/]]);
        const copy = A.clone(draft); P.apply(copy, pr); assert.ok(same(WaffleRevisionStore.designOf(copy, copy.revision.letter), released));
      });
      const fields = portion(pr, op => op.path[0] !== "revisionStore"), wrong = A.clone(released);
      wrong.revisions.at(-1).root = Object.keys(wrong.revisionStore).find(h => wrong.revisionStore[h][0] === "f");
      const incomplete = A.clone(p), files = M.revisionFiles(RV.frozenDesign(incomplete, date)); files.files = files.files.filter(f => !f.path.endsWith(".wpcb"));
      const entry = freeze(incomplete, {files, checks}), missing = prop(draft, incomplete);
      const clash = A.clone(released); clash.revision = {...draft.revision, letter: draft.revision.letter.toLowerCase()};
      assert.equal(RV.snapshotReadable(incomplete.revisionStore, entry.root), null);
      checkThrows([[() => P.apply(draft, fields), /missing a chunk/], [() => P.apply(draft, portion(fields, op => !statusOp(op))), /missing a chunk/],
        [() => chk(draft, prop(draft, wrong)), /frozen copy/], [() => P.inspect(missing, draft), /\.wpcb is missing/],
        [() => chk(draft, missing), /\.wpcb is missing/], [() => chk(draft, portion(pr, op => !statusOp(op))), /still a draft/],
        [() => P.prepare(draft, prop(draft, clash), A.validate), /still a draft/]]);
      assert.deepEqual(draft, p); const moved = A.clone(draft), chip = q => q.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "U1");
      chip(moved).x += 3; freeze(moved, {notes: "Approved", checks}); const plan = prop(draft, moved), mismatch = /does not match its frozen copy/, trunc = portion(plan, P.revisionEdit);
      checkThrows([[() => chk(draft, portion(trunc, op => op.path[1] !== "notes")), mismatch], [() => P.inspect(trunc, draft), mismatch],
        [() => P.prepare(draft, trunc, A.validate), mismatch], [() => chk(draft, trunc), mismatch]]);
      assert.deepEqual(draft, p); const drift = A.clone(draft); chip(drift).y += 1;
      assert.throws(() => P.apply(drift, plan), mismatch); assert.equal(WaffleRevisionRecord.locked(drift), false);
      const complete = A.clone(draft); assert.equal(reviewed(complete, plan), plan.ops.length); assert.equal(chip(complete).x, chip(RV.designOf(complete, complete.revision)).x);
      const next = A.clone(released), other = A.clone(draft); nextRev(next); const relAndNext = prop(other, next);
      assert.throws(() => chk(A.clone(draft), relAndNext, {edit: fn => fn()}), {message: "Rev " + released.revision.letter + " is released and read-only. Start a new revision to edit it."});
      reviewed(other, relAndNext); reviewed(draft, pr); assert.deepEqual(other.revision, next.revision);
      assert.ok(same(RV.designOf(other, released.revision.letter), released) && same(RV.designOf(draft, draft.revision.letter), released));
    }
    {
      const base = A.clone(p); nextRev(base); nextRev(base); const parked = RV.list(base).find(r => r.status === "draft"); assert.ok(parked);
      const flipped = A.clone(base); RV.find(flipped, parked.id).status = "released"; assert.throws(() => chk(A.clone(base), prop(base, flipped)), /frozen copy is not released/);
      const whole = A.clone(base); RV.freezeEntry(whole, parked.id, {date, checks});
      for (const f of ["letter", "date", "from", "fromId", "notes"]) {
        const ch = A.clone(whole); RV.find(ch, parked.id)[f] = "Z"; assert.throws(() => chk(base, prop(base, ch)), /does not match its frozen copy/);
      }
      const q = A.clone(base), pr = prop(base, whole); assert.throws(() => chk(A.clone(base), pr), /is released and read-only/);
      reviewed(q, pr); assert.deepEqual([RV.find(q, parked.id).status, RV.designOf(q, parked.id).revision.status], ["released", "released"]);
    }
    {
      const q = A.clone(p); nextRev(q); q.documents[0].name += " kept"; const files = M.revisionFiles(RV.frozenDesign(q, date));
      assert.deepEqual([RV.keepDraft(q, files, {record: {letter: "z "}}).letter, RV.keepDraft(q, files, {record: {letter: "y"}})], ["Z", null]);
      const draft = A.clone(p), broken = A.clone(p); delete broken.revisionStore[broken.revisions[0].root];
      assert.throws(() => chk(draft, prop(draft, broken)), /missing a chunk/); assert.deepEqual(draft, p);
      const ob = A.clone(p), after = A.clone(p); after.revisions[0].status = "obsolete";
      P.apply(ob, {format: "atrium-ai", version: 2, project: ob.name, ops: P.diff(ob, after)}); assert.equal(ob.revisions[0].status, "obsolete");
    }
  }

  // 8. releasesAdded, long lines, UTF-8 pack bounds, locks, format version, 500-release fan-in, recovery, validation
  {
    const H = WaffleHistoryEdits, before = A.clone(p), after = A.clone(p), rel = after.revisions.find(r => r.status === "released");
    after.revisions.push({...A.clone(rel), id: "rev-merged", letter: "M"});
    assert.deepEqual([RV.releasesAdded(before.revisions, after.revisions), RV.releasesAdded(after.revisions, after.revisions),
      RV.releasesAdded(before.revisions, [...before.revisions, {...A.clone(rel), id: "d", letter: "N", status: "draft"}]),
      P.releasesAdded(before, {format: "atrium-ai", version: 2, project: before.name, ops: P.diff(before, after)}),
      H.releasesAdded(before, H.plan(before, after)), H.releasesAdded(before, H.plan(before, before))], [["M"], [], [], ["M"], ["M"], []]);
  }
  {
    let text = ""; for (let i = 0; text.length < 9 * 1048576; i++) text += i.toString(36) + " ";
    const file = {path: "Big.wsch", bytes: encode('{"kind":"schematic","id":"s"}\n' + JSON.stringify({kind: "note", id: "n", text}) + "\nshort\n")};
    const enc = RV.encode({manifestPath: "P.waffle", files: [file, {path: "P.waffle", bytes: encode("{}\n")}], refs: []}, {});
    assert.ok([...enc.chunks.values()].every(t => t.length <= RV.LIMIT.chunk) && [...enc.chunks.values()].filter(t => t[0] === "p").length >= 8);
    assert.equal(decode(RV.decode(Object.fromEntries(enc.chunks), enc.root).files.get("Big.wsch")), decode(file.bytes));
    const q = {revisions: [{id: "r", letter: "A", status: "released", root: enc.root}], revisionStore: Object.fromEntries(enc.chunks)};
    RV.validate(q); assert.ok(M.stageRevisionPacks({payloads: new Map(), models: new Map()}, RV.packPlan(q, []).chunks).length >= 1);
  }
  {
    const PIECE = 1 << 20, emoji = "\u{1F600}";
    const roundTrip = (label, txt) => {
      const bytes = encode(txt), enc = RV.encode({manifestPath: "P.waffle", files: [{path: "P.waffle", bytes: encode("{}\n")}, {path: "Big.wsch", bytes}], refs: []}, {});
      const state = {payloads: new Map(), models: new Map()}, packs = M.stageRevisionPacks(state, [...enc.chunks]), store = {};
      for (const pk of packs) Object.assign(store, M.revisionPackChunks(state.payloads.get(M.assetPath(pk.ref)).bytes, pk.ref));
      assert.deepEqual(Buffer.from(RV.decode(store, enc.root).files.get("Big.wsch")), Buffer.from(bytes), label); return {enc, packs};
    };
    for (let at = PIECE - 3; at <= PIECE + 2; at++) {
      roundTrip("emoji@" + at, "x".repeat(at) + emoji + "x".repeat(100) + "\n"); roundTrip("emojis@" + at, "x".repeat(at - PIECE + 3) + emoji.repeat(PIECE / 2 + 7) + "\n");
    }
    roundTrip("2-byte", "x".repeat(PIECE - 1) + "\u00e9" + "x".repeat(100) + "\n");
    const {enc, packs} = roundTrip("18MB CJK", Array.from({length: 6}, (_, i) => String.fromCharCode(0x4e00 + i).repeat(1048576 - 2 * i)).join("\n") + "\n");
    assert.ok(packs.length >= 2 && packs.every(pk => pk.hashes.reduce((n, h) => n + 34 + encode(enc.chunks.get(h)).length, 0) <= 16 * 1048576));
    const q = Waffle.project("Notes", []); RV.start(q, {letter: "A", notes: "n".repeat(RV.LIMIT.notes - 1) + emoji}); assert.equal(q.revision.notes, "n".repeat(RV.LIMIT.notes - 1));
  }
  {
    const L = Waffle.locks;
    for (const op of ["newFrom", "switchTo"]) {
      const q = example(), item = q.documents[0].items.find(i => i.kind === "part"); item.locked = true; RV.start(q, {date}); if (op === "newFrom") freeze(q);
      nextRev(q); q.documents[0].items.find(i => i.id === item.id).x += 2.54; const held = L.held(q); L.begin();
      if (op === "newFrom") nextRev(q, "A", {replaceDraft: true}); else RV.switchTo(q, "A"); assert.ok(L.changes(held, q).length > 0 && L.refused(L.changes(held, q)).length === 0);
    }
    const enc = head => RV.encode({manifestPath: "P.waffle", files: [{path: "P.waffle", bytes: encode(head + "\n")}], refs: []}, {});
    const newer = enc('{"kind":"project","formatVersion":"3.0","id":"p","name":"P"}'), ours = enc('{"kind":"project","formatVersion":"2.0","id":"p","name":"P"}');
    assert.match(RV.snapshotReadable(Object.fromEntries(newer.chunks), newer.root), /newer Waffle \(format 3\.0\)/);
    assert.equal(RV.snapshotReadable(Object.fromEntries(ours.chunks), ours.root), null); assert.match(RV.snapshotReadable({}, ours.root), /damaged or incomplete/);
  }
  {
    const q = Waffle.project("Fan-in", []), board = q.documents.find(d => d.kind === "pcb");
    for (let i = 0; i < 400; i++) board.items.push({id: "t" + String(i).padStart(4, "0"), kind: "track", points: [[i, 0], [i + 1, 1]], width: .15, layer: "Top", net: "N" + (i % 20)});
    RV.start(q, {letter: "1", date}); let packs = [], packsOf = {}, most = 0;
    for (let k = 0; k < 500; k++) {
      if (k) { nextRev(q); board.items[(k * 7919) % 400].width = .2 + k / 10000; } freeze(q, {time: k + 1});
      const plan = RV.packPlan(q, packs), fresh = M.stageRevisionPacks({payloads: new Map(), models: new Map()}, plan.chunks), keep = new Set(plan.keep.map(r => r.sha256));
      packs = [...packs.filter(x => keep.has(x.ref.sha256)), ...fresh]; const byId = new Map(packs.map(x => [x.ref.sha256, x])); packsOf = M.revisionPacksOf(plan, fresh);
      most = Math.max(most, ...Object.values(packsOf).map(x => x.length)); for (const refs of Object.values(packsOf)) for (const ref of refs) assert.ok(byId.has(ref.sha256));
    }
    let reads = 0;
    const retained = packs.map(({ref, hashes}) => Object.freeze({ref, hashes: new Proxy(hashes, {get(v, k) { if (typeof k === "string" && /^\d+$/.test(k)) reads++; return v[k]; }})}));
    assert.deepEqual(RV.packPlan(q, retained), RV.packPlan(q, packs));
    assert.ok(most <= 32 && most > 8 && reads <= 3 * packs.reduce((n, pk) => n + pk.hashes.length, 0) && RV.list(q).length === 500);
    assert.throws(() => { nextRev(q); freeze(q); }, /at most 500 revisions/); const chunksOf = new Map(packs.map(x => [x.ref.sha256, x.hashes]));
    for (const r of RV.list(q).filter((_, i) => i % 50 === 0 || i === 499)) {
      const own = {}; for (const ref of packsOf[r.id]) for (const h of chunksOf.get(ref.sha256)) own[h] = q.revisionStore[h]; RV.decode(own, r.root);
    }
  }
  assert.throws(() => RV.newFrom(A.clone(p), null, {letter: "REVISION9", replaceDraft: true}), /longer than 8 characters/);
  {
    const q = A.clone(p);
    q.revisionsUnavailable = [{id: q.revisions[0].id, letter: "A", reason: "its frozen copy is missing."}, {letter: "K", reason: "Made by a newer Waffle (waffle-revision-9)."}];
    checkThrows([[() => RV.designOf(q, "A"), /Rev A is unavailable: its frozen copy is missing/], [() => RV.newFrom(q, null, {letter: "K", replaceDraft: true}), /already exists/]]);
    assert.deepEqual([RV.summary(q).unavailable.map(x => x.letter), q.revisions[0].id in RV.packPlan(q, []).entries], [["A", "K"], false]);
  }
  {
    const saved = A.clone(p.revisions), q = A.clone(p); q.revisions[0].status = "obsolete"; q.revisions[0].notes = "tampered";
    q.revisions.push({id: "lost", letter: "Z", status: "released", root: "e".repeat(32), date: "2026-12-01"});
    assert.deepEqual([RV.recover(q, saved).left, q.revisions.map(r => [r.letter, r.status, r.notes ?? null])],
      [["Z"], saved.map((r, i) => [r.letter, i ? r.status : "obsolete", r.notes ?? null])]);
    const r = A.clone(p); r.revisions.shift(); assert.deepEqual([RV.recover(r, saved).left, r.revisions.length], [[], saved.length]);
  }
  for (const bad of [q => { q.revision = {status: "draft"}; }, q => { q.revision.status = "frozen"; }, q => { q.revisions[0].root = "nope"; },
    q => { q.revisions[1].id = q.revisions[0].id; }, q => { q.revisionStore = []; }, q => { q.revisionStore[q.revisions[0].root] = 5; }]) {
    const q = A.clone(p); bad(q); assert.throws(() => RV.validate(q), /Board revisions/);
  }
  { const q = A.clone(p); q.revisions[0].status = "frozen"; assert.throws(() => A.validate(q), /Board revisions|Invalid Waffle editor model/); }
  {
    const working = nativeCAD.nativeCAD("design-diff"), prior = nativeCAD.nativeCAD("design-diff", "move-rotate-flip");
    const baseU1 = part(working.documents[1], "U1"), frozenU1 = part(prior.documents[1], "U1"); assert.equal(frozenU1.x - baseU1.x, 2.5); baseU1.x += 100;
    assert.equal(part(nativeCAD.nativeCAD("design-diff", "move-rotate-flip").documents[1], "U1").x, frozenU1.x);
  }

  // 9. Per-variant outputs & revision fields; read-only enforcement (guard, script, MCP); batch variant_edit & headless commands
  {
    const q = example(), lite = V.create(q, {name: "Lite"}), pro = V.create(q, {name: "Pro"}); V.setParts(q, lite.id, [key(q, "U1")], {fitted: false});
    V.setParts(q, lite.id, [key(q, "R2")], {alternate: {value: "4.7k", params: {"Manufacturer Part Number": "RC0603FR-074K7L"}}});
    V.setParts(q, pro.id, [key(q, "C1")], {params: {Tolerance: "5%"}});
    const base = RV.bom(q, {variant: null}), l = RV.bom(q, {variant: "Lite"}), pr = RV.bom(q, {variant: "Pro"}), refs = r => r.lines.flatMap(x => x.designators);
    assert.ok(refs(base).includes("U1") && refs(pr).includes("U1") && !refs(l).includes("U1") && l.notFitted.includes("U1")); const r2 = l.lines.find(x => x.designators.includes("R2"));
    assert.deepEqual([l.variant.name, r2.comment, r2.mpn, base.parts - 1, RV.bom(q, {}).variant], ["Lite", "4.7k", "RC0603FR-074K7L", l.parts, null]);
    V.setActive(q, lite.id); assert.equal(RV.bom(q, {}).variant.name, "Lite"); V.setActive(q, null); const F = WaffleFabOutputs, boardId = q.documents[1].id;
    const gen = (variant, kind) => { const m = F.analyse(q, boardId, {variant}), pl = F.plan(m, {date: new Date(0)}); return F.generate(m, pl, pl.files.find(f => f.kind === kind)).content; };
    assert.ok(/\bU1\b/.test(gen(null, "pnp")) && !/\bU1\b/.test(gen("Lite", "pnp")) && gen("Lite", "assembly").includes("Lite"));
    const stepRefs = o => WaffleSTEP.model(q, boardId, o).parts.map(x => x.ref); assert.ok(stepRefs({variant: null}).includes("U1") && !stepRefs({variant: "Lite"}).includes("U1"));
    const applied = V.apply(q, "Lite"); assert.equal(WaffleSchAppearance.resolveSpecialStrings("=VariantName", applied, applied.documents[0]), "Lite");
    const run = WaffleOutputJobs.run(q, {name: "Per variant", outputs: [{kind: "bom", enabled: true, options: {variant: "Lite", formats: ["csv"]}},
      {kind: "pnp", enabled: true, options: {variant: "Lite"}}]}, {date});
    const pnpFile = (run.files || run.entries || []).find(f => /pick|pnp|place/i.test(f.name || f.path || ""));
    assert.ok(pnpFile && !/\bU1\b/.test(typeof pnpFile.data === "string" ? pnpFile.data : decode(pnpFile.data)));
  }
  {
    const r = example(); RV.start(r, {letter: "C", date}); r.parameters = {Revision: "7"}; assert.equal(WaffleRelease.revisionOf(r, {}), "C");
    for (const [rev, letter, status] of [[r.revision, "C", "Draft"], [" A ", "A", "Draft"], [{letter: "B", status: "review"}, "B", "review"]]) {
      const prj = {...r, revision: rev}, m = WaffleFabOutputs.analyse(prj, prj.documents[1].id), pl = WaffleFabOutputs.plan(m, {date: new Date(0)});
      assert.deepEqual([WaffleSchAppearance.resolveSpecialStrings("Rev =Revision (=RevisionStatus)", prj, prj.documents[0]),
        /^Revision:\s+(.+)$/m.exec(WaffleFabOutputs.generate(m, pl, pl.files.find(f => f.kind === "pnp")).content)?.[1]], ["Rev " + letter + " (" + status + ")", letter]);
    }
  }
  {
    const r = example(); RV.start(r); RV.freeze(r); assert.ok(RV.guard(r)); WaffleRevisionRecord.allow(() => { assert.deepEqual([RV.guard(r), RV.guard({...r})], [false, true]); }, r);
    assert.ok(RV.guard(r)); assert.match(RV.message(r), /Rev A is released and read-only.*Rev B/);
    RV.setStatus(r, "A", "obsolete"); assert.ok(WaffleRevisionRecord.locked(r) && RV.guard(r)); RV.newFrom(r); assert.equal(RV.guard(r), false);
    const s = example(); RV.start(s); RV.freeze(s); assert.ok(runCmd(s, "list_revisions").working.locked);
    const rename = 'const d = await api.documents.active(); return api.transaction(tx => tx.setDocument(d.id, {name:"Late"}));';
    const blocked = await WaffleScripting.runHeadless(s, rename);
    assert.deepEqual([blocked.result?.blocked, blocked.result.applied, blocked.transactions, blocked.project.documents], [true, 0, 0, s.documents]);
    for (const m of ["headless", "folder-save"]) require("../../mcp/" + m + ".js"); const READ_ONLY = "Rev A is released and read-only. Start a new revision to edit it.";
    const proposalFor = (prj, after) => ({...prop(prj, after, {allowV1: false, tool: "test", summary: "Test"}), source_sha256: "saved"});
    const changed = (prj, fn) => { const after = A.clone(prj); fn(after); return after; };
    const track = prj => prj.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track"); const widen = proposalFor(s, changed(s, prj => { track(prj).width += .1; }));
    mcpCall("load", {digest: "saved"}, JSON.stringify(s));
    assert.deepEqual([JSON.parse(mcpCall("apply_proposal", {write: false, offset: 0, limit: 10}, JSON.stringify(widen))[0]).total,
      JSON.parse(mcpCall("apply_proposal", {write: true}, JSON.stringify(widen))[0])], [1, {read_only_revision: READ_ONLY + " Use run_command new_revision.", reason: READ_ONLY}]);
    assert.throws(() => mcpCall("apply_proposal", {write: true}, JSON.stringify(proposalFor(s, changed(s, prj => { prj.revisions = []; })))), /never deleted/);
    const [head, saved] = mcpCall("export", {});
    assert.deepEqual([JSON.parse(head).working, track(JSON.parse(saved)).width, runCmd(s, "set_variant", {variant: null})], [false, track(s).width, {before: null, active: null}]);
    const t = example(); RV.start(t, {date}); const frozen = changed(t, prj => freeze(prj, {checks: [{id: "drc", status: "pass"}]})), release = proposalFor(t, frozen);
    const script = args => WaffleScripting.runHeadless(t, 'return api.proposals.submit(args, "Release Rev A");', {args});
    const hl = await script(release), next = await script(proposalFor(t, changed(frozen, prj => nextRev(prj))));
    assert.deepEqual([hl.ok, hl.result, hl.steps, hl.log.filter(l => l.level === "status").map(l => l.text), WaffleRevisionRecord.locked(hl.project),
      next.result, next.steps, next.project.revisions ?? []], [true, {applied: 0, blocked: true}, [], [READ_ONLY], false, {applied: 0, blocked: true}, [], []]);
    const partial = {...release, ops: release.ops.filter(o => o.path?.join(".") === "revision.status")};
    const mismatched = proposalFor(t, changed(frozen, prj => { track(prj).width += .1; }));
    for (const [bad, re] of [[partial, /needs its frozen copy/], [mismatched, /does not match its frozen copy/]]) {
      assert.match((await script(bad)).error.message, re); mcpCall("load", {digest: "saved"}, JSON.stringify(t));
      assert.throws(() => mcpCall("apply_proposal", {write: true}, JSON.stringify(bad)), re); assert.equal(JSON.parse(mcpCall("export", {})[0]).working, false);
    }
    mcpCall("load", {digest: "saved"}, JSON.stringify(t)); mcpCall("apply_proposal", {write: true}, JSON.stringify(release)); const written = JSON.parse(mcpCall("export", {})[1]);
    assert.deepEqual([written.revision.status, WaffleRevisionRecord.locked(written), written.revisions.map(r => r.letter)], ["released", true, ["A"]]);
    for (const [status, locked] of [["draft", false], [undefined, false], ["released", true], ["obsolete", true], ["approved", true]]) {
      const u = example(); if (status) u.revision = {letter: "A", status}; if (status === "approved") u.atriumCompat = {newer: true};
      const run = (command, args) => !!JSON.parse(mcpCall("command", {command, args})[0]).read_only_revision; mcpCall("load", {digest: "saved"}, JSON.stringify(u));
      assert.deepEqual([WaffleRevisionRecord.locked(u), run("rename_document", {document_id: u.documents[0].id, name: "Renamed"}), run("set_variant", {variant: null})], [locked, locked, false]);
    }
    runCmd(s, "new_revision"); assert.equal((await WaffleScripting.runHeadless(s, rename)).result.applied, 1); runCmd(s, "rename_document", {document_id: s.documents[0].id, name: "Y"});
  }
  {
    const q = example(); RV.start(q, {letter: "2"}); RV.newFrom(q, null, {letter: "REV2"}); assert.throws(() => runCmd(q, "delete_revision", {revision: "REV2"}), /open draft/);
    assert.deepEqual([RV.find(q, "Rev 2").id, RV.isWorkingRef(q, "rev2")], [q.revisions[0].id, true]);
    const r = example(); RV.start(r); RV.freeze(r); RV.newFrom(r); part(r.documents[1], "R1").x += 5; part(r.documents[0], "C1").value = "22u"; RV.freeze(r);
    const c = RV.compare(r, "A", "B"), kinds = WaffleDiff.compare(c.before, c.after, {validate: false}).changes.map(x => x.kind), h = runCmd(r, "compare_revisions", {before: "A", after: "B"});
    assert.ok(c.from.startsWith("Rev A") && c.to.startsWith("Rev B") && kinds.includes("part.moved") && kinds.includes("part.value") && same(RV.designOf(r, "B"), RV.designOf(r, "working")));
    assert.ok(h.identical === false && h.total >= 2); assert.throws(() => RV.compare(r, "Q"), /no revision Q/);
  }
  {
    const r = example(), edit = args => runCmd(r, "variant_edit", args), first = key(r, "R1"), second = key(r, "R2");
    for (const doc of r.documents) for (const ref of ["R1", "R2"]) part(doc, ref).ref = "R?"; let scans = 0;
    withGlobals({WaffleVariants: {...V, rows(prj) { scans++; return V.rows(prj); }}}, () => {
      const {id} = edit({op: "create", name: "Batch"}); assert.equal(scans, 0); edit({op: "set_parts", variant: id, designators: ["u1", "R?", "U1"], fitted: false});
      const parts = V.find(r, id).parts; assert.deepEqual([scans, parts[key(r, "U1")].fitted, parts[first].fitted, parts[second]], [1, false, false, undefined]);
      assert.throws(() => edit({op: "rename", variant: id, name: "Bad", designators: ["U1", "missing"]}), /no component missing/); assert.equal(V.find(r, id).name, "Batch");
    });
  }
  for (const id of ["legacy", "base"]) {
    const q = example(), job = "Pinned"; q.variants = [{id, name: "Former", parts: {}}];
    WaffleOutputJobs.save(q, {name: job, variants: [id], variantIds: true, gates: {drc: false, erc: false, bom: false, git: false}, outputs: [{kind: "pnp"}]});
    const fr = args => RV.headless("release_revision", q, {job, ...args}), pinned = fr().outputs.args; assert.ok(!Object.hasOwn(pinned, "variants")); RV.newFrom(q); V.remove(q, id);
    if (id === "legacy") q.variants = [{id: "other", name: id, parts: {[key(q, "R1")]: {fitted: false}}}]; A.validate(q);
    const plan = WaffleRelease.headless("release_plan", pinned, {project: () => q, dateOf: () => date}); assert.deepEqual([plan.ready, plan.packages.length], [false, 0]);
    checkThrows([[() => fr(), /no assembly variant/], [() => fr({overrides: [{check: "variants", reason: "reviewed"}]}), /no assembly variant/]]);
    assert.deepEqual([WaffleRevisionRecord.locked(q), fr({variants: "base"}).outputs.args.variants], [false, "base"]);
  }
  {
    const H = WaffleCommandsHeadless, r = example();
    for (const n of ["list_revisions", "variant_bom", "compare_revisions", "new_revision", "release_revision", "set_revision_status", "variant_edit"]) assert.ok(H.names().includes(n));
    assert.deepEqual([H.kind("variant_bom"), H.kind("release_revision"), runCmd(r, "list_revisions").working], ["read", "edit", null]);
    runCmd(r, "variant_edit", {op: "create", name: "Lite"}); runCmd(r, "variant_edit", {op: "set_parts", variant: "Lite", designators: ["U1"], fitted: false});
    const vb = runCmd(r, "variant_bom", {variant: "Lite"}); assert.ok(vb.variant === "Lite" && vb.not_fitted.includes("U1"));
    {
      const draft = example(), overrides = [{check: "variants", reason: "Reviewed"}];
      draft.outputJobs = [{name: "Assembly", variants: ["Deleted"], gates: {variants: false}, outputs: [{kind: "bom"}]}]; RV.start(draft); const snap = JSON.stringify(draft);
      assert.throws(() => runCmd(draft, "release_revision", {job: "Assembly", overrides}), /no assembly variant called Deleted/i); assert.equal(JSON.stringify(draft), snap);
    }
    r.activeVariant = "Lite"; A.validate(r); const before = JSON.stringify(r), base = vb.total + 1;
    require("../../mcp/headless.js"); const dispatch = (op, body) => JSON.parse(WaffleHeadless(JSON.stringify({op}), body).split("\n", 1)[0]);
    const checkActive = (prj, active, total) => {
      dispatch("load", JSON.stringify(prj)); const exp = dispatch("bom");
      assert.deepEqual([dispatch("info").active_variant, exp.variant, exp.total_parts, WaffleBOM.collect(prj).parts.length,
        runCmd(prj, "list_variants").active, runCmd(prj, "variant_bom").total, WaffleRelease.targets(prj)[0].ref],
        [active, active, total, total, active, total, active ? prj.activeVariant : null]);
    };
    checkActive(r, null, base); assert.equal(WaffleBOM.collect(r, {variant: "lite"}).parts.length, vb.total);
    assert.throws(() => WaffleBOM.collect(r, {variant: {id: "Lite"}}), /no assembly variant/); assert.equal(JSON.stringify(r), before);
    checkActive(nativeCAD.nativeRoundTrip(r), null, base); assert.deepEqual(runCmd(r, "set_variant", {variant: "Lite"}), {before: null, active: "Lite"}); checkActive(r, "Lite", vb.total);
    for (const variant of [null, ""]) assert.deepEqual([WaffleBOM.collect(r, {variant}).parts.length, runCmd(r, "variant_bom", {variant}).total], [base, base]);
    runCmd(r, "set_variant", {variant: null});
    withGlobals({WaffleRelease: undefined}, () => { assert.throws(() => runCmd(r, "release_revision"), /preflight is unavailable/); assert.equal(RV.working(r), null); });
    const rel = runCmd(r, "release_revision", {notes: "Proto", job: "Generic fab + assembly",
      overrides: [{check: "drc", reason: "sample board"}, {check: "erc", reason: "sample"}, {check: "bom", reason: "sample"}]});
    assert.deepEqual([rel.revision, rel.outputs.args.output_dir, RV.find(r, "A").outputs, RV.find(r, "A").notes], ["A", "A", "Sensor_interface-outputs/A/", "Proto"]);
    withGlobals({WaffleNavHost: {folderProject: () => ({manifestPath: "Sensor Board.waffle"})}}, () => assert.equal(RV.outputsFolder(r, "B"), "Sensor_Board-outputs/B"));
    const ls = runCmd(r, "list_revisions");
    assert.ok(rel.checks_ran && rel.checks.some(c => c.id === "drc") && runCmd(r, "variant_bom", {variant: "Lite", revision: "A"}).revision.startsWith("Rev A"));
    assert.deepEqual([ls.revisions.length, ls.working.locked, ls.next], [1, true, "B"]);
    runCmd(r, "set_revision_status", {revision: "A", status: "obsolete"}); assert.equal(RV.find(r, "A").status, "obsolete"); const s = example(); RV.start(s);
    s.library.find(d => d.footprint?.name === "SOT-23-5").footprint.shapes.find(x => x.kind === "circle").x = -0.44;
    let blocked = null; try { runCmd(s, "release_revision", {job: "Generic fab + assembly"}); } catch (e) { blocked = e.message; }
    if (blocked) assert.match(blocked, /blocked/); else assert.ok(WaffleRevisionRecord.locked(s));
  }
  if (globalThis.WaffleECO?.serialize) { const r = example(); RV.start(r); RV.freeze(r); assert.ok(WaffleECO.serialize(r).split("\n").some(l => /^    "[0-9a-f]{32}": "/.test(l))); }
  console.log("variants-revisions: ok");
});
