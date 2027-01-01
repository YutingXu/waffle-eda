"use strict";
// Undo store (app/kernel/transactions/undo-store.js): round trips, random sequences, outside changes,
// identity, derived changes, branches, labels, legacy entries, byte budget, compact tables, 25.6k board.
const H = require("../support/history-test.cjs");
const {ok, eq, neq, deq, throws, clone, json, clock, med, load, lcg, lcgShift, saveGlobals, withVerify, countJsonCalls, makeBoard, makeDenseItems, roundTrip} = H;
const {U, J, setBudget} = H.loadUndo(64), SESSION = {}, IMPORTS = {}, B = p => p.documents.find(d => d.id === "b1"), I = p => B(p).items;
const editor = p => H.makeEditor(p, {meta: {current: "b1", fileSession: SESSION, imports: IMPORTS}}), held = () => { const st = U.stats(); return st.bytes - st.shadow; };
{ // 1. Revision chunks outside history; basic edit/undo/fork/redo; lazy folder reconcile; verified folder cursor.
  const p = {name: "Drafts", documents: [{id: "s", kind: "schematic", name: "Sheet", items: []}], revisions: [], revisionStore: {}}, e = editor(p);
  e.edit(() => { p.revisionStore["a".repeat(32)] = "v" + "x".repeat(200000); p.revisions.push({id: "r1", letter: "A", status: "draft", root: "a".repeat(32)}); });
  e.edit(() => { p.revisionStore["b".repeat(32)] = "v1"; p.revisions = [...p.revisions, {id: "r2", letter: "B", status: "draft", root: "b".repeat(32)}]; });
  ok(U.stats().bytes < 100000 && U.stats().shadow < 100000 && e.go(-2)); deq([p.revisions, Object.keys(p.revisionStore).length], [[], 2]);
  ok(e.go(2)); deq(p.revisions.map(r => r.letter), ["A", "B"]);
  const part = {id: "p", kind: "part", ref: "R1", value: "1k"}, e2 = editor({name: "History", documents: [{id: "s", kind: "schematic", name: "Sheet", items: [part]}]});
  e2.edit(() => { part.value = "5k"; }); ok(e2.go(-1)); eq(part.value, "1k"); e2.edit(() => { part.value = "3k"; }); e2.edit(() => { part.value = "9k"; });
  ok(e2.go(-1)); eq(part.value, "3k"); ok(e2.go(1)); eq(part.value, "9k");
  const p3 = makeBoard(32), e3 = editor(p3), orig = p3.documents[1].items[0], ver = J.libraryVersion();
  const child = {id: "external", kind: "schematic", name: "Added sheet", items: []}, other = {id: "second", kind: "schematic", name: "Second", items: []};
  U.reconcile(p3, () => p3.documents.push(child), {structureChanged: true}); deq([U.stats().shadow, J.libraryVersion(), J.root() === p3], [0, ver, true]);
  const val = orig.value; e3.edit(() => { orig.value = "10k"; }, "Change part");
  const prior = J.libraryVersion(); U.reconcile(p3, () => p3.documents.push(other), {structureChanged: true});
  eq(J.libraryVersion(), prior); e3.go(-1); deq([orig.value, p3.documents.at(-1) === other], [val, true]); e3.go(1); deq([orig.value, p3.documents.at(-2) === child], ["10k", true]); U.reset();
  const beforeLib = J.libraryVersion(); U.reconcile(p3, () => p3.library.push({id: "d-new", name: "Loaded"}), {library: true});
  ok(J.libraryVersion() > beforeLib && U.stats().shadow === 0); U.reset();
  const p4 = makeBoard(16), d = B(p4), item = d.items[5], h = [], f = [], x = item.x;
  { // A folder as it was read gives its definitions the versions they keep once the journal holds it.
    U.reset(p4); const [def] = p4.library, first = J.definitionVersion(def); ok(first != null && J.root() !== p4); eq(J.definitionVersion({...def}), null);
    J.sync(p4); eq(J.definitionVersion(def), first); U.reconcile(p4, () => p4.library.push({id: "d-unused", name: "Unused"}), {library: true});
    deq([J.root() === p4, J.definitionVersion(def), J.definitionVersion(p4.library.at(-1)) > first], [true, first, true]);
    U.reconcile(p4, () => { def.name = "Edited"; }, {library: true}); ok(J.definitionVersion(def) > first); U.reset();
  }
  const seq0 = () => { U.reset(p4); return J.recordedChanges(d, null).seq; };
  const shown = seq0(), v4 = J.libraryVersion(); eq(U.stats().shadow, 0);
  const b = U.mark(p4, {current: d.id}); item.x += 1; U.checkpoint(h, f, b, "Move part"); J.record(p4, {doc: d, items: [item]});
  const ed = J.recordedChanges(d, shown); deq([[...ed.ids], ed.items.get(item.id) === item, J.libraryVersion()], [[item.id], true, v4]);
  ok(U.jump(h, f, U.mark(p4), -1)); eq(item.x, x); ok(U.jump(h, f, U.mark(p4), 1)); eq(item.x, x + 1);
  const unrep = seq0(); item.x += 1; J.touch(p4); J.sync(p4); eq(J.recordedChanges(d, unrep).ids, null);
  const oldDef = seq0(), oldVer = J.libraryVersion(); U.reconcile(p4, () => { p4.library[0].footprint = {name: "Replacement"}; }, {library: true}); U.mark(p4);
  ok(J.recordedChanges(d, oldDef).ids === null && J.libraryVersion() > oldVer);
  const oldOwner = seq0(); U.mark(makeBoard(16)); eq(J.recordedChanges(d, oldOwner).ids, null); U.reset();
}
// 2. Every kind of change round-trips under strict verification; key-order changes restore cheaply.
withVerify("throw", () => {
  const e = editor(makeBoard()), states = [json(e.project)], steps = [
    p => { I(p)[5].x += 1; }, p => { I(p)[7].points = I(p)[7].points.map(q => [q[0] + 1, q[1]]); },
    p => { I(p)[8].points[0][0] = 99; }, p => { I(p).push({id: "new1", kind: "via", x: 1, y: 1}); },
    p => { I(p).splice(3, 0, {id: "new2", kind: "via", x: 2, y: 2}); }, p => { B(p).items = I(p).filter(i => !/^t1\d$/.test(i.id)); },
    p => { const it = I(p); [it[0], it[1]] = [it[1], it[0]]; }, p => { I(p)[11].locked = true; }, p => { delete I(p)[12].net; },
    p => { I(p)[13] = {...I(p)[13], width: 3}; }, p => { B(p).outline = [[0, 0], [20, 0], [20, 20]]; },
    p => { B(p).pcbDrawing.pours[0] = {...B(p).pcbDrawing.pours[0], data: "C".repeat(30000)}; },
    p => { B(p).pcbDrawing = {...B(p).pcbDrawing, extraKey: 1}; }, p => { delete B(p).grid; }, p => { B(p).rules = {clearance: .2}; },
    p => { p.name = "Renamed"; p.layers.push("Top"); }, p => { p.documents.push({id: "s2", kind: "schematic", name: "Power", items: []}); },
    p => { p.documents = p.documents.filter(d => d.id !== "s1"); }, p => { p.library[3].name = "Changed"; p.library.splice(0, 1); },
    p => { p.extra.deep.deeper[2].x = 4; }, p => { const q = clone(p); q.name = "Opened"; return q; }, p => { I(p)[0].x = -1; }];
  for (const f of steps) { e.edit(f); states.push(json(e.project)); } roundTrip(e, states, {label: "steps"});
  e.go(-9); eq(json(e.project), states[steps.length - 9]); e.go(4); eq(json(e.project), states[steps.length - 5]);
  e.go(-100); eq(json(e.project), states[0]); e.go(100); eq(json(e.project), states[steps.length]); ok(J.stats().restored > 40 && J.stats().missed === 0);
  for (const declared of [false, true]) {
    const rnd = lcg(declared ? 5 : 3), ed = editor(makeBoard(declared ? 3000 : 40)), p = ed.project, d = B(p), st = [json(p)]; U.mark(p);
    const reorder = (o, ch) => {
      const keys = Object.keys(o).filter(k => o[k] !== undefined && typeof o[k] !== "function"), vals = {};
      for (const k of keys) { vals[k] = o[k]; delete o[k]; }
      for (let i = keys.length - 1; i > 0; i--) { const j = rnd(i + 1); [keys[i], keys[j]] = [keys[j], keys[i]]; }
      for (const k of keys) o[k] = vals[k]; ch?.(o);
    };
    const edit = (fn, hint) => { const m = U.mark(p, {current: "b1"}); fn(); U.checkpoint(ed.history, ed.future, m); if (declared) J.record(p, hint); else { J.touch(p); J.sync(); } };
    for (let s = 0; s < 30; s++) {
      const c = rnd(4), before = J.stats(), sh = U.stats().bytes;
      const [fn, hint] = [[() => reorder(p), [{fields: ["name"]}]], [() => reorder(p, o => { o.name = "Rev " + s; }), [{fields: ["name"]}]],
        [() => reorder(d, o => { o.grid = .1 * (1 + rnd(5)); }), [{doc: d, items: [], fields: ["grid"]}]], [() => reorder(d.pcbDrawing), [{doc: d, items: [], fields: ["pcbDrawing"]}]]][c];
      edit(fn, hint); ok(U.stats().bytes - sh < 4096); if (declared) eq(J.stats().full, before.full); st.length = ed.history.length + 1; st[ed.history.length] = json(p);
    }
    roundTrip(ed, st, {jumps: 10, rnd, label: "key-order-" + declared}); deq([J.stats().missed, U.stats().mismatch], [0, 0]);
    if (declared) withVerify(undefined, () => {
      const m = U.mark(p, {current: "b1"}); reorder(p); U.checkpoint(ed.history, ed.future, m); J.record(p, [{fields: ["name"]}]);
      ed.go(-1); ed.go(1); ok(countJsonCalls(() => U.jump(ed.history, ed.future, U.mark(p, {current: "b1"}), -1), {parse: true}).calls < 8);
    });
  }
});
{ // 3. Identity in place, 600 random steps, first-undo single full scan, revision params, post-restore verify.
  const e = editor(makeBoard()), items = I(e.project), keep = items[999], edited = items[5], doc = B(e.project);
  e.edit(p => { I(p)[5].x += 3; }); e.go(-1); ok(I(e.project) === items && I(e.project)[999] === keep && I(e.project)[5] === edited && B(e.project) === doc);
  e.go(1); ok(I(e.project)[5] === edited && edited.x === 8);
  const rnd = lcg(11), er = editor(makeBoard(300)), line = [json(er.project)]; let at = 0, nid = 0;
  const ops = [p => { I(p)[rnd(I(p).length)].x = rnd(100); }, p => { I(p)[rnd(I(p).length)].points = [[rnd(9), rnd(9)]]; },
    p => { I(p).splice(rnd(I(p).length + 1), 0, {id: "r" + (++nid), kind: "via", x: rnd(50), y: 0}); },
    p => { if (I(p).length > 5) I(p).splice(rnd(I(p).length), 1 + rnd(3)); }, p => { B(p).items = I(p).filter(() => rnd(40)); },
    p => { const it = I(p), a = rnd(it.length), b = rnd(it.length); [it[a], it[b]] = [it[b], it[a]]; },
    p => { const o = I(p)[rnd(I(p).length)]; if (o.tag) delete o.tag; else o.tag = "t" + rnd(9); }, p => { p.name = "n" + rnd(99); },
    p => { B(p).outline.push([rnd(9), rnd(9)]); }, p => { p.documents[0].items.push({id: "w" + (++nid), kind: "wire", points: [[0, 0], [1, rnd(5)]]}); }];
  for (let n = 0; n < 600; n++) {
    const c = rnd(10);
    if (c < 6) { er.edit(ops[rnd(ops.length)]); line.length = at + 1; line.push(json(er.project)); at++; }
    else if (c < 8) { const k = 1 + rnd(3); if (er.go(-k)) at = Math.max(0, at - k); }
    else if (c < 9) { const k = 1 + rnd(2); if (er.go(k)) at = Math.min(line.length - 1, at + k); }
    else { er.derive(p => { B(p).pcbDrawing.pours[1].count = rnd(9); }); line[at] = json(er.project); }
    eq(json(er.project), line[at], "step " + n);
  }
  eq(J.stats().missed, 0);
  const es = editor(makeBoard(3000)), ds = B(es.project), it = I(es.project)[7]; es.edit(() => { it.x += 1; }); es.edit(() => { I(es.project).splice(40, 3); }); J.sync();
  const first = J.stats().full; es.go(-1); es.go(1); const s0 = J.stats(); eq(s0.full - first, 1);
  es.go(-1); es.go(-1); es.go(1); es.go(1); J.sync(); const s1 = J.stats(); deq([s1.full - s0.full, s1.restored - s0.restored], [0, 0]);
  U.jump(es.history, es.future, U.mark(es.project), -1); es.project.units = "mil"; J.touch(es.project, {fields: ["units"]}, true); J.sync();
  eq(J.stats().full - s0.full, 0); const kept = json(es.project); es.edit(() => { it.y = 99; }); es.go(-1); eq(json(es.project), kept); eq(ds.items[7], it);
  const ep = editor(makeBoard(40)), dp = B(ep.project);
  const seen = () => { const {parameters, ...r} = J.documentVersions(dp, ep.project); return [parameters, json(r).replace(/"outer":\d+/, ""), J.libraryVersion()]; };
  ep.edit(() => { dp.items[0].x += 1; }); J.sync();
  for (const ch of [p => { p.revision = {letter: "A", status: "draft"}; }, p => { p.revision.status = "released"; },
    p => { p.revisions = [{id: "a"}]; }, p => { p.revisions.push({id: "b"}); p.releases = [{id: "r", packages: []}]; }]) {
    const [p0, r0, l0] = seen(); ep.edit(() => ch(ep.project)); J.sync(); const [p1, r1, l1] = seen(); ok(p1 > p0 && l1 === l0 && r1 === r0);
  }
}
withVerify("throw", () => {
  const e = editor(makeBoard(200)), item = I(e.project)[3]; e.edit(() => { item.x += 1; }); e.go(-1); U.jump(e.history, e.future, U.mark(e.project), 1);
  item.width = 7; J.touch(e.project, undefined, true); throws(() => J.sync(), /after an undo or redo/); eq(J.stats().missed, 1);
  U.jump(e.history, e.future, U.mark(e.project), -1); e.project.units = "mm"; J.touch(e.project, {fields: ["units"]}, true); J.sync(); eq(J.stats().missed, 1);
  for (const big of [false, true]) {
    const ed = editor(makeBoard(big ? 3000 : 40)), d = B(ed.project), dr = d.pcbDrawing, sh = ed.project.documents[0], w = sh.items[0], first = ed.project, s0 = json(ed.project);
    ed.edit(() => { d.pcbDrawing = {...dr, extraKey: 1}; }); J.sync(); delete dr.annotations; dr.annotations = {late: true}; dr.late = 1;
    ed.go(-1); eq(d.pcbDrawing, dr); eq(json(ed.project), s0); ed.edit(() => { I(ed.project)[1].x = 5; }); ed.go(-1); eq(json(ed.project), s0);
    ed.edit(() => { ed.project.documents = ed.project.documents.filter(x => x !== sh); }); J.sync();
    sh.items.push({id: "late", kind: "wire", points: [[0, 0], [2, 2]]}); w.points[1][0] = 9; sh.name = "Renamed while out";
    ed.go(-1); ok(ed.project.documents[0] === sh && sh.items[0] === w); eq(json(ed.project), s0); ed.go(1); ed.go(-1); eq(json(ed.project), s0);
    ed.edit(() => { const q = clone(ed.project); q.name = "Opened"; return q; }); J.sync(); first.name = "Changed after Open"; I(first)[1].x = -1;
    ed.go(-1); ok(ed.project === first && J.stats().missed === 0); eq(json(ed.project), s0);
  }
});
{ // 4. Shallow copies sharing nested containers, frozen sheets, revisionStore/null, Don't Save.
  const e = editor(makeBoard(20)), d = B(e.project), region = data => [{polygon: "g", data}];
  const back = (step, st) => { step(); eq(json(e.project), st); }, tip = () => e.go(0, U.branches().at(-1).trees.at(-1));
  e.edit(() => { d.pcbDrawing.pours = region("first"); }); e.edit(() => { d.pcbDrawing = {...d.pcbDrawing, note: 1}; });
  const poured = json(e.project); e.go(-2); e.edit(() => { d.pcbDrawing.pours = region("second"); }); back(tip, poured);
  const s = e.project.documents.find(x => x.kind === "schematic"); e.edit(() => { s.sheet = {size: "A4", params: {Title: "First"}}; }); const first = json(e.project);
  e.edit(() => { s.sheet = {...s.sheet, size: "A3"}; }); const sized = json(e.project); e.edit(() => { s.sheet.params.Title = "Second"; }); const titled = json(e.project);
  back(() => e.go(-1), sized); back(() => e.go(-1), first); back(() => e.go(2), titled); e.edit(() => { e.project.documents[e.project.documents.indexOf(d)] = {...d, name: "Copy"}; });
  e.edit(() => { I(e.project)[1].x = 77; B(e.project).pcbDrawing.pours.push(...region("third")); }); eq(json(U.project(e.history.at(-2))), titled); back(() => e.go(-2), titled);
  const b1 = B(e.project), replace = () => { const p = e.project; p.documents[p.documents.indexOf(B(p))] = {...B(p), name: "Copy"}; };
  e.edit(() => { b1.items = b1.items.slice(2); }); e.edit(replace); const shorter = json(e.project);
  e.go(-2); e.edit(() => { b1.items = [...b1.items, {id: "more", kind: "track", points: []}]; }); back(tip, shorter);
  const start = json(e.project), pour = data => () => { B(e.project).pcbDrawing.pours = region(data); };
  e.edit(pour("before")); e.edit(replace); e.edit(pour("after")); const end = json(e.project); back(() => e.go(-3), start); back(() => e.go(3), end);
  const make = () => {
    const p = makeBoard(10); p.rules = {list: [], keys: {a: {width: 1}}};
    p.documents[0].sheet = {size: "A4", params: {Title: "First"}}; B(p).pcbDrawing.annotations = {dims: [{id: "q", x: 1}]}; return p;
  };
  for (const [copy, write, prep] of [
    [p => { const db = B(p); db.pcbDrawing = {...db.pcbDrawing, annotations: {...db.pcbDrawing.annotations}, k: 1}; }, p => { B(p).pcbDrawing.annotations.dims[0].x = 9; }],
    [p => { p.rules = {...p.rules, keys: {...p.rules.keys, b: 1}}; }, p => { p.rules.keys.a.width = 9; }],
    [p => { p.documents[1] = {...B(p), items: I(p).map(i => ({...i}))}; }, p => { I(p)[1].points[0][0] = 99; }],
    [p => ({...p, name: "Copy"}), p => { p.documents[0].sheet.params.Title = "Second"; }],
    [p => { p.documents[0].sheet = {...p.documents[0].sheet, size: "A3"}; }, p => { p.documents[0].sheet.params.Title = "Second"; }, p => Object.freeze(p.documents[0].sheet)]]) {
    const pr = make(), ed = editor(pr); prep?.(pr); const st = [json(ed.project)];
    for (const fn of [copy, write]) { ed.edit(fn); st.push(json(ed.project)); }
    eq(json(U.project(ed.history[0])), st[0]); let heard; const off = U.onAuthored((_r, _d, live) => { heard = json(live); });
    ed.go(-1); eq(json(ed.project), st[1]); ed.go(-1); deq([json(ed.project), heard], [st[0], st[0]]); ed.go(2); eq(json(ed.project), st[2]); off();
  }
  const em = editor(make()), dm = B(em.project), list = dm.items; em.edit(p => { p.documents = [dm, p.documents[0], {...dm, id: "copy"}]; }); J.sync(); eq(dm.items, list);
  const pc = makeBoard(5); pc.revisionStore = {chunk: "v1"}; pc.owner = null; const ec = editor(pc); J.sync(pc); const beforeC = json(pc);
  ec.edit(q => ({...q, name: "Copy"})); J.sync(); deq(U.project(ec.history[0]).revisionStore, {chunk: "v1"});
  delete pc.owner; ec.go(-1); ok(ec.project === pc && pc.owner === null); deq([pc.revisionStore, JSON.parse(json(pc))], [{chunk: "v1"}, JSON.parse(beforeC)]);
  const e2 = editor(makeBoard(10)), p2 = e2.project, it2 = p2.documents[0].items[0], f2 = json(p2), cp = name => () => { p2.documents[0] = {...p2.documents[0], name}; };
  e2.edit(() => { cp("B")(); it2.points[0][0] = 2; }); e2.edit(cp("C")); const l2 = json(p2); e2.go(-2); eq(json(p2), f2); e2.go(2); eq(json(p2), l2);
  const pd = makeBoard(10); B(pd).lengthTuning = {version: 1, targets: {"class:A": 10}, groups: []}; B(pd).notesLayer = {id: "n", print: true};
  const ed = editor(pd), dd = B(pd), std = [json(pd)], step = fn => { ed.edit(fn); std.push(json(pd)); };
  J.sync(pd); const saved = U.savedMark(pd), befT = dd.lengthTuning, befL = dd.notesLayer;
  step(() => { dd.lengthTuning = {...dd.lengthTuning, groups: [{name: "G"}]}; dd.notesLayer = {...dd.notesLayer, print: false}; });
  step(() => { const was = {...U.savedView(saved).doc("b1")}; for (const k of Object.keys(dd)) delete dd[k]; Object.assign(dd, was); });
  ok(std[2] === std[0] && dd.lengthTuning !== befT && dd.lengthTuning.targets !== befT.targets && dd.notesLayer !== befL);
  step(() => { dd.lengthTuning.targets["class:A"] = 20; }); eq(json(U.project(ed.history[0])), std[0]); for (let i = 2; i >= 0; i--) { ed.go(-1); eq(json(pd), std[i]); }
}
// 5. Derived refills, copper measurement, rollback, branches, labels, legacy entries, byte budget & 25.6k board.
const LIMIT = 4 * 1048576, NOTE = "n".repeat(1000);
{
  const reg = polygon => ({polygon, data: polygon}), size = "z".repeat(50000);
  const mkPour = () => { const ed = editor(makeBoard(20)), d0 = B(ed.project); d0.pcbDrawing.pours = [reg("a"), reg("b")]; J.record(ed.project); return [ed, d0]; };
  let [e, d] = mkPour(); e.edit(() => { I(e.project)[1].x = 50; }); e.edit(() => { d.pcbDrawing.pours.splice(0, 1, reg("a2")); }); const top = json(e.project);
  e.go(-1); e.derive(() => { d.pcbDrawing.pours = [reg("c")]; }); const ref = json(e.project); e.go(-1); e.go(1); eq(json(e.project), ref); e.go(-1); e.go(2); eq(json(e.project), top);
  [e, d] = mkPour(); U.prepareMark(); const oldest = json(e.project);
  e.edit(() => { I(e.project)[1].x = 50; d.pcbDrawing.pours.splice(0, 1, reg("a2")); }); const top2 = json(e.project);
  e.go(-1); eq(e.history.length, 0); e.derive(() => { d.pcbDrawing.pours = [reg("b9")]; }); J.sync(); U.prepareMark();
  e.go(1); eq(json(e.project), top2); e.go(-1); eq(json(e.project), oldest);
  e = editor(makeBoard(20)); d = B(e.project); e.edit(() => { I(e.project)[1].x = 50; }); e.edit(() => { I(e.project)[1].x = 60; }); e.go(-1); U.stats();
  e.derive(() => { d.pcbDrawing = {pours: [{polygon: "g", data: size}]}; d.name = size; }); e.go(-1);
  const kept = U.stats().history; eq(U.copperBytes(), U.copperBytes(true)); for (const s of e.future) s.bytes = s.coppers = undefined; eq(kept, U.stats().history);
  const prevEnv = process.env.ATRIUM_UNDO_VERIFY; delete process.env.ATRIUM_UNDO_VERIFY;
  try { withVerify("", () => {
    e = editor(makeBoard(20)); d = B(e.project); d.pcbDrawing.pours = [{polygon: "g", data: size}]; J.record(e.project); U.prepareMark();
    e.edit(() => { d.pcbDrawing = {...d.pcbDrawing, note: 1}; }); J.sync();
    const drag = U.mark(e.project); d.pcbDrawing.pours = []; J.touch(e.project); J.sync(); ok(U.copperBytes() >= 50000); U.rollback(drag); eq(U.copperBytes(), 0);
  }); } finally { if (prevEnv !== undefined) process.env.ATRIUM_UNDO_VERIFY = prevEnv; }
  e = editor(makeBoard(100)); e.edit(p => { I(p)[1].x = 50; }); e.derive(p => { B(p).pcbDrawing.pours[0].count = 7; }); const s1 = json(e.project);
  e.edit(p => { I(p)[2].x = 60; }); const s2 = json(e.project); e.go(-1); eq(json(e.project), s1); e.derive(p => { B(p).pcbDrawing.pours[0].count = 9; }); e.go(1); eq(json(e.project), s2);
  e = editor(makeBoard(100)); const s0 = json(e.project), before = U.mark(e.project, {});
  I(e.project)[3].width = 9; I(e.project).push({id: "x"}); J.touch(e.project); J.sync(); eq(U.rollback(before), e.project); deq([json(e.project), e.history.length], [s0, 0]);
  e = editor(makeBoard(200)); e.edit(p => { p.name = "A"; }, "Rename A"); e.edit(p => { p.name = "B"; }); e.edit(p => { p.name = "C"; });
  e.go(-2); eq(e.project.name, "A"); e.edit(p => { p.name = "Z"; }); eq(e.future.length, 0);
  const [br] = U.branches(); ok(br); deq([br.trees.map(t => U.project(t).name), U.project(br.fork).name, e.project.name], [["B", "C"], "A", "Z"]);
  const sw = e.go(0, br.trees.at(-1)); ok(sw.fileSession === SESSION && sw.imports === IMPORTS); deq([e.project.name, U.current().label], ["C", "Switch to branch"]);
  e.go(-1); eq(e.project.name, "Z"); for (let k = 0; k < 12; k++) { e.go(-1); e.edit(p => { p.name = "x" + k; }); } ok(U.branches().length <= U.limits.MAX_BRANCHES);
  e = editor(makeBoard(50)); U.action("annotate"); e.edit(p => { p.name = "N"; }); eq(U.current().action, "annotate");
  e.edit(p => { p.name = "M"; }, "Rename project"); eq(U.current().label, "Rename project"); e.go(-1); eq(U.current().action, "annotate"); e.go(1);
  e.edit(p => { I(p)[0].x += 1; I(p).push({id: "v9", kind: "via"}); B(p).items = I(p).filter(i => i.id !== "t2"); });
  const ch = U.changes(e.history.at(-1), U.live(1)).find(c => c.path === "items");
  deq([ch.doc.id, ch.added.map(i => i.id), ch.removed.map(i => i.id), ch.modified.map(m => m[1].id), ch.modified[0][0].x + 1], ["b1", ["v9"], ["t2"], ["p0"], ch.modified[0][1].x]);
  e.go(-1); deq(U.changes(null, e.future.at(-1)).find(c => c.path === "items").added.map(i => i.id), ["v9"]);
  U.reset(); let pr = makeBoard(300); const hist = [], fut = [], leg = () => ({project: json(pr), current: "b1", selected: null, ids: []}), sts = [json(pr)];
  for (let k = 0; k < 3; k++) { hist.push(leg()); I(pr)[k].width = 1 + k; sts.push(json(pr)); }
  const bLeg = leg(); pr.name = "after load"; sts.push(json(pr)); U.checkpoint(hist, fut, bLeg); J.touch(pr); J.sync(); ok(hist.every(t => t.pos != null));
  U.jump(hist, fut, U.mark(pr, {}), -4); pr = J.root(); eq(json(pr), sts[0]); U.jump(hist, fut, U.mark(pr, {}), 4); pr = J.root(); eq(json(pr), sts[4]);
  const noted = n => { const p = makeBoard(n); for (const i of I(p)) i.note = NOTE + i.id; return p; }; setBudget(4); e = editor(makeBoard(8000));
  for (let k = 0; k < 40; k++) e.edit(p => { for (const i of I(p)) if (i.kind === "track") i.width += .001; });
  ok(U.stats().history <= U.stats().budget && e.history.length > 1 && e.history.length < 40); e = editor(noted(4000)); for (let k = 1; k <= 30; k++) e.edit(p => { I(p)[k].width = k; });
  ok(U.stats().shadow > LIMIT && e.history.length === 30 && held() < 100000);
  for (let k = 0; k < 6; k++) e.edit(p => { for (const i of I(p).slice(0, 1000)) i.note = NOTE + k + i.id; });
  ok(held() <= LIMIT && e.history.length > 1 && e.history.length < 6 && U.stats().history === held());
  e = editor(noted(2500)); e.edit(p => { p.name = "Before"; }); e.edit(p => { p.documents.reverse(); }); e.edit(p => { p.name = "After"; }); eq(e.history.length, 3);
  const sameCopy = ed => { J.sync(); const o = U.create(); o.journal.record(ed.project); eq(U.stats().shadow, o.stats().shadow); o.dispose(); };
  e = editor(makeBoard(200)); J.sync(e.project); e.edit(p => { I(p).length = 50; }); sameCopy(e); e.go(-1); sameCopy(e); e.go(1); sameCopy(e);
  e.edit(p => { p.documents.pop(); }); e.go(-1); sameCopy(e);
  const p = makeBoard(10), late = Array.from({length: 20}, (_, n) => ({id: "late" + n, kind: "schematic", name: "Late " + n, items: []}));
  p.documents.push(...late); e = editor(p); J.sync(p);
  for (const doc of late) U.reconcile(p, () => { for (let i = 0; i < 1000; i++) doc.items.push({id: doc.id + "-" + i, kind: "text", text: NOTE}); }, {doc});
  for (const doc of late) e.edit(q => { q.documents.splice(q.documents.indexOf(doc), 1); }); ok(held() > 3e6 && held() <= LIMIT && e.history.length > 1 && e.history.length < 5);
  const SIZE = 1500000, pcb = (id, c) => ({id, kind: "pcb", name: id, items: [], pcbDrawing: {annotations: {}, pours: [{polygon: "g", data: c.repeat(SIZE)}]}});
  const counts = n => { J.sync(); const h = held(); ok(h >= n * SIZE && h < n * SIZE + 20000, h + " vs " + n); };
  const open = () => { const ed = editor({name: "P", library: [], documents: [pcb("a", "a"), pcb("b", "b"), {id: "s", kind: "schematic", items: []}]}); J.sync(ed.project); return ed; };
  setBudget(64); e = open();
  for (const [fn, n] of [[q => { q.documents.push(pcb("c", "c")); }, 0], [q => { q.documents.pop(); }, 1]]) { e.edit(fn); counts(n); }
  for (const [dir, n] of [[-1, 0], [-1, 1], [1, 0], [1, 1]]) { e.go(dir); counts(n); }
  e.go(-2); e.edit(q => { q.name = "Q"; }); eq(U.branches().length, 1); counts(1); e = open();
  for (const [fn, n] of [[q => { q.documents[0] = {...q.documents[0], name: "A2"}; }, 0], [q => { q.documents[0].pcbDrawing = {...q.documents[0].pcbDrawing, note: 1}; }, 0],
    [q => { q.documents[0].pcbDrawing = {annotations: {}, pours: []}; }, 1], [q => { delete q.documents[1].pcbDrawing.pours; }, 2]]) { e.edit(fn); counts(n); }
  e.go(-4); counts(0); e.go(4); counts(2); setBudget(4); e = open();
  for (let k = 0; k < 10; k++) { const b = pcb("n" + k, String(k)); e.edit(q => { q.documents.push(b); }); e.edit(q => { q.documents.pop(); }); }
  ok(held() <= LIMIT && e.history.length > 1 && e.history.length < 8); setBudget(64);
  e = editor({format: "atrium", version: 8, name: "Dense", library: [], documents: [{id: "b1", kind: "pcb", name: "Dense", items: makeDenseItems(160)}]});
  e.edit(() => {}); J.sync(); const b0 = U.stats().bytes, rec = [], undos = [], redos = [];
  for (let k = 0; k < 20; k++) {
    const full0 = J.stats().full, t0 = clock(), before = U.mark(e.project, {}), it = e.project.documents[0].items;
    it[k * 997].x += 1; it[k * 997 + 50].x += 1; U.checkpoint(e.history, e.future, before); J.touch(e.project); rec.push(clock() - t0); eq(J.stats().full, full0); J.sync();
  }
  e.go(-1); e.go(1); J.sync(); const fullSteady = J.stats().full;
  for (const [dir, out] of [[-1, undos], [1, redos]]) for (let k = 0; k < 10; k++) { const t = clock(); e.go(dir); out.push(clock() - t); J.sync(); }
  eq(J.stats().full, fullSteady); ok((U.stats().bytes - b0) / 20 < 4096 && med(rec) < 10 && med(undos) < 25 && med(redos) < 25);
  for (let k = 0; k < 200; k++) {
    const before = U.mark(e.project, {}), it = e.project.documents[0].items;
    for (let j = 0; j < 20; j++) it[(k * 131 + j * 977) % it.length].x += .1; U.checkpoint(e.history, e.future, before); J.touch(e.project); J.sync();
  }
  const tip = json(e.project), steps = e.history.length - 1, fullJump = J.stats().full;
  let t = clock(); e.go(-steps); const back = clock() - t; J.sync(); t = clock(); e.go(steps); const fwd = clock() - t; J.sync();
  eq(json(e.project), tip); ok(J.stats().full - fullJump <= 2 && back < 1500 && fwd < 1500);
}
{ // 6. Rollback, round-trip drag, paint-time readers, O(1) motion, compact tables, idle scheduler.
  let e = editor(makeBoard(50)), S0 = json(e.project), mark = U.mark(e.project, {current: "b1"});
  I(e.project)[5].x += 3; I(e.project)[5].mirror = true; eq(U.rollback(mark), e.project); eq(json(e.project), S0);
  const drag = U.mark(e.project, {current: "b1"}), x0 = I(e.project)[5].x; I(e.project)[5].x = x0 + 7;
  e.derive(p => { B(p).pcbDrawing.pours[1] = {...B(p).pcbDrawing.pours[1], data: "D".repeat(500)}; }); J.sync();
  I(e.project)[5].x = x0; U.rollback(drag); eq(json(e.project), S0); e.edit(p => { I(p)[9].x += 1; }); e.go(-1); eq(json(e.project), S0);
  e = editor(makeBoard(50)); const d2 = U.mark(e.project, {current: "b1"}), x2 = I(e.project)[5].x;
  I(e.project)[5].x = x2 + 4; J.touch(e.project); J.sync(); I(e.project)[5].x = x2; J.touch(e.project); eq(U.changes(d2, {live: true}).length, 0);
  I(e.project)[5].x = x2 + 1; J.touch(e.project); eq(U.changes(d2, {live: true}).length, 1);
  const m2 = U.mark(e.project, {current: "b1"}); I(e.project)[10].x += 2; eq(U.unchanged(m2, e.project), false); I(e.project)[10].x -= 2; eq(U.unchanged(m2, e.project), true);
  e = editor(makeBoard(50)); const d = B(e.project), item = d.items[5], dr = U.mark(e.project, {current: d.id}), start = J.recordedChanges(d).seq;
  item.x += 1; eq(U.unchanged(dr, e.project), false); U.checkpoint(e.history, e.future, dr, "Move part");
  const move = J.recordedChanges(d, start); deq([[...move.ids], move.items.get(item.id) === item], [[item.id], true]);
  e.go(-1); const undo = J.recordedChanges(d, move.seq); deq([[...undo.ids], undo.items.get(item.id).x], [[item.id], 5]);
  e.go(1); const redo = J.recordedChanges(d, undo.seq); deq([[...redo.ids], redo.items.get(item.id).x], [[item.id], 6]);
  const outer = J.outer(), libVer = J.libraryVersion(); e.edit(p => { p.library[0].footprint = {name: "Replacement"}; });
  deq([J.recordedChanges(d, redo.seq), J.unrecorded()], [{seq: null, ids: null, items: null}, true]);
  const lib = J.changed(d, redo.seq); ok(lib.ids.size === 0 && J.outer() > outer && J.libraryVersion() > libVer);
  const afterLib = J.libraryVersion(); item.x += .5; J.record(e.project);
  const vis = J.recordedChanges(d, lib.seq); deq([[...vis.ids], J.unrecorded()], [[item.id], false]);
  e.derive(() => { d.pcbDrawing.pours[0] = {...d.pcbDrawing.pours[0], data: "changed pour"}; });
  deq([J.recordedChanges(d, vis.seq), J.changed(d, vis.seq).ids.size, J.libraryVersion()], [{seq: null, ids: null, items: null}, 0, afterLib]);
  e.edit(p => { p.documents = p.documents.filter(doc => doc === d); }); J.sync(); eq(J.recordedChanges(d, lib.seq).ids, null);
  const p = makeBoard(25600), bd = B(p), items = bd.items, it = items[0], h = [], f = []; U.reset();
  const b = U.mark(p, {current: bd.id}), x = it.x; U.checkpoint(h, f, b, "Move"); it.x += 1; J.record(p, {doc: bd, items: [it]});
  for (const [n, exp] of [[-1, x], [1, x + 1]]) {
    U.jump(h, f, U.mark(p, {current: bd.id}), n); eq(it.x, exp); const parse = JSON.parse, str = JSON.stringify; let change;
    Object.defineProperty(bd, "items", {get() { H.assert.fail("walked"); }, configurable: true}); JSON.parse = JSON.stringify = () => H.assert.fail("serialized");
    try { change = U.motion(bd, 400); } finally { JSON.parse = parse; JSON.stringify = str; Object.defineProperty(bd, "items", {value: items, writable: true, configurable: true, enumerable: true}); }
    ok(change.changed.length === 1 && change.changed[0] === it && !change.removed.length && U.motion(bd, 400) === null);
  }
  const em = editor(makeBoard(8)), dm = B(em.project), im = dm.items[5]; em.edit(() => { dm.items.splice(5, 1); }); em.go(-1);
  const mo1 = U.motion(dm, 400); ok(mo1.changed.length === 1 && mo1.changed[0] === im && !mo1.removed.length);
  em.go(1); const mo2 = U.motion(dm, 400); ok(!mo2.changed.length && mo2.removed.length === 1 && mo2.removed[0] === im); em.edit(() => makeBoard(8)); em.go(-1); eq(U.motion(dm, 400), null); U.reset();
  load("source-file", "table-data"); const T = WaffleTableData, th = [], tf = []; let serial = 0, state = T.create(70, 2, () => "axis-" + (++serial));
  state = T.batch(state, state.rows.flatMap(r => state.columns.map(c => ({rowId: r.id, columnId: c.id, content: {kind: "literal", text: '}, { ["a,b"] \\ ' + r.id}}))));
  const doc = {id: "sheet", kind: "schematic", name: "Table", items: []}, project = {id: "project", library: [], documents: [doc]};
  const ti = {id: "table", kind: "textframe", text: "Original", opaque: {cells: null}, widget: {type: "table", state}}; doc.items.push(ti); U.reset(); U.mark(project); U.prime();
  const edit = (mut, {compound = false, explicit = true, mixed = false} = {}) => {
    const before = U.mark(project), prior = ti.widget.state, st = J.stats(); ti.widget = {...ti.widget, state: mut(prior)};
    if (compound) ti.text = "Scoped frame and cell"; if (mixed) ti.widget.state.columns[0].title = "A changed in place";
    const scope = T.cellUndoScope(doc, ti, prior, ti.widget.state); U.checkpoint(th, tf, before, "Edit table");
    J.record(project, mixed ? [scope, {doc, items: [ti.id]}] : explicit ? scope : {doc, items: [ti]});
    deq([J.stats().tableCells - st.tableCells, J.stats().tableSnapshots], [explicit && !compound && !mixed ? 1 : 0, st.tableSnapshots]);
    return {before, json: json(project), hash: J.hash()};
  };
  const ch = (r, c, text) => s => T.change(s, state.rows[r].id, state.columns[c].id, {content: text === null ? null : {kind: "literal", text}});
  const startT = json(project), initH = J.hash(), first = edit(ch(32, 0, 'new, }, \\ "quoted"')), second = edit(ch(32, 1, null));
  const third = edit(ch(32, 1, "Restored")), full = edit(ch(0, 0, "Compound"), {compound: true}), mixed = edit(ch(0, 1, "Second"), {mixed: true});
  const pre = J.stats().tableSnapshots, summary = U.changeSummary(first.before, second.before);
  deq([summary.rows[0].modified[0][1].widget.state, J.stats().tableSnapshots], [{tableVersion: 1, cellsChanged: true}, pre]);
  const go = (dir, text, hash) => { ok(U.jump(th, tf, U.mark(project), dir)); eq(doc.items[0], ti); deq([json(project), J.hash()], [text, hash]); };
  const walk = steps => { for (const [dir, t, h] of steps) go(dir, t, h); }; walk([[-1, full.json, full.hash], [-1, third.json, third.hash]]); const bRep = J.stats().tableSnapshots;
  walk([[-1, second.json, second.hash], [-1, first.json, first.hash], [-1, startT, initH],
    [1, first.json, first.hash], [1, second.json, second.hash], [1, third.json, third.hash]]); eq(J.stats().tableSnapshots, bRep);
  walk([[1, full.json, full.hash], [1, mixed.json, mixed.hash], [-3, second.json, second.hash]]);
  const alt = edit(ch(69, 0, "Alt")), tip = U.branches().at(-1).trees.at(-1);
  deq([json(U.project(tip)), json(project)], [mixed.json, alt.json]); U.adopt(th, tf, U.mark(project), tip); eq(json(project), mixed.json); go(-1, alt.json, alt.hash);
  const [old, newer] = summary.details()[0].modified[0];
  deq([json(old), json(newer)], [json(JSON.parse(startT).documents[0].items[0]), json(JSON.parse(first.json).documents[0].items[0])]);
  for (let i = 0; i < 520; i++) edit(ch(1, 1, String(i))); ok(th.length <= U.limits.MAX_STEPS && U.stats().bytes < LIMIT && U.stats().mismatch === 0); U.reset();
  const jobs = new Map(); let jid = -1; const sched = () => ({idle(fn) { jobs.set(++jid, fn); return jid; }, cancel(job) { jobs.delete(job); }});
  const prev = U.scheduler(sched());
  try {
    U.reset(); const tracks = Array.from({length: 3000}, (_, i) => ({id: "t" + i, kind: "track", layer: "Top", width: .2, points: [[i, 0], [i + .5, 0]]}));
    const ps = {id: "p", library: [], documents: [{id: "d", kind: "pcb", items: tracks}]};
    U.mark(ps); eq(jobs.size, 1); const [job, warm] = jobs.entries().next().value; eq(job, 0); jobs.delete(job);
    // A late idle turn has 4 ms of its own; the clock stands still, so a slow machine primes the board in one turn too.
    const running = saveGlobals(["performance"]); Object.defineProperty(globalThis, "performance", {configurable: true, value: {now: () => 0}});
    try { warm({didTimeout: true, timeRemaining: () => 0}); } finally { running(); } eq(jobs.size, 0); tracks[0].width = .3; J.touch(ps); eq(jobs.size, 1);
    U.scheduler(null); J.sync(ps); eq(jobs.size, 0); U.reset(); U.scheduler(sched());
    U.mark({id: "p2", library: [], documents: [{id: "d", kind: "pcb", items: tracks}]}); eq(jobs.size, 1); U.scheduler(null); U.reset(); eq(jobs.size, 0);
  } finally { U.reset(); U.scheduler(prev); }
}
{ // 7. Outside changes: 240 random sequences against an independent path-map model.
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v), told = v => v !== undefined && typeof v !== "function";
  const byId = (list, path) => list.length ? list.every(e => plain(e) && e.id != null) : /\/(items|documents|library|layoutBlocks)$/.test(path);
  const places = (o, path = "", depth = 0, out = [[path, o]]) => {
    for (const [k, v] of Object.entries(o)) {
      const at = path + "/" + k;
      if (Array.isArray(v)) { out.push([at, v, o, k]); if (at === "/documents") for (const d of v) out.push([at + "/" + d.id, d]), places(d, at + "/" + d.id, 1, out); }
      else if (plain(v) && depth < 2) { out.push([at, v, o, k]); places(v, at, depth + 1, out); }
    } return out;
  };
  const shape = path => path.replace(/\/documents\/[^/]+/, "/documents/*");
  const read = p => {
    const values = new Map(), orders = new Map();
    for (const [path, v] of places(p)) {
      if (Array.isArray(v) && !byId(v, path)) { values.set(path, json(v)); continue; } values.set(path, "here");
      if (!Array.isArray(v)) { for (const [k, x] of Object.entries(v)) if (told(x) && !Array.isArray(x) && !values.has(path + "/" + k)) values.set(path + "/" + k, json(x)); continue; }
      if (path !== "/library") orders.set(path, v.map(e => e.id));
      if (path !== "/documents") for (const e of v) { ok(!values.has(path + "/" + e.id)); values.set(path + "/" + e.id, json(e)); }
    } return {values, orders};
  };
  const diff = (a, b) => new Map([...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).map(k => [k, [a.get(k), b.get(k)]]));
  const meet = (a, b) => [...a].some(x => [...b].some(y => x === y || x.startsWith(y + "/") || y.startsWith(x + "/")));
  const dangling = p => { const ids = new Set(p.library.map(d => d.id)); return p.documents.flatMap(d => d.items.filter(i => i.kind === "part" && !ids.has(i.def))); };
  const fixture = () => {
    const p = makeBoard(12); for (const i of I(p)) if (i.kind === "part") i.def = "d" + i.x;
    return Object.assign(p, {layoutBlocks: [{id: "lb1", name: "Block"}], settings: {snap: true, width: 1}});
  };
  const samples = new Map(places(fixture()).filter(([, v]) => Array.isArray(v)).map(([p, v]) => [shape(p), json(v[0])])), seen = {user: new Set(), outside: new Set()};
  const count = {undo: 0, redo: 0, branch: 0, preview: 0, kept: 0, lost: 0, late: 0, cursor: 0, replaced: 0, dropped: 0, cancelled: 0, release: 0, apart: 0, peer: 0};
  function sequence(seed, steps, many) {
    let uid = 0, clean = null, line = [], spot = "", held = null;
    const rnd = lcgShift(seed), pick = a => a[rnd(a.length)], id = t => t + ++uid, e = editor(fixture()), p = e.project;
    const log = new Map(), lines = new Map(), foreign = new Set(), gone = new Map(), worked = () => places(p).find(([path]) => path === spot);
    const make = path => {
      const m = JSON.parse(samples.get(shape(path))); if (!plain(m)) return m;
      if (path === "/documents") { for (const i of m.items) i.id = id("i"); m.id = id("s"); return m; }
      if (!byId([m], path)) return {...m, v: id("v")}; Object.assign(m, {id: id("i"), v: id("v")});
      if (path.endsWith("/items")) Object.assign(m, rnd(3) ? {kind: "text", def: undefined} : {kind: "part", def: pick(p.library).id}); return m;
    };
    const change = (who, [path, v, owner, key] = pick(places(p))) => {
      const wrote = []; seen[who].add(shape(path));
      if (Array.isArray(v)) {
        if (!byId(v, path)) wrote.push(path); const c = rnd(8), ids = byId(v, path), used = who === "outside" && path === "/library";
        if (c < 3 || !v.length) {
          const come = Array.from({length: 1 + (rnd(9) ? rnd(2) : many)}, () => make(path));
          const back = path === "/library" && rnd(2) && [...gone.keys()].find(k => !v.some(d => d.id === k.slice(9)));
          if (back) come[0].id = back.slice(9); v.splice(rnd(3) ? rnd(v.length + 1) : v.length, 0, ...come);
        } else if (c < 5 && !used && (v.length > 1 || !["/documents", "/library"].includes(path))) {
          const at = rnd(v.length), [x] = v.splice(at, 1); if (path === "/library" && dangling(p).length) v.splice(at, 0, x);
        } else if (c >= 5 && c < 6 && ids && path !== "/documents") {
          if (path === "/library" && who === "user" && rnd(4)) { const at = rnd(v.length); v[at] = {...v[at], v: id("v")}; count.replaced++; } else pick(v).v = id("v");
        } else if (c >= 6 && c < 7 && ids && v.length > 1) {
          v.push(v.shift()); wrote.push(...v.map(x => path + "/" + x.id));
          if (who === "outside") for (const s of log.values()) s.before.orders.delete(path), s.after.orders.delete(path);
        } else if (c >= 5) owner[key] = [...v];
      } else if (owner && rnd(4) === 0) { owner[key] = {...clone(v), v: id("v")}; wrote.push(path); }
      else {
        const flds = Object.keys(v).filter(k => told(v[k]) && typeof v[k] !== "object" && !["id", "kind", "format"].includes(k));
        if (rnd(4) || !flds.length) v[rnd(2) && flds.length ? pick(flds) : id("k")] = id("v"); else delete v[pick(flds)];
      } return wrote;
    };
    const entry = (before, wrote) => { const after = read(p), moved = diff(before.values, after.values); return {before, after, moved, touched: new Set([...moved.keys(), ...wrote])}; };
    const expected = (from, back, fwd) => {
      const values = new Map(from.values), orders = new Map();
      for (const [sids, side] of [[back, 0], [fwd, 1]]) for (const s of sids) {
        for (const [k, was] of log.get(s).moved) if (was[side] === undefined) values.delete(k); else values.set(k, was[side]);
        for (const [k, ids] of (side ? log.get(s).after : log.get(s).before).orders) orders.set(k, ids);
      } return {values, orders};
    };
    const same = (got, want, what) => {
      deq([...diff(want.values, got.values)].slice(0, 3), [], what);
      for (const [path, ids] of want.orders) {
        const now = got.orders.get(path);
        if (now) { const a = new Set(ids.filter(x => !foreign.has(x))), b = new Set(now); deq(now.filter(x => a.has(x)), ids.filter(x => a.has(x) && b.has(x)), what); }
      }
    };
    const move = (back, fwd, state, go, steps = [...back, ...fwd]) => {
      if (clean && back.length) clean.undone = true;
      const from = read(p), want = expected(from, back, fwd), broken = dangling(p).length, preview = read(U.project(state));
      go(); const got = read(p); same(got, want, "steps"); same(preview, want, "preview"); deq(preview.orders, got.orders);
      const touched = new Set(steps.flatMap(s => [...log.get(s).touched]));
      for (const [path, ids] of from.orders) {
        const now = got.orders.get(path) || [], stays = new Set(ids.filter(x => !touched.has(path + "/" + x) && now.includes(x))); deq(now.filter(x => stays.has(x)), [...stays]);
      }
      if (!broken) eq(dangling(p).length, 0); count.preview++;
    };
    const yielded = sids => { for (const s of sids) for (const k of log.get(s).touched) clean?.outside.add(k); };
    const enter = (options, fn) => {
      if (held?.doc === options.doc) held?.back();
      const before = read(p), h = e.history.map(s => s.sid), f = e.future.map(s => s.sid); let wrote;
      const lost = U.reconcile(p, () => { wrote = fn() || []; }, {...options, held: held?.mark}), {moved, touched} = entry(before, wrote);
      for (const k of moved.keys()) clean?.outside.add(k);
      const h2 = h.length - e.history.length, f2 = f.length - e.future.length; eq(lost, h2 + f2); deq([e.history.map(s => s.sid), e.future.map(s => s.sid)], [h.slice(h2), f.slice(f2)]);
      for (const [k, [was, now]] of moved) {
        if (was === undefined) foreign.add(k.split("/").at(-1));
        const hDef = now === undefined ? undefined : k.startsWith("/library/") ? was === undefined && k : k.includes("/items/") && JSON.parse(now).def && "/library/" + JSON.parse(now).def;
        if (hDef && gone.has(hDef)) touched.add(hDef);
        if (hDef) { clean?.outside.add(hDef); foreign.add(hDef.slice(9)); for (const s of log.values()) if (s.moved.get(hDef)?.includes(undefined)) s.moved.delete(hDef); }
      }
      const newest = (list, paths, key) => list.findLastIndex(s => meet(log.get(s)[key].keys(), paths)) + 1;
      const peers = held?.peers || [], start = held && U.project(held.mark); ok(!held || start);
      const from = peers.length && read(start).values, p2 = peers.filter(s => [...log.get(s).moved].some(([k, [was]]) => from.get(k) !== was)).length;
      for (const [list, n] of [[h, h2], [f, f2], [peers, p2]]) ok(n >= newest(list, moved.keys(), "moved") && (n <= newest(list, touched, "touched") || list === h && p2));
      yielded(peers.splice(0, p2));
      for (const br of U.branches()) {
        const there = lines.get(br); let k = 0; while (there[k] === line[k] && k < there.length) k++; ok(!there.slice(k).some(s => meet(log.get(s).moved.keys(), moved.keys())));
      }
      yielded(h.slice(0, h2)); count.lost += lost; count.kept += e.history.length + e.future.length; return lost;
    };
    const forked = app => { for (const br of U.branches()) if (!lines.has(br)) lines.set(br, [...app, ...br.trees.map(t => t.sid)]); };
    const step = (name, before, wrote) => {
      e.history.at(-1).sid = name; log.set(name, entry(before, wrote));
      for (const [k, [, now]] of log.get(name).moved) if (now === undefined && k.startsWith("/library/")) gone.set(k, (gone.get(k) || 0) + 1);
    };
    const jump = dir => {
      const src = dir < 0 ? e.history : e.future, dst = dir < 0 ? e.future : e.history; if (!src.length) return;
      const k = 1 + rnd(Math.min(dir < 0 ? 3 : 2, src.length)), sids = src.slice(-k).map(s => s.sid).reverse();
      move(dir < 0 ? sids : [], dir > 0 ? sids : [], src.at(-k), () => e.go(dir * k));
      sids.forEach((s, i) => { dst.at(i - k).sid = s; }); line = dir < 0 ? line.slice(0, -k) : [...line, ...sids]; count[dir < 0 ? "undo" : "redo"]++;
    };
    const actions = {
      edit() {
        const before = read(p), wrote = [], name = id("step");
        spot = rnd(3) ? pick(places(p).filter(([path, v]) => rnd(4) === 0 || Array.isArray(v) && byId(v, path)).concat([["/library"]]))[0] : "/library";
        e.edit(() => { for (let k = 1 + rnd(3); k > 0; k--) wrote.push(...change("user", rnd(3) ? worked() : undefined)); }); J.sync(); step(name, before, wrote); forked(line); line = [...line, name];
      },
      undo: () => jump(-1), redo: () => jump(1), between: () => { actions.undo(); actions.outside(); actions.redo(); },
      branch() {
        const br = pick(U.branches()); if (!br) return;
        const t = rnd(br.trees.length), there = lines.get(br).slice(0, lines.get(br).length - br.trees.length + t + 1), before = read(p), name = id("step");
        let k = 0; while (k < line.length && line[k] === there[k]) k++; move(line.slice(k).reverse(), there.slice(k), br.trees[t], () => e.go(0, br.trees[t]), [...line, ...there]);
        step(name, before, [...line, ...there].flatMap(s => [...log.get(s).touched])); forked(line); line = [...line, name]; count.branch++;
      },
      late() {
        const known = rnd(2) ? [...gone.keys()] : [...log.values()].flatMap(s => [...s.moved.keys()].filter(k => k.startsWith("/library/")));
        const path = rnd(3) && known.length ? pick(known) : "/library/" + id("late"), def = {id: path.slice(9), name: "Late"};
        const sheet = {...make("/documents"), items: [{id: id("i"), kind: "part", def: def.id}]}, there = p.library.some(d => d.id === def.id), n = U.branches().length;
        const times = gone.get(path) || 0, steps = [...log.values()].filter(s => s.touched.has(path)).map(s => s.moved.get(path) || []);
        const other = there ? times > 0 : times > 1 || steps.some(([w, nw]) => !w === !nw) || steps.filter(([w]) => !w).length > 1;
        const lost = enter({library: [def], structureChanged: true}, () => {
          p.documents.splice(rnd(p.documents.length + 1), 0, sheet); if (!there) p.library.splice(rnd(p.library.length + 1), 0, def);
        });
        if (!other) { deq([lost, U.branches().length], [0, n]); count.late++; }
      },
      outside() {
        const at = rnd(2) && worked() || pick(places(p)), doc = p.documents.find(d => (at[0] + "/").startsWith("/documents/" + d.id + "/"));
        enter({doc, library: true, structureChanged: true, fields: true}, () => change("outside", at));
      },
      release() {
        const disk = rnd(2) ? [{fields: true}] : undefined, before = read(p);
        if (disk) change("outside", pick(places(p).filter(([path]) => !/^\/(documents|library)/.test(path))));
        for (const k of diff(before.values, read(p).values).keys()) clean?.outside.add(k); yielded(line); if (held) yielded(held.peers.splice(0));
        U.seal(e.history, e.future, disk, held?.mark); count.release++; eq(e.history.length + e.future.length + U.branches().length, 0);
      },
      peer() {
        const free = d => d.items.filter(i => !held.items.includes(i)), doc = pick(p.documents.filter(d => free(d).length)); if (!doc) return;
        const before = read(p), name = id("peer"), item = pick(free(doc));
        J.peerPatch(p, () => { item.v = id("v"); J[uid % 2 ? "record" : "recordLater"](p, {doc, items: [item]}, held.mark); });
        log.set(name, entry(before, [])); held.items.push(item); held.peers.push(name); spot = "/documents/" + doc.id + "/items"; count.peer++;
      },
      drag() {
        const doc = pick(p.documents.filter(d => d.items.length)); if (!doc) return;
        const item = pick(doc.items), had = "x" in item, x = item.x, hint = {doc, items: [item]}, name = id("step");
        const back = () => { if (had) item.x = x; else delete item.x; }, there = () => p.documents.includes(doc) && doc.items.includes(item);
        held = {doc, items: [item], back, mark: U.mark(p), peers: []};
        for (let k = 1 + rnd(3); k > 0 && there(); k--) {
          item.x = id("v"); const by = pick(["late", "outside", "outside", "peer", "peer", "release", ""]); if (by && (by !== "release" || !rnd(4))) actions[by]();
        }
        const {mark, peers} = held, to = item.x; held = null; back(); const before = expected(read(p), [...peers].reverse(), []); item.x = to;
        if (!there() || !rnd(3)) { U.rollback(mark, hint); same(read(p), before, "cancelled"); count.cancelled++; return; }
        if (rnd(4)) item.x = id("v"); const moved = item.x !== x || peers.length > 0; eq(U.unchanged(mark, p, hint), !moved); if (!moved) return;
        U.checkpoint(e.history, e.future, mark, "drag"); J.touch(p, hint); J.sync();
        step(name, before, peers.flatMap(s => [...log.get(s).touched])); forked(line); line = [...line, name]; count.dropped++;
      }
    };
    const cursors = () => {
      const now = read(p);
      if (clean) {
        const moved = [...diff(clean.values, now.values).keys()], nm = k => k.split("/").at(-1);
        const idsOf = ed => ed?.updates && new Set([...ed.updates.map(u => u.after.id), ...ed.structure.flatMap(s => [...s.added.map(i => i.id), ...s.removed])]);
        const edits = J.itemEdits(p, clean.cursor), saved = U.savedChanges(clean.saved), view = U.savedView(clean.saved), review = U.sinceReview(clean.review), out = U.outsideSince(clean.saved);
        if (edits?.updates) { const ids = idsOf(edits); deq(moved.filter(k => !ids.has(nm(k))), []); }
        if (saved) deq(moved.filter(k => k.startsWith("/documents/") && !saved.has(k.split("/")[2])), []);
        if (view) deq([...diff(clean.values, read(view.project()).values)], []); if (review) ok(review.length || !moved.length);
        if (out) {
          const then = read(out.project), own = idsOf(J.itemEdits(p, out.cursor));
          if (!clean.undone) deq([...diff(clean.values, then.values).keys()].filter(k => !meet([k], clean.outside)), []);
          if (own) deq([...diff(then.values, now.values).keys()].filter(k => !own.has(nm(k))), []); count.apart++;
        }
        if (edits?.updates || saved || view || review) count.cursor++;
      }
      if (!clean || rnd(4) === 0) clean = {values: now.values, outside: new Set(), cursor: J.itemEdits(p, null, true).cursor, saved: U.savedMark(p), review: U.reviewMark(p)};
    };
    let at = 0, action;
    try {
      for (; at < steps; at++) {
        action = pick(["edit", "edit", "edit", "edit", "edit", "undo", "undo", "redo", "between", "branch", "late", "outside", "outside", "drag", "drag", ...(rnd(6) ? [] : ["release"])]);
        actions[action](); cursors();
      }
      const k = e.history.length, tip = read(p); if (k) { e.go(-k); e.go(k); same(read(p), tip, "back+fwd"); }
    } catch (err) { err.message = "after action " + at + " (" + action + "): " + err.message; throw err; }
  }
  withVerify("throw", () => {
    try {
      const runs = 240, t = clock(); for (let n = 1; n <= runs; n++) sequence(n * 7919, n % 4 ? 48 : 140, n % 6 ? 2 : 40);
      const every = [...new Set(places(fixture()).map(([path]) => shape(path)))].sort();
      for (const who of ["user", "outside"]) deq(every.filter(x => !seen[who].has(x)), [], who);
      for (const [what, n] of Object.entries(count)) ok(n > runs, what + ": " + json(count));
      console.log("outside changes: " + runs + " sequences, " + Math.round(clock() - t) + " ms");
    } finally { U.reset(); }
  });
}
{ // 8. Phase A regressions: savedPath after derived repour inversion + Undo/Redo, and yieldTo root "" clash.
  U.reset(); const h = [], f = [], p = {id: "p-saved", library: [], documents: [{id: "d1", kind: "pcb", items: [{id: "t1", kind: "track", width: .2}], pcbDrawing: {pours: []}}]};
  const rec = (w, lbl) => { const b = U.mark(p); p.documents[0].items[0].width = w; U.checkpoint(h, f, b, lbl); J.record(p); };
  rec(.3, "Edit 1"); rec(.4, "Edit 2"); const saved = U.savedMark(p); ok(U.jump(h, f, U.mark(p), -1));
  p.documents[0].pcbDrawing.pours = [{id: "pr1", islands: []}]; J.record(p, {doc: p.documents[0], fields: ["pcbDrawing"]});
  ok(U.jump(h, f, U.mark(p), -1) && U.savedChanges(saved) !== null && U.jump(h, f, U.mark(p), 2));
  const atSaved = U.savedChanges(saved); ok(atSaved !== null && atSaved.size === 0); rec(.5, "Edit 3");
  const beforeRoot = h.length; U.reconcile(p, () => { p.name = "Replaced"; p.documents = [{id: "d2", kind: "pcb", items: []}]; }, {history: h, future: f, fields: true, structureChanged: true});
  ok(h.length <= beforeRoot); U.reset();
}
{ // 9. Undeclared nested mutations: Undo/Redo, journal, hash, recordedSides, and serialization parity.
  const p = makeBoard(600), d = B(p), part = d.items.find(i => i.kind === "part"), track = d.items.find(i => i.kind === "track");
  const via = {id: "v-nested", kind: "via", x: 10, y: 20, diameter: .6, drill: .3, net: "N1"};
  part.pinNets = {"1": "N1", "2": "GND"}; part.fields = {mpn: "RC0603", meta: {tags: ["a", "b"], rev: 1}}; d.items.push(via);
  const e = editor(p), states = [json(p)]; J.touch(p); J.sync(p); const seq0 = J.recordedChanges(d, null).seq;
  eq(J.elementText(d, via, d.items.indexOf(via)), json(via), "elementText returns exact JSON for snapshot items");
  const steps = [
    () => { track.points[0][0] += 1.25; }, () => { track.points.push([5, 6]); }, () => { track.points[1].push(0); }, () => { track.points = [[0, 0], [1, 1]]; },
    () => { part.pinNets["1"] = "VCC"; }, () => { delete part.pinNets["2"]; part.pinNets["3"] = "SDA"; },
    () => { const pn = part.pinNets; delete pn["1"]; pn["1"] = "VCC"; }, () => { part.fields.meta.tags[1] = "c"; part.fields.meta.rev = 2; },
    () => { part.fields.extra = [1, undefined, NaN, Infinity, -0, null, false]; }, () => { const net = via.net; delete via.net; via.net = net; },
    () => { via.x = -0; via.weird = NaN; }, () => { via.custom = {toJSON() { return {k: 42}; }}; },
    () => { delete via.custom; via.nullProto = Object.assign(Object.create(null), {a: 1, b: "x"}); },
    () => { d.pcbDrawing.pours[1].count = 99; }, () => { d.pcbDrawing.pours[0] = {...d.pcbDrawing.pours[0], net: "AGND"}; },
    () => { d.items.splice(5, 0, {id: "mid-ins", kind: "via", x: 3, y: 4, net: "N2"}); }, () => { d.items.splice(5, 1); },
    () => { const a = d.items[0], b = d.items[1]; d.items[0] = b; d.items[1] = a; }
  ];
  let maxSerialisedOnMove = 0;
  for (let i = 0; i < steps.length; i++) {
    const beforeSeq = J.recordedChanges(d, null).seq, before = U.mark(p, {current: "b1"});
    steps[i](); U.checkpoint(e.history, e.future, before, "nested-" + i);
    const {calls} = countJsonCalls(() => J.record(p, undefined)); if (i === 0) maxSerialisedOnMove = calls;
    states.push(json(p)); eq(J.hash(), J.hash(true), "step " + i + ": kept hash matches fresh hash");
    const sides = J.recordedSides(d, beforeSeq); ok(sides?.sides, "step " + i + ": recordedSides succeeds");
    for (const s of sides.sides) {
      if (s.was !== undefined) eq(typeof s.was, "string", "step " + i + ": recordedSides.was is a JSON string");
      if (s.now !== undefined) eq(typeof s.now, "string", "step " + i + ": recordedSides.now is a JSON string");
    }
  }
  ok(maxSerialisedOnMove < 20, "undeclared nested track move serialized only " + maxSerialisedOnMove + " values");
  const uSeq = J.recordedChanges(d, null).seq, uBefore = U.mark(p, {current: "b1"});
  via.x = 77; U.checkpoint(e.history, e.future, uBefore, "via-move"); J.record(p, undefined);
  eq(J.onlyRecordedItemUpdates(d, uSeq, (a, b) => a.id === via.id && a.x === 0 && b.x === 77), true);
  states.push(json(p)); roundTrip(e, states, {label: "nested"});
  ok(J.recordedChanges(d, seq0).ids.has(track.id), "recordedChanges covers undeclared nested track edit"); U.reset();
}
{ // 10. #989 regressions: onAuthored splice strings, empty-string hash, undeclared wireStretch, throwing getter, sheetsymbol entries: {}.
  const p = makeBoard(12), d = B(p), e = editor(p), seenSpliceOps = []; J.touch(p); J.sync(p);
  const off = U.onAuthored(recs => {
    for (const r of recs) if (r.t === "s") for (const op of [...r.removed, ...r.inserted]) { eq(typeof op[2], "string"); seenSpliceOps.push(JSON.parse(op[2]).id); }
  });
  try {
    e.edit(() => { d.items.push({id: "sp-via", kind: "via", x: 1, y: 2, net: "N1"}); p.library.push({id: "sp-def", name: "SpliceDef", pins: [{n: 1}]}); }, "add"); J.sync(p);
    e.edit(() => { d.items.pop(); p.library.pop(); }, "remove"); J.sync(p); e.go(-1); e.go(-1); e.go(1); e.go(1);
    ok(seenSpliceOps.includes("sp-via") && seenSpliceOps.includes("sp-def"), "item and library splice ops materialized");
  } finally { off(); U.reset(); }
  const pH = {name: "HashEmpty", library: [], documents: [{id: "b", kind: "pcb", name: "Board", items: [
    {id: "v1", kind: "via", net: "GND", name: "", x: 1, y: 2}, {id: "u1", kind: "part", def: "r", ref: "R1", x: 3, y: 4, pinNets: {"1": "VCC", "2": ""}}]}]};
  const dH = pH.documents[0]; J.record(pH); const h1 = J.hash(true), bh1 = J.boardHash(dH);
  dH.items[0].net = ""; dH.items[0].name = "GND"; J.record(pH, {doc: dH, items: [dH.items[0]]});
  const h2 = J.hash(true), bh2 = J.boardHash(dH); neq(h2, h1); neq(bh2, bh1);
  dH.items[1].pinNets["1"] = ""; dH.items[1].pinNets["2"] = "VCC"; J.record(pH, {doc: dH, items: [dH.items[1]]});
  const h3 = J.hash(true), bh3 = J.boardHash(dH); neq(h3, h2); neq(bh3, bh2); U.reset();
  const stretches = new WeakMap(), restoreWaffle = saveGlobals(["Waffle"]);
  globalThis.Waffle = {...(globalThis.Waffle || {}), wireStretchState: item => stretches.get(item) || null,
    restoreWireStretch: (item, st) => { if (st) stretches.set(item, st); else stretches.delete(item); }};
  try {
    const wire = {id: "w-st", kind: "wire", points: [[0, 0], [10, 0]]}, pW = {name: "WireStretch", library: [], documents: [{id: "s", kind: "schematic", name: "Sheet", items: [wire]}]};
    const eW = editor(pW); stretches.set(wire, {base: [[0, 0], [10, 0]], path: [[0, 0], [5, 5], [10, 0]]}); J.touch(pW); J.sync(pW);
    stretches.delete(wire); J.record(pW, undefined); eW.edit(() => { wire.points[1][0] = 20; }, "move wire"); J.sync(pW); eW.go(-1);
    eq(stretches.get(wire), undefined, "undeclared sync refreshed wireShadow so Undo does not resurrect cleared wireStretch");
  } finally { restoreWaffle(); U.reset(); }
  const sym = {id: "ss1", kind: "sheetsymbol", sheet: "c1", name: "Child", entries: []}, good = {id: "g1", kind: "via", x: 5, y: 6, net: "N1"};
  const bad = {id: "bad1", kind: "via", get boom() { throw Error("getter-boom"); }};
  const pG = {name: "Guard", library: [], documents: [{id: "s", kind: "schematic", name: "Sheet", items: [sym, good]}]};
  J.record(pG); const hv0 = J.hierarchyVersion(pG); sym.entries = {}; J.record(pG, {doc: pG.documents[0], items: [sym]});
  eq(J.hierarchyVersion(pG), hv0, "sheetsymbol entries: {} matches entries: []");
  pG.documents[0].items.push(bad); throws(() => J.record(pG, undefined), /getter-boom/);
  pG.documents[0].items.pop(); good.x = 99; J.record(pG, undefined);
  eq(J.elementText(pG.documents[0], good, 1), json(good), "scratch buffers stayed clean after a throwing getter"); U.reset();
}
{ // 11. seal(..., "synced"), jumpDocuments(), and adoptDocuments().
  const mk = () => ({
    name: "SealAndDocs", library: [],
    documents: [
      {id: "s1", kind: "schematic", name: "Sheet", items: [{id: "w1", kind: "wire", points: [[0, 0], [5, 0]]}]},
      {id: "b1", kind: "pcb", name: "Board", items: [
        {id: "t0", kind: "track", layer: "Top", width: .25, points: [[0, 0], [5, 0]]},
        {id: "v1", kind: "via", x: 5, y: 0, diameter: .6}
      ]}
    ]
  });

  // Non-exact touch() sets uncompared, so seal("synced") runs compareAll to catch any unhinted edit
  // alongside the pending touch, while exact record(p, hint, true) on a clean shadow keeps fullSyncs at 0.
  U.reset();
  const pA = mk(), bA = pA.documents[1], histA = [], futA = [];
  U.mark(pA);
  const fullBeforeA = J.stats().full, scopedBeforeA = J.stats().scoped;
  const v1A = bA.items.find(i => i.id === "v1"), t0A = bA.items.find(i => i.id === "t0");
  v1A.x = 123; t0A.width = .55; // t0A is unhinted alongside the scoped touch on v1A
  J.touch(pA, {doc: bA, items: [v1A]});
  U.seal(histA, futA, "synced");
  eq(J.stats().full, fullBeforeA + 1, "non-exact touch() + seal('synced') runs compareAll so unhinted edits are not missed");
  eq(J.stats().scoped, scopedBeforeA + 1, "touch() + seal('synced') flushes pending scoped touch before sealing");
  const mA = U.mark(pA), t0Before = t0A.width;
  t0A.width = .99; J.record(pA, {doc: bA, items: [t0A]});
  U.checkpoint(histA, futA, mA, "post-seal");
  U.jump(histA, futA, U.mark(pA), -1);
  deq([t0A.width, v1A.x], [t0Before, 123], "post-seal Undo reverts post-seal edit without reverting pre-seal touched or unhinted edits");

  // Exact record(p, hint, true) on a clean shadow + seal("synced") keeps fullSyncs at 0.
  U.reset();
  const pE = mk(), bE = pE.documents[1], histE = [], futE = [];
  U.mark(pE);
  const fullBeforeE = J.stats().full, scopedBeforeE = J.stats().scoped;
  const v1E = bE.items.find(i => i.id === "v1"), t0E = bE.items.find(i => i.id === "t0");
  v1E.x = 144;
  J.record(pE, {doc: bE, items: [v1E]}, true);
  eq(J.uncompared(), false, "exact record() on a clean shadow preserves uncompared === false");
  U.seal(histE, futE, "synced");
  eq(J.stats().full, fullBeforeE, "exact record() + seal('synced') on empty history keeps fullSyncs at 0");
  eq(J.stats().scoped, scopedBeforeE + 1, "exact record() + seal('synced') stays scoped");
  const mE = U.mark(pE), t0EBefore = t0E.width;
  t0E.width = .81; J.record(pE, {doc: bE, items: [t0E]});
  U.checkpoint(histE, futE, mE, "post-exact-seal");
  U.jump(histE, futE, U.mark(pE), -1);
  deq([t0E.width, v1E.x], [t0EBefore, 144], "post-seal Undo preserves exact pre-seal edit");

  // Unhinted touch() (dirty = true) followed by seal("synced") also records before sealing.
  U.reset();
  const pD = mk(), bD = pD.documents[1], histD = [], futD = [];
  U.mark(pD);
  const v1D = bD.items.find(i => i.id === "v1");
  v1D.y = 321; J.touch(pD); U.seal(histD, futD, "synced");
  const mD = U.mark(pD), t0D = bD.items.find(i => i.id === "t0");
  t0D.width = .77; J.record(pD, {doc: bD, items: [t0D]});
  U.checkpoint(histD, futD, mD, "after-dirty-seal");
  U.jump(histD, futD, U.mark(pD), -1);
  eq(v1D.y, 321, "unhinted touch() + seal('synced') is preserved across post-seal Undo");

  // Non-empty local history with a pre-seal uncompared mutation runs compareAll ONCE on seal("synced"),
  // while subsequent exact remote seals on empty history stay O(touched) with fullSyncs === 0,
  // and exact=true never clears a pre-existing uncompared=true.
  U.reset();
  const pB = mk(), bB = pB.documents[1], histB = [], futB = [];
  const v1B = bB.items.find(i => i.id === "v1"), t0B = bB.items.find(i => i.id === "t0");
  const mB1 = U.mark(pB);
  v1B.x = 55; t0B.width = .88; // unhinted pre-seal mutation
  J.record(pB, {doc: bB, items: [v1B]});
  U.checkpoint(histB, futB, mB1, "local edit with missed hint");
  const fullBeforeSeal = J.stats().full;
  U.seal(histB, futB, "synced");
  eq(J.stats().full, fullBeforeSeal + 1, "seal('synced') across non-empty history runs compareAll once");
  eq(J.uncompared(), false, "compareAll clears uncompared");
  const fullAfterFirstSeal = J.stats().full;
  v1B.x = 66; J.record(pB, {doc: bB, items: [v1B]}, true); U.seal(histB, futB, "synced");
  eq(J.stats().full, fullAfterFirstSeal, "subsequent exact seal('synced') on empty history keeps fullSyncs === 0");
  // Non-exact record sets uncompared=true, and a subsequent exact record does NOT clear it.
  v1B.x = 68; J.record(pB, {doc: bB, items: [v1B]});
  v1B.x = 69; J.record(pB, {doc: bB, items: [v1B]}, true);
  eq(J.uncompared(), true, "exact record() does not clear pre-existing uncompared === true");
  U.seal(histB, futB, "synced");
  eq(J.stats().full, fullAfterFirstSeal + 1, "seal('synced') runs compareAll when uncompared remained true");
  const mB2 = U.mark(pB);
  v1B.x = 77; J.record(pB, {doc: bB, items: [v1B]});
  U.checkpoint(histB, futB, mB2, "post-seal edit");
  U.jump(histB, futB, U.mark(pB), -1);
  deq([v1B.x, t0B.width], [69, .88], "post-seal Undo reverts only post-seal edit and keeps pre-seal unhinted edit");

  // jumpDocuments() & adoptDocuments() report exact touched document IDs across undo, redo, multi-doc steps,
  // branch switches, and fail closed (null) on legacy snapshot entries or unknown tips.
  U.reset();
  const pJ = mk(), sJ = pJ.documents[0], bJ = pJ.documents[1], hJ = [], fJ = [];
  const step = (fn, hint, label) => { const m = U.mark(pJ, {current: bJ.id}); fn(); J.record(pJ, hint); U.checkpoint(hJ, fJ, m, label); };
  const sorted = set => set && [...set].sort();
  step(() => { sJ.items[0].points[1][0] = 20; }, {doc: sJ, items: [sJ.items[0]]}, "edit sheet");
  step(() => { bJ.items[1].x = 42; }, {doc: bJ, items: [bJ.items[1]]}, "edit board");
  deq(sorted(U.jumpDocuments(hJ, fJ, 0)), []);
  deq(sorted(U.jumpDocuments(hJ, fJ, -1)), ["b1"], "single-step undo touches only board");
  deq(sorted(U.jumpDocuments(hJ, fJ, -2)), ["b1", "s1"], "two-step undo touches both board and sheet");
  U.jump(hJ, fJ, U.mark(pJ, {current: bJ.id}), -2);
  deq(sorted(U.jumpDocuments(hJ, fJ, 1)), ["s1"], "single-step redo touches only sheet");
  deq(sorted(U.jumpDocuments(hJ, fJ, 2)), ["b1", "s1"], "two-step redo touches both sheet and board");
  // Fork a branch on sheet, then inspect adoptDocuments() to the abandoned branch tip (which edited sheet + board).
  step(() => { sJ.name = "Branched Sheet"; }, {doc: sJ, fields: ["name"]}, "fork sheet");
  const branchTip = U.branches().at(-1)?.trees?.at(-1);
  ok(branchTip, "branch tip created on fork");
  deq(sorted(U.adoptDocuments(branchTip)), ["b1", "s1"], "adoptDocuments() reports all docs changed along branch switch");
  eq(U.adoptDocuments({id: 99999}), null, "adoptDocuments() returns null for unknown tip");
  // Legacy snapshot entry fails closed (returns null).
  hJ.push({project: json(pJ), current: bJ.id});
  eq(U.jumpDocuments(hJ, fJ, -1), null, "jumpDocuments() fails closed on legacy snapshot entry");
  U.reset();
}
console.log("PASS undo store");
