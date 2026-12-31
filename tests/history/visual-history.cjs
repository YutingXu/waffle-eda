"use strict";
// Visual history: detached snapshots, guarded restore, peer/later edits, forks, tables, pour basis, reorders.
const {ok, eq, deq, throws, clone: copy, json, load, lcgFloat, shuffleList, withVerify, makeHistoryHost} = require("../support/history-test.cjs");
load("uuid-v7", "model", "undo-store", "history-edits");
const U = WaffleUndoStore, J = WaffleJournal, E = WaffleHistoryEdits;
const miniHost = p => ({project: () => p, docById: k => p.documents.find(d => d.id === k), edit(fn) { fn(); return true; }});
const lblItem = (id, text, x = 0, y = 0, ex) => ({id, kind: "label", text, x, y, ...ex});
{ // 1. Detached historic docs, peer/later preservation, one-step undo/redo, preserveLine, reorder/insert.
  const p = {format: "atrium", version: 1, name: "Bench", library: [], documents: [
    {...Waffle.sheet("schematic", "Power"), id: "s", items: [lblItem("u", "U1", 0, 0, {value: "A"})]},
    {...Waffle.sheet("pcb", "Board"), id: "b", items: [lblItem("r", "R1", 2, 0)]}]};
  const host = makeHistoryHost(p), {h, f} = host, [doc, board] = p.documents, item = doc.items[0], initial = copy(p);
  host.edit(() => { item.x = 5; doc.name = "Supply"; }, "Move U1"); const first = copy(p);
  host.edit(() => { item.value = "B"; doc.items.push(lblItem("t", "Filter", 5, 0)); }, "Label filter"); const second = copy(p);
  J.peerPatch(p, () => { item.y = 17; item.value = "Peer"; board.items[0].x = 18; J.record(p); });
  let emitted = 0; const off = U.onAuthored(() => emitted++), v = U.viewState(h[0]), basic = v.project();
  deq([basic, U.viewState(h[1]).doc("s"), emitted, item.value, board.items[0].x], [initial, first.documents[0], 0, "Peer", 18]);
  const review = E.plan(p, basic, v.peers); host.edit(() => { item.x = 12; board.name = "Latest"; doc.items.push(lblItem("z", "Newer", 9, 0)); }, "Later");
  const preApply = copy(p), beforeSteps = h.length, res = E.restore(host, review, "Restore"); ok(res.applied > 0 && res.preserved >= 3 && h.length === beforeSteps + 1);
  deq([item.x, item.y, item.value, doc.name, board.name, board.items[0].x, doc.items.map(i => i.id)], [12, 17, "Peer", "Power", "Latest", 18, ["u", "z"]]);
  U.jump(h, f, U.mark(p), -1); deq(p, preApply); U.jump(h, f, U.mark(p), 1); deq(doc.items.map(i => i.id), ["u", "z"]);
  const beforeFork = copy(p); eq(U.preserveLine(h[0], h, U.mark(p)), true); deq(U.project(U.branches().at(-1).trees.at(-1)), beforeFork); ok(emitted > 0); off();
  const middle = copy(second), later = copy(second); later.documents[0].items.push(lblItem("extra", "Newer", 2, 2)); middle.documents[0].items.reverse();
  E.restore(miniHost(later), E.plan(second, middle), "Reorder"); deq(later.documents[0].items.map(i => i.id), ["t", "u", "extra"]);
  const target = copy(second), actual = copy(second), ti = target.documents[0].items; target.documents[0].items = [ti[1], lblItem("x", "Inserted", 3, 3), ti[0]];
  E.restore(miniHost(actual), E.plan(second, target), "Reorder+insert"); deq(actual, target);
}
{ // 2. 90 mixed edits, ABA guard, preserveLine on alternate branch, retained branch past fork, invalid restore.
  const bench = {name: "Session", library: [], documents: [{id: "sheet", kind: "schematic", name: "Sheet", items: []}]};
  const local = [], redo = [], marks = [], expected = []; U.reset(bench);
  for (let i = 0; i < 90; i++) {
    const d = bench.documents[0], m = U.mark(bench); marks.push(m); expected.push(copy(bench));
    if (i % 7 === 0) bench.library.push({id: "part" + i, symbol: {pins: [i]}});
    if (i % 5 === 0 && d.items.length > 2) d.items.splice(0, 1); if (i % 3 === 0) d.items.reverse();
    if (i % 6 === 0) d.name = "Sheet " + i; if (i % 4 === 0 && d.items[0]) d.items[0].text = "V" + i;
    d.items.push(lblItem("i" + i, "N" + i, i)); if (i % 10 === 0) bench.documents.push({id: "pcb" + i, kind: "pcb", items: [], name: "Board " + i});
    U.checkpoint(local, redo, m, "Change " + i); J.record(bench);
  }
  for (let i = 0; i < marks.length; i++) deq([U.viewState(marks[i]).project(), U.viewState(marks[i]).doc("sheet"), U.libraryAt(marks[i])],
    [expected[i], expected[i].documents[0], expected[i].library]);
  const now = copy(bench); U.jump(local, redo, U.mark(bench), -12); deq(U.project(redo[0]), now);
  const oth = U.mark(bench); bench.name = "Alternate path"; U.checkpoint(local, redo, oth, "Branch"); J.record(bench);
  deq(U.project(U.branches().at(-1).trees.at(-1)), now); U.reset(bench);
  const reviewed = U.reviewMark(bench), edited = bench.documents[0].items[0], desired = copy(bench); desired.documents[0].items[0].text = "earlier author";
  const rcpt = E.plan(bench, desired), old = edited.text; edited.text = "subsequent"; J.record(bench); edited.text = old; J.record(bench);
  deq([E.restore({project: () => bench}, rcpt, "Restore", U.sinceReview(reviewed)).applied, edited.text], [0, old]);
  const forked = {name: "A", library: [], documents: []}, line = [], ahead = []; U.reset(forked);
  const wr = name => { const m = U.mark(forked); forked.name = name; U.checkpoint(line, ahead, m, name); J.record(forked); };
  wr("B"); wr("C"); wr("D"); U.jump(line, ahead, U.mark(forked), -1); wr("E");
  const alt = U.branches().at(-1).trees.at(-1), saved = line.slice(), prior = U.mark(forked);
  eq(U.project(alt).name, "D"); wr("D"); ok(U.preserveLine(alt, saved, prior) && U.project(U.branches().at(-1).trees.at(-1)).name === "E");
  const br = Waffle.project("Anchored"), sheet = br.documents[0], past = [], next = []; sheet.items.push(lblItem("a", "A"), lblItem("b", "B")); U.reset(br);
  const move = (idx, k, v) => { const m = U.mark(br); sheet.items[idx][k] = v; U.checkpoint(past, next, m); J.record(br); };
  move(1, "y", 5); const origFork = copy(br); move(0, "x", 15); const origTip = copy(br); U.jump(past, next, U.mark(br), -1); move(0, "x", 8); const retained = U.branches().at(-1);
  U.jump(past, next, U.mark(br), -2); deq(U.project(retained.trees.at(-1)), origTip); move(1, "y", 100); move(0, "x", 25); const newTip = copy(br);
  deq([U.project(retained.fork), U.viewState(retained.trees.at(-1)).project()], [origFork, origTip]);
  ok(U.adopt(past, next, U.mark(br), retained.trees.at(-1))); deq(br, origTip); ok(U.jump(past, next, U.mark(br), -1)); deq(br, newTip);
  const invalid = copy(newTip); invalid.documents[0].items[0].x = "invalid";
  throws(() => E.restore({project: () => br, edit() { throw Error("live"); }}, E.plan(br, invalid), "Invalid"), /would leave the design invalid/); deq(br, newTip);
}
{ // 3. Compact tables, peer guards, forks, recreated axes, pour copperBasis, durable/legacy cells.
  load("source-file", "table-data", "sch-objects", "history-panel", "visual-history");
  const T = WaffleTableData, lit = text => ({kind: "literal", text}), q = Waffle.project("Reviewed table"), doc = q.documents[0]; let id = 0;
  const tbl = (state, text = "In") => ({id: "table", kind: "textframe", x: 0, y: 0, w: 20, h: 10, text, widget: {type: "table", state, fallback: {type: "text", text}}});
  const seed = T.create(2, 2, () => String(++id)), [r0, r1] = seed.rows, [c0, c1] = seed.columns;
  const first = T.batch(seed, [{rowId: r0.id, columnId: c0.id, content: lit("Original Alice")}, {rowId: r0.id, columnId: c1.id, content: lit("Original Bob")}]);
  const item = tbl(T.validate(first), "Parts"); doc.items = [item]; const initial = copy(q); U.reset(q);
  const host = makeHistoryHost(q), {h: past, f: future} = host, content = (r, c) => T.get(item.widget.state, r.id, c.id)?.content?.text;
  const cell = (row, col, patch, peer = false) => {
    const prior = item.widget.state, next = T.change(prior, row.id, col.id, patch), apply = () => { item.widget = {...item.widget, state: next}; };
    const hints = [T.cellUndoScope(doc, item, prior, next)];
    if (peer) J.peerPatch(q, () => { apply(); J.record(q, hints); }); else host.edit(apply, "Edit table cell", hints);
  };
  cell(r0, c0, {content: lit("Alice edit")});
  const alice = copy(q), beforeAlice = past[0], afterAlice = U.live(host.rev()); deq(U.viewState(beforeAlice).project(), initial);
  const snaps = J.stats().tableSnapshots, label = WaffleHistoryPanel.label(beforeAlice, afterAlice);
  deq([label.label, label.count, J.stats().tableSnapshots], ["Edit table cell", 1, snaps]);
  const art = WaffleVisualHistory.affected(label, doc.id);
  deq([art.before[0].widget.state, art.after[0].widget.state], [initial.documents[0].items[0].widget.state, alice.documents[0].items[0].widget.state]);
  const reviewed = E.plan(q, U.viewState(beforeAlice).project()), baseline = U.reviewMark(q); cell(r0, c1, {content: lit("Bob edit")}, true); cell(r0, c0, {style: {bold: true}}, true);
  const peerState = copy(q), prev = item.widget.state, view = U.viewState(beforeAlice), incPeers = E.plan(q, view.project(), view.peers);
  deq([incPeers.ops.map(op => op.after), incPeers.preserved], [["Original Alice"], 2]);
  deq(E.restore(host, reviewed, "Restore Alice", U.sinceReview(baseline)), {applied: 1, preserved: 0});
  deq([content(r0, c0), content(r0, c1), T.get(item.widget.state, r0.id, c0.id).style.bold, T.get(prev, r0.id, c0.id).content.text], ["Original Alice", "Bob edit", true, "Alice edit"]);
  ok(U.jump(past, future, U.mark(q), -1)); deq(q, peerState);
  const restored = U.project(future.at(-1)); cell(r1, c0, {content: lit("Fork edit")}); deq([U.project(U.branches().at(-1).trees.at(-1)), content(r1, c0)], [restored, "Fork edit"]);
  const beforeAppend = U.viewState(past.at(-1)).project(), withAppend = item.widget.state, compact = J.stats().tableCells;
  eq(E.restore(host, E.plan(q, beforeAppend), "Restore empty").applied, 1);
  deq([content(r1, c0), T.get(withAppend, r1.id, c0.id).content.text, J.stats().tableCells], [undefined, "Fork edit", compact + 1]);
  ok(U.jump(past, future, U.mark(q), -1)); eq(content(r1, c0), "Fork edit");
  const current = item.widget.state, reordered = copy(q), exp = reordered.documents[0].items[0].widget.state;
  exp.cells.reverse(); exp.cells[0].content = lit("Moved"); eq(E.restore(host, E.plan(q, reordered), "Order").applied, 2);
  deq([item.widget.state, T.get(current, r1.id, c0.id).content.text, content(r1, c0)], [exp, "Fork edit", "Moved"]);
  const restoredRow = copy(q), extra = T.axis(item.widget.state, "rows", 2, 1, true, () => String(++id)), added = extra.rows.at(-1);
  restoredRow.documents[0].items[0].widget.state = T.change(extra, added.id, c0.id, {content: lit("Present before deletion")});
  deq([E.restore(host, E.plan(q, restoredRow), "Row").applied, content(added, c0)], [2, "Present before deletion"]);
  for (const axis of ["rows", "columns"]) {
    const cur = item.widget.state, ex = T.get(cur, r0.id, c0.id), exp2 = copy(q), w = exp2.documents[0].items[0];
    w.x += 1; w.widget.state = T.change(w.widget.state, r0.id, c0.id, {content: lit("Reviewed earlier")});
    const rev = E.plan(q, exp2), base = U.reviewMark(q), peer = s => J.peerPatch(q, () => { item.widget = {...item.widget, state: s}; J.record(q, {doc, items: [item]}); });
    peer(T.axis(cur, axis, 0, 1, false)); peer(T.change(T.axis(item.widget.state, axis, 0, 1, true, () => cur[axis][0].id), r0.id, c0.id, {content: ex.content, style: ex.style}));
    deq([E.restore(host, rev, "Recreated", U.sinceReview(base)), content(r0, c0), item.x], [{applied: 1, preserved: 1}, ex.content.text, w.x]);
  }
  const proj = Waffle.project("Pour basis"), brd = proj.documents.find(d => d.kind === "pcb");
  const via = {id: "via", kind: "via", layer: "Multi", net: "SIG", x: 20, y: 10, diameter: .65, drill: .3};
  const pour = {id: "pour", kind: "polygon", layer: "Top", net: "GND", points: [[1, 1], [39, 1], [39, 29]], copperBasis: {inputs: "at 20", contours: "imported"}};
  brd.items = [via, pour]; U.reset(proj);
  const tgt = copy(proj); tgt.documents.find(d => d.id === brd.id).items = [{...via, x: 25}, {...pour, copperBasis: {inputs: "at 25", contours: "poured at 25"}}];
  const plan = E.plan(proj, tgt), base2 = U.reviewMark(proj), before = U.mark(proj); pour.copperBasis = {inputs: "at 20", contours: "poured at 20"}; J.record(proj);
  const lbl = () => WaffleHistoryPanel.summarize(U.changes(before, U.mark(proj))).label; eq(lbl(), "No visible change");
  deq(E.restore(miniHost(proj), plan, "Restore", U.sinceReview(base2)), {applied: 1, preserved: 1}); deq([via.x, pour.copperBasis], [25, {inputs: "at 20", contours: "poured at 20"}]);
  J.record(proj); eq(lbl(), "Move via"); via.x = 20; pour.points = pour.points.map(([x, y]) => [x + 1, y]); J.record(proj); eq(lbl(), "Move pour");
  const tblCase = (name, init, editRev, editLive) => {
    const p2 = Waffle.project(name), st = T.create(2, 2, () => String(++id)), it = tbl(init(st)); p2.documents[0].items = [it];
    const t2 = copy(p2); editRev(t2.documents[0].items[0], st); const pl = E.plan(p2, t2); editLive(it, st, pl); return {p2, it, pl, st};
  };
  for (const occupied of [true, false]) {
    let repl;
    const {p2, it, pl} = tblCase("Durable", s => occupied ? T.change(s, s.rows[0].id, s.columns[0].id, {content: lit("Common")}) : s,
      (r, s) => { r.x = 3; r.widget.state = T.change(r.widget.state, s.rows[0].id, s.columns[0].id, {content: lit("Earlier")}); },
      (it2, s, pl2) => {
        eq(pl2.ops.length, 2); T.get(it2.widget.state, s.rows[0].id, s.columns[0].id);
        repl = {id: "replacement-cell", rowId: s.rows[0].id, columnId: s.columns[0].id, content: lit("Common")};
        if (occupied) it2.widget.state.cells[0] = repl; else it2.widget.state.cells.push(repl);
      });
    deq([E.restore(miniHost(p2), pl, "Restore"), it.x, it.widget.state.cells], [{applied: 1, preserved: 1}, 3, [repl]]);
  }
  for (const blocked of [false, true]) {
    const {p2, it, pl, st} = tblCase("Legacy", s => { s.cells = [{id: "legacy-cell", rowId: s.rows[0].id, columnId: s.columns[0].id, content: lit("Old row")}]; return s; },
      (r, s) => { r.x = 3; r.widget.state.cells[0].rowId = s.rows[1].id; },
      (it2, s) => { if (blocked) it2.widget.state = T.change(s, s.rows[1].id, s.columns[0].id, {content: lit("Occupant")}); });
    deq([E.restore(miniHost(p2), pl, "Restore"), it.x, it.widget.state.cells[0].id, it.widget.state.cells[0].rowId],
      [blocked ? {applied: 1, preserved: 1} : {applied: 2, preserved: 0}, 3, "legacy-cell", blocked ? st.rows[0].id : st.rows[1].id]);
    if (blocked) eq(T.get(it.widget.state, st.rows[1].id, st.columns[0].id).content.text, "Occupant");
  }
}
// 4. Restored order declared as reorder (order: true) on sizes 12 & 3000.
for (const size of [12, 3000]) withVerify("throw", () => {
  const rnd = lcgFloat(91 + size), q = {format: "atrium", version: 1, name: "Order",
    library: Array.from({length: size}, (_, k) => ({id: "d" + k, name: "D" + k, footprint: {pads: [], shapes: []}})),
    documents: [{...Waffle.sheet("pcb", "Board"), id: "b", items: Array.from({length: size}, (_, k) => lblItem("i" + k, "L" + k, k))}]};
  const qhost = makeHistoryHost(q), {h: hist, f: fut} = qhost;
  try {
    U.reset(); U.mark(q);
    for (let s = 0; s < 24; s++) {
      const earlier = copy(q), c = rnd(4), d = earlier.documents[0]; shuffleList(c === 1 ? earlier.library : d.items, 2 + rnd(5), rnd, {forceMove: true});
      if (c === 2) { d.items[rnd(d.items.length)].x += 1; earlier.library[rnd(size)].name = "N" + s; }
      if (c === 3) d.items.splice(rnd(d.items.length), 0, lblItem("n" + s, "New", -s, 1));
      const before = json(q), st = J.stats(), res = E.restore(qhost, E.plan(copy(q), earlier), "Order"), now = J.stats();
      ok(res.applied > 0 && json(q) === json(earlier) && now.full === st.full && now.missed === st.missed);
      if (c < 3) eq(now.told - st.told, now.structure - st.structure);
      const after = json(q);
      for (const [dir, exp] of [[-1, before], [1, after]]) { U.jump(hist, fut, U.mark(q), dir); J.touch(q, undefined, true); J.sync(); eq(json(q), exp); }
    }
    eq(U.stats().mismatch, 0);
  } finally { U.reset(); }
});
console.log("PASS visual history");
