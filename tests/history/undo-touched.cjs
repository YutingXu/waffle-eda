"use strict";
// Undo store declared edits and content hashes (app/kernel/transactions/undo-store.js).
const fs = require("node:fs"), H = require("../support/history-test.cjs");
const {ok, eq, neq, deq, throws, clone, json, clock, med, load, shuffleList, withVerify, countJsonCalls, roundTrip, pcbOf} = H;
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
load("model", "parts", "spatial", "connectivity", "sch-objects", "hierarchy", "multichannel", "undo-store");
require("../schematic/sch-bench-project.js"); require("../pcb/dense-board.js");
const U = WaffleUndoStore, J = WaffleJournal; globalThis.ATRIUM_UNDO_VERIFY = "throw";
let passed = 0, seed = 1;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
const editor = p => H.makeEditor(p, {meta: {current: "x"}, prime: true, hinted: true}), via = (id, x, y, ex) => ({id, kind: "via", x, y, ...ex});
function libraryEdit(E, d, it) {
  const L = E.project.library, j = rnd(L.length), def = L[j], c = rnd(7), made = () => ({...L[rnd(L.length)], id: "def" + seed + "." + rnd(1e6)});
  if (c === 0) return E.edit(() => { def.note = "lib" + rnd(99); }, {library: [def]});
  if (c === 1 || c === 4) { const n = made(); return E.edit(() => { if (c === 1) L.push(n); else L.splice(j, 0, n); }, {library: [n]}); }
  if (c === 2 && L.length > 3) return E.edit(() => { L.splice(j, 1); }, {library: [def]});
  if (c === 3) { const n = {...def, note: "replaced" + rnd(9)}; return E.edit(() => { L[j] = n; }, {library: [def, n]}); }
  if (c === 5 && L.length > 6) {
    const a = L[rnd(L.length)], b = L[rnd(L.length)], n = made();
    return E.edit(() => { L.splice(L.indexOf(a), 1); if (L.includes(b)) L.splice(L.indexOf(b), 1); L.push(n); }, {library: [a, b, n]});
  }
  const o = L[rnd(L.length)];
  return E.edit(() => { def.note = "a" + rnd(9); o.value = "v" + rnd(9); if (it) it.x = (it.x || 0) + 1; }, [{library: [def.id, o]}, ...(it ? [{doc: d, items: [it]}] : [])]);
}
function randomEdit(E, docs) {
  const p = E.project, d = docs()[rnd(docs().length)], items = d.items, it = items[rnd(items.length)], k = rnd(21);
  const fresh = () => via("n" + seed + "." + rnd(1e6), rnd(100), rnd(100), {net: "N" + rnd(9)});
  if (!it || k === 0) return E.edit(() => items.push(via("n" + seed, rnd(100), rnd(100), {net: "N" + rnd(9)})), {doc: d, items: []});
  const ops = [
    () => E.edit(() => { d.items = items.filter(i => i !== it); }, {doc: d, items: []}), () => E.edit(() => items.splice(rnd(items.length), 1), {doc: d, items: []}),
    () => { const o = [0, 1, 2].map(() => items[rnd(items.length)]); E.edit(() => { for (const x of o) x.x = (x.x || 0) + 1; it.flag = !it.flag; }, {doc: d, items: [it, ...o]}); },
    () => E.edit(() => { if (it.points) it.points[0][0] += .5; else it.y = (it.y || 0) - .25; }, {doc: d, items: [it]}),
    () => E.edit(() => { delete it.net; it.note = "n" + rnd(5); }, {doc: d, items: [it]}),
    () => {
      const d2 = docs()[rnd(docs().length)], o = d2.items[rnd(d2.items.length)];
      E.edit(() => { it.x = (it.x || 0) + 2; if (o) o.x = (o.x || 0) - 2; }, [{doc: d, items: [it]}, {doc: d2, items: o ? [o] : []}]);
    },
    () => E.edit(() => { p.library[rnd(p.library.length)].note = "lib" + rnd(9); }, {library: true, doc: d, items: []}),
    () => E.edit(() => { d.grid = [.25, .5, 1.27][rnd(3)]; }, {doc: d, items: []}),
    () => E.edit(() => { it.x = (it.x || 0) + 3; d.items = [...d.items.slice(1), d.items[0]]; }, {doc: d, items: [it]}),
    () => E.edit(() => { p.parameters = {...(p.parameters || {}), Rev: "r" + rnd(9)}; }), () => E.derive(() => { it.derived = rnd(9); }),
    () => { const j = rnd(items.length), old = items[j]; E.edit(() => { items[j] = {...old, id: "r" + seed}; }, {doc: d, items: [old]}); },
    () => libraryEdit(E, d, it), () => { const j = rnd(items.length), x = items[j]; E.edit(() => { items.splice(j, 1); }, {doc: d, items: [x]}); },
    () => { const j = rnd(items.length), x = items[j], a = fresh(), b = fresh(); E.edit(() => { items.splice(j, 1); items.push(a, b); it.x = (it.x || 0) + 1; }, {doc: d, items: [x, a, b, it]}); },
    () => { const a = fresh(); E.edit(() => { items.splice(rnd(items.length), 0, a); }, {doc: d, items: [a]}); },
    () => { const xs = [...new Set([0, 1, 2].map(() => items[rnd(items.length)]).filter(Boolean))]; E.edit(() => { d.items = d.items.filter(i => !xs.includes(i)); }, {doc: d, items: xs}); },
    () => E.edit(() => { d.meta ||= {a: 0, list: [{v: 1}]}; d.meta.list[0].v = rnd(99); }, {doc: d, fields: ["meta"]}),
    () => E.edit(() => {
      const pr = d.pcbDrawing?.pours; if (pr) pr[0].count = rnd(99); else { d.meta ||= {a: 0, list: [{v: 1}]}; d.meta.a = rnd(99); }
    }, {doc: d, fields: [d.pcbDrawing?.pours ? "pcbDrawing.pours" : "meta.a"]}),
    () => E.edit(() => { p.tags ||= {list: [{t: 0}]}; p.tags.list[0].t = rnd(99); it.x = (it.x || 0) + 1; }, [{fields: ["tags"]}, {doc: d, items: [it]}])
  ];
  return (ops[k - 1] || (() => E.edit(() => { it.x = (it.x || 0) + 1; it.extra = {deep: [rnd(5), {k: rnd(3)}]}; }, {doc: d, items: [it]})))();
}
function exact(name, project, docs, steps) {
  const E = editor(project), states = [json(project)];
  for (let s = 0; s < steps; s++) {
    randomEdit(E, docs); states.length = E.history.length + 1; states[E.history.length] = json(E.project);
    if (s % 7 === 0) eq(J.hash(), J.hash(true), name + " step " + s); if (s % 17 === 16) { E.go(-1); eq(json(E.project), states[E.history.length]); }
  }
  const n = E.history.length; roundTrip(E, states, {jumps: 30, rnd, label: name});
  const st = {...J.stats(), ...U.stats()}; deq([st.missed, st.mismatch], [0, 0]);
  ok(st.scoped > steps / 2 && st.verified > n && st.told > steps / 20 && st.structure > st.told); return st;
}
test("board & multi-sheet: random hinted edits", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), old = pcbOf(p), {d} = makeWaffleBenchmarkBoard(40); p.documents = p.documents.map(x => x === old ? d : x);
  d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(9000)}]};
  seed = 11; exact("board", p, () => p.documents.filter(x => x.kind === "pcb"), 400);
  const {project} = makeAtriumSchBenchProject({sheets: 6, cells: 4, channels: 2});
  seed = 23; ok(exact("sheets", project, () => project.documents.filter(x => x.kind === "schematic"), 400).records > 0);
});
test("incomplete hint caught and still recorded", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), d = pcbOf(p); d.items.push(via("a", 1, 1), via("b", 2, 2));
  const E = editor(p), before = json(p); throws(() => E.edit(() => { d.items[0].x = 5; d.items[1].x = 6; }, {doc: d, items: [d.items[0]]}), /did not report/);
  eq(J.stats().missed, 1); E.go(-1); eq(json(E.project), before);
  withVerify(false, () => { E.edit(() => { d.items[1].y = 9; }, {doc: d, items: []}); eq(J.stats().missed, 1); J.touch(p); J.sync(); deq([J.stats().missed, d.items[1].y], [1, 9]); });
});
test("Undo/Redo lose nothing whatever an edit declares", () => {
  const pick = l => l[rnd(l.length)], cnt = {undo: 0, redo: 0, branch: 0, outside: 0, release: 0, followed: 0, said: 0, missed: 0};
  const write = p => {
    const d = pick(p.documents), it = pick(d.items), def = pick(p.library), k = rnd(9);
    if (k < 2) { if (k) it.deep = {a: [rnd(99)]}; else it.x = (it.x || 0) + 1; return {doc: d, items: [it]}; }
    if (k === 2) { const n = via("n" + seed, rnd(9), 1); d.items.splice(rnd(d.items.length), 0, n); return {doc: d, items: [n]}; }
    if (k === 3 && d.items.length > 5) { d.items.splice(d.items.indexOf(it), 1); return {doc: d, items: [it]}; }
    if (k === 4 || k === 7 && d.drcWaivers?.length) {
      if (k === 4) (d.drcWaivers ??= []).push({id: "w" + seed, ruleId: "r"}); else d.drcWaivers[0].ruleId = "r" + seed;
      return {doc: d, fields: ["drcWaivers"]};
    }
    if (k === 5) { p.rules.list[0].gap++; return {fields: ["rules"]}; } if (k === 6) { def.note = "n" + seed; return {library: [def]}; }
    d.grid = 1 + rnd(9); d.meta = {list: [rnd(99)]}; return {doc: d, fields: ["grid", "meta"]};
  };
  const sequence = careful => {
    U.reset(); const p = Waffle.project("Any", WaffleParts.catalogue), {d} = makeWaffleBenchmarkBoard(20), h = [], f = [], bytes = new Map(), known = new Set();
    p.documents = [p.documents[0], d]; p.documents[0].items.push({id: "a", kind: "junction", x: 1, y: 1}, {id: "b", kind: "wire", points: [[0, 0], [9, 0]]});
    p.rules = {list: [{id: "r", gap: 1}]}; d.outside = 1;
    const now = () => json(p).replace(/"outside":\d+/, ""), mark = () => { const m = U.mark(p, {}); bytes.set(m, now()); return m; };
    const arrive = (kind, tip, go) => {
      const here = mark(), got = (go(here), now());
      if (careful || known.has(tip) || tip === first) { ok(got === bytes.get(tip), kind); cnt[kind]++; } bytes.set(tip, got); known.add(tip).add(here);
    };
    const say = hint => { J.wrote(hint, p); cnt.said++; }, follow = () => { say(write(p)); cnt.followed++; };
    const undo = () => arrive("undo", h.at(-1), here => U.jump(h, f, here, -1));
    const redo = () => { const reached = now(); if (rnd(2)) follow(); arrive("redo", f.at(-1), here => { bytes.set(here, reached); U.jump(h, f, here, 1); }); };
    U.mark(p, {}); U.prime(); let first;
    for (let k = 0; k < 30; k++) {
      const before = mark(), hints = Array.from({length: 1 + rnd(3)}, () => write(p)), last = hints.at(-1);
      const how = pick(careful ? ["right", "said"] : ["right", "short", "wrong", "empty", "absent", "said"]); first ??= before; if (how === "said") say(last);
      const hint = {right: hints, said: hints.slice(0, -1), short: hints.slice(0, -1), wrong: [{fields: ["title"]}], empty: []}[how];
      U.checkpoint(h, f, before, "e"); (rnd(2) ? J.record : J.recordLater)(p, hint);
      if (!rnd(3)) { const late = write(p); if (careful) say(late); }
      if (!rnd(16)) { U.seal(h, f, rnd(2) ? (d.outside++, {doc: d, fields: ["outside"]}) : undefined); first = undefined; cnt.release++; continue; }
      if (!rnd(3)) { undo(); if (h.length && rnd(2)) undo(); while (f.length && rnd(2)) redo(); if (k < 29 && !rnd(3)) follow(); }
      if (!rnd(8)) { U.reconcile(p, () => { d.outside++; }, {doc: d}); cnt.outside++; }
      const br = !rnd(8) && pick(U.branches().length ? U.branches() : [null]);
      if (br) { const tip = pick(br.trees); arrive("branch", tip, here => U.adopt(h, f, here, tip)); }
    }
    const outside = d.outside; while (h.length) undo(); while (f.length) redo(); deq([d.outside, U.stats().mismatch], [outside, 0]); return J.stats().missed;
  };
  withVerify(false, () => { for (let s = 1; s <= 90; s++) { seed = s * 7919; cnt.missed += sequence(false) > 0; } });
  ok(cnt.missed > 80 && cnt.undo > 400 && cnt.redo > 1500 && cnt.branch > 100 && cnt.outside > 100 && cnt.release > 80 && cnt.followed > 500, json(cnt));
  const said = cnt.said; for (let s = 1; s <= 30; s++) { seed = s * 104729; eq(sequence(true), 0); } ok(cnt.said - said > 300);
});
test("shared writers declare what they change", () => {
  const paths = require("../support/app-source-paths.cjs"), declared = new Map();
  for (const [name, p] of paths.inventoryFrom()) {
    if (!name.endsWith(".js") || name.endsWith("worker-source.js")) continue;
    const n = fs.readFileSync(paths.appFile(p), "utf8").match(/\.wrote(\?\.)?\(/g)?.length; if (n) declared.set(name, n);
  }
  load("placement", "signals", "component-classes", "rules", "more-rules", "project-rules", "pcb-pours", "polygon-pour", "pcb-draw",
    "teardrops", "pcb-edit", "wire-edit", "edit-selection", "rooms", "component-match", "channels", "library-panel", "footprint-wizard", "dynamic-symbol");
  const E = WaffleBoardEdit, D = WafflePCBDraw, R = WaffleProjectRules, S = WaffleSchObjects, C = WaffleSchChannels, P = WafflePolygonPour, T = WaffleTeardrops;
  const calls = new Map(); let running = null, silenced = null;
  const listening = Object.create(J, {wrote: {value(hint, project) {
    const at = Error().stack.match(/[\w-]+\.js:\d+|^(?!value)\w+@/m)[0];
    if (running) calls.set(at, (calls.get(at) || new Set()).add(running)); if (at !== silenced) J.wrote(hint, project);
  }}});
  const start = () => {
    U.reset();
    const p = WaffleParts.example(), [s, b] = ["schematic", "pcb"].map(k => p.documents.find(d => d.kind === k)), parts = b.items.filter(i => i.kind === "part");
    const defs = () => new Map(p.library.map(d => [d.id, d])), rule = R.book(p).list.find(r => r.type === "clearance");
    parts.forEach((pt, k) => b.items.push({...D.dimensionItem("linear", [[pt.x + 1, pt.y], [0, 0]],
      {dir: "h", offset: 5, refs: [{id: pt.id, local: Waffle.rotate([1, 0], -(pt.angle || 0))}, null]}), id: "dim" + k}));
    const cut = {id: "cut", kind: "track", net: "CUT", layer: "Bottom", width: .3, points: [[4, 4], [10, 4]]};
    b.items.push(cut, {...P.make([[1, 1], [20, 1], [20, 20], [1, 20]], {net: "GND", layer: "Bottom", name: "P1"}), id: "pour"});
    const other = Waffle.clone(b); other.id = "other"; p.documents.push(other);
    other.drcWaivers = [{id: "w1", key: "k", check: "layout.clearance", holds: "until-changed", objects: [], geometry: {}, note: "",
      created: "2026-01-01", title: "", ruleId: rule.id, rule: rule.name}];
    C.applyPlan(p, s, C.buildPlan(p, s, defs(), s.items.map(i => i.id), {count: 3}));
    const child = Waffle.sheet("schematic", "Child"); p.documents.push(child);
    const symbol = {...S.make("sheetsymbol", [508, 508], {name: "U_Child", sheet: child.id}), id: "symbol",
      entries: [{id: "e", name: "IN", side: "right", offset: 5.08, io: "input"}]};
    const at = [symbol.x + symbol.w, symbol.y + 5.08]; s.items.push(symbol, {id: "wire", kind: "wire", points: [at, [at[0] + 25.4, at[1]]]});
    const land = {id: "land", name: "Land", footprint: {name: "Land", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, shape: "round"}], shapes: []}};
    const tail = {id: "tail", kind: "track", points: [[205, 205], [215, 205]], width: .2, layer: "Top", net: "TD"};
    p.library.push(land); b.items.push(...[205, 235].map(x => ({id: "land" + x, kind: "part", def: "land", ref: "L" + x, value: "", x, y: 205, angle: 0, pinNets: {1: "TD"}})), tail);
    E.transform(b, p, ["land235"], {mirror: true}); T.apply(b, T.plan(b, defs(), {style: "straight", length: 120, width: 80, clearance: false, scope: "selection", selection: ["tail"]}));
    const tuned = Array.from({length: 30}, (_, k) => ({id: "tuned" + k, kind: "track", points: [[200, 220 + k], [210, 220 + k]], width: .2, layer: "Top", net: "TUNE" + k}));
    b.items.push(...tuned); b.lengthTuning = {meanders: tuned.map(t => ({id: "m" + t.id, source: {trackId: t.id}}))};
    const plug = WaffleDynamicSymbol.place(p, child, [50.8, 50.8]), pick = l => l[rnd(l.length)];
    const master = s.items.find(i => i.kind === "part" && Object.values(s.channelGroups[0].channels[0].members || {}).includes(i.id));
    const writers = {
      transform() { const pt = pick(parts); E.place(b, p, [{id: pt.id, to: pick([{side: pt.layer === "Bottom" ? "Top" : "Bottom"}, {angle: (pt.angle || 0) + 90}])}]); return [pt]; },
      dimensions() { const pt = pick(parts); pt.x += 1 + rnd(3); E.settle(b, p, defs(), {touched: [pt]}); return [pt]; },
      rules() { R.edit(p, bk => { const set = Waffle.clone(R.forBoard(p, b, bk)); set.list.find(r => r.type === "clearance").gap += .01; R.setBoard(bk, p, b, set); }); return {fields: ["rules"]}; },
      pour() { cut.points[1][1] += .5; P.apply(b, defs(), {project: p}); return {doc: b, items: [cut], fields: ["pcbDrawing"]}; },
      shelve() { const pr = b.items.find(i => i.id === "pour"); pr.shelved = !pr.shelved; if (!pr.shelved) P.apply(b, defs(), {project: p}); E.settle(b, p, defs(), {touched: [pr]}); return [pr]; },
      symbol() { S.resizeBox(s, defs(), symbol, "w", symbol.w + 2.54 * (1 + rnd(3))); return {doc: s, items: [symbol]}; },
      channels() { C.prepareSettle(s); master.value = "v" + rnd(1e6); C.settle(p, s, defs()); return {doc: s, items: [master]}; },
      settle() {
        const pad = land.footprint.pads[0]; pad.x = pad.x < 0 ? .5 : -.5;
        const {teardrops, mirrors} = E.settle(b, p); deq([teardrops.length, mirrors.length], [1, 1]); return {library: [land]};
      },
      tuning() { const tr = tuned.pop(); Waffle.takeItems(b, new Set([tr.id])); Waffle.pruneOrphanMeanders(b, [tr.id]); return [tr]; },
      dynamic() {
        const dyn = plug.def.dynamic, y = plug.part.y + dyn.body[1] + 2.54 * (1 + dyn.pins.length), x = plug.part.x + dyn.body[2];
        const w = {id: "w" + dyn.pins.length, kind: "wire", points: [[x, y], [x + 25.4, y]]}; child.items.push(w); WaffleDynamicSymbol.settle(p, child); return {doc: child, items: [w]};
      }
    };
    const history = [], future = []; U.mark(p, {}); U.prime();
    return {p, history, future, writers, run(name) {
      const before = U.mark(p, {}); running = name; let hint = writers[name](); running = null;
      if (Array.isArray(hint)) hint = {doc: b, items: hint}; U.checkpoint(history, future, before, name); J.record(p, hint);
    }};
  };
  globalThis.WaffleJournal = listening;
  try {
    const kinds = Object.keys(start().writers);
    for (let round = 1; round <= 6; round++) {
      seed = round * 7919; const t = start(), st = [json(t.p)];
      for (let k = 0; k < 32; k++) { t.run(k < kinds.length ? kinds[k] : kinds[rnd(kinds.length)]); st.push(json(t.p)); } eq(J.stats().missed, 0);
      while (t.history.length) { U.jump(t.history, t.future, U.mark(t.p, {}), -1); eq(json(t.p), st[t.history.length]); }
      while (t.future.length) { U.jump(t.history, t.future, U.mark(t.p, {}), 1); eq(json(t.p), st[t.history.length]); }
    }
    if (process.versions?.v8) for (const [name, n] of declared) ok([...calls.keys()].filter(at => at.startsWith(name + ":")).length >= n, name);
    for (const [at, runs] of [...calls]) {
      silenced = at;
      // The meanders are put in place of the old ones whole, so the record finds them without a word. The word is for
      // who asks before the record: without it the board seems the same until then.
      if (/^(model\.js:|setMeanders@)/.test(at) && runs.has("tuning")) {
        const late = () => withVerify(false, () => {
          seed = 5; const t = start(), hint = {doc: pcbOf(t.p), items: t.writers.tuning()};
          J.recordLater(t.p, hint); const before = J.outer(); J.record(t.p, hint); return J.outer() !== before;
        });
        ok(late(), at + ": the board seems the same before the record"); silenced = null; ok(!late(), at + ": its word is heard before the record");
        continue;
      }
      throws(() => { for (const name of runs) { seed = 5; const t = start(); for (let k = 0; k < 6; k++) t.run(name); } }, /did not report/, at + ": goes beyond its caller");
    }
  } finally { globalThis.WaffleJournal = J; }
});
test("replaced items, mutated-then-removed containers, and outside-item fields", () => {
  const mk = () => {
    const p = Waffle.project("Board", WaffleParts.catalogue), d = pcbOf(p);
    p.ruleSets = {sets: [{name: "a"}, {name: "b"}], active: "a"}; d.layerSets = {saved: [{name: "x", layers: ["Top"]}]};
    for (let i = 0; i < 6; i++) d.items.push(via("v" + i, i, 0)); return [p, d];
  };
  const all = (_p, d) => ({doc: d, items: d.items, fields: true}), rs = () => [{fields: ["ruleSets"]}];
  const cases = [
    [(_p, d) => { d.items[2] = via("n2", 99, 0); }, all], [(_p, d) => { d.items[2] = {...d.items[2], x: 99}; }, all],
    [(_p, d) => { d.items.splice(1, 1); d.items.push(via("n", 7, 7)); }, all], [(_p, d) => { d.items.splice(1, 1, via("m", 5, 5)); }, (_p, d) => ({doc: d, items: [d.items[1]]})],
    [(_p, d) => { d.items = d.items.map(i => ({...i, x: i.x + 1})); }, all], [(_p, d) => { d.items.splice(1, 2); d.items.push(via("n", 7, 7)); }, (_p, d) => ({doc: d, items: [d.items.at(-1)]})],
    [(_p, d) => { d.items.splice(4, 1); d.items.push(via("n", 7, 7), via("o", 8, 8)); }, (_p, d) => ({doc: d, items: d.items.slice(-2)})],
    [(_p, d) => { d.items.pop(); d.items[0].x = 40; d.items.push(via("n", 7, 7)); }, (_p, d) => ({doc: d, items: [d.items[0], d.items.at(-1)]})],
    [p => { p.ruleSets.sets.length = 0; p.ruleSets.active = null; delete p.ruleSets; }, rs], [p => { p.ruleSets.sets.pop(); p.ruleSets = {sets: []}; }, rs],
    [p => { p.ruleSets.sets[0].name = "z"; delete p.ruleSets; }, rs],
    [(_p, d) => { d.layerSets.saved[0].layers.push("Bottom"); delete d.layerSets; }, (_p, d) => [{doc: d, items: [], fields: ["layerSets"]}]],
    [(p, d) => { d.name = "Renamed"; d.items[0].x = 5; p.documents.splice(p.documents.indexOf(d), 1); }, () => undefined],
    [(p, d) => { d.name = "Renamed"; d.items.at(-1).x = 5; p.documents.splice(p.documents.indexOf(d), 1); },
      (_p, d) => [{doc: d, items: [d.items.at(-1)], fields: ["name"]}, {fields: ["documents"]}]]];
  for (const [ch, hint] of cases) for (const verify of [false, "throw"]) withVerify(verify, () => {
    const [p, d] = mk(), E = editor(p), b = json(p); E.edit(() => ch(p, d), hint(p, d)); const a = json(p);
    E.go(-1); eq(json(E.project), b); E.go(1); eq(json(E.project), a); E.go(-1); eq(json(E.project), b);
  });
  const p = Waffle.project("Board", WaffleParts.catalogue), d = pcbOf(p); d.items.push(via("a", 1, 1)); d.notes = [{text: "one"}]; p.tags = {list: [{t: 0}]};
  d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(200)}]};
  const E = editor(p), v0 = d.items.at(-1), undone = fn => { const b = json(p); fn(); E.go(-1); eq(json(E.project), b); };
  for (const [fn, h] of [
    [() => { d.notes[0].text = "two"; }, {doc: d, fields: ["notes"]}],
    [() => { d.pcbDrawing.pours[0].count = 7; v0.x = 2; }, {doc: d, items: [v0], fields: ["pcbDrawing.pours"]}],
    [() => { p.tags.list[0].t = 5; }, {fields: ["tags"]}]]) undone(() => E.edit(fn, h));
  eq(J.stats().missed, 0);
  for (const [fn, h] of [[() => { d.notes[0].text = "three"; v0.x = 3; }, {doc: d, items: [v0]}],
    [() => { d.pcbDrawing.pours[0].count = 8; v0.x = 4; }, {doc: d, items: [v0]}], [() => { p.tags.list[0].t = 6; }, {doc: d, fields: ["notes"]}]]) throws(() => E.edit(fn, h), /did not report/);
  const oth = pcbOf(Waffle.project("Other", WaffleParts.catalogue)); oth.id = "other-board"; oth.items.push(via("z", 0, 0));
  p.documents.push(oth); E.edit(() => {}, undefined); throws(() => E.edit(() => { oth.items[0].x = 4; v0.x = 9; }, {doc: d, items: [v0]}), /did not report/);
  const seen = J.stats().missed;
  for (const fn of [() => { d.notes = [{text: "new"}]; }, () => { d.notes.push({text: "m"}); },
    () => { d.title = "T"; d.grid = .5; }, () => { d.pcbDrawing = {pours: []}; }, () => { p.name = "R"; }]) undone(() => E.edit(() => { fn(); v0.x += 1; }, {doc: d, items: [v0]}));
  eq(J.stats().missed, seen); undone(() => E.edit(() => { d.notes[0].text = "four"; d.pcbDrawing.pours[0].count = 9; p.tags.list[0].t = 7; }, {doc: d, items: []}));
  undone(() => E.edit(() => { d.notes[0].text = "five"; oth.notes = [{text: "else"}]; d.items[0] = {...d.items[0], id: "swapped"}; }, []));
  eq(J.stats().missed, seen); throws(() => E.edit(() => { v0.x += 1; }, {doc: d, items: []}), /did not report/);
  withVerify(false, () => {
    d.items.push(via("last", 7, 7)); E.edit(() => {}, undefined);
    const fresh = via("fresh", 8, 8); undone(() => E.edit(() => { d.items.pop(); d.items.push(fresh); }, {doc: d, items: [fresh]}));
  });
});
test("library cost, random named library edits, and reconcile", () => {
  const mkLib = (n, pfx) => {
    const p = Waffle.project("Board", WaffleParts.catalogue), base = p.library[0];
    for (let i = 0; i < n; i++) p.library.push({...clone(base), id: pfx + i, note: pfx === "big" ? "x".repeat(400) : "n" + i}); return p;
  };
  withVerify(false, () => {
    const p = mkLib(3000, "big"), E = editor(p), L = p.library, one = [], all = [], time = (fn, h) => { const t = clock(); E.edit(fn, h); return clock() - t; };
    for (let r = 0; r < 9; r++) { const def = L[1 + r * 300]; one.push(time(() => { def.note = "o" + r; }, {library: [def]})); all.push(time(() => { def.note = "a" + r; }, {library: true})); }
    ok(med(one) * 20 < med(all)); const was = J.stats(); E.edit(() => { L[7].note = "c"; }, {library: [L[7]]});
    const now = J.stats(); deq([now.library - was.library, now.defs - was.defs], [0, 1]); E.edit(() => { L[8].note = "c"; }, {library: true});
    const whole = J.stats(); deq([whole.library - now.library, whole.defs - now.defs], [1, L.length]);
    E.edit(() => { L[9].note = "c"; }, {library: [L[9].id]}); eq(J.stats().library - whole.library, 0);
  });
  for (const size of [0, 2400]) {
    const p = mkLib(size, "many"); seed = 31 + size; const E = editor(p), d = pcbOf(p), st = [json(p)], was = J.stats();
    for (let s = 0; s < 160; s++) { libraryEdit(E, d, null); st.length = E.history.length + 1; st[E.history.length] = json(E.project); }
    const now = J.stats(); deq([now.missed - was.missed, now.library - was.library], [0, 0]); ok(now.defs - was.defs < 640);
    roundTrip(E, st, {jumps: 20, rnd, label: "lib-" + size}); eq(U.stats().mismatch, 0);
  }
  for (const size of [0, 1500]) {
    seed = 77 + size; const plan = Array.from({length: 24}, () => [rnd(4), rnd(1e6), rnd(1e6)]);
    const run = named => {
      const p = mkLib(size, "disk"), L = p.library, E = editor(p), out = []; E.edit(() => { L[0].note = "first"; }, {library: [L[0]]});
      for (const [c, a, b] of plan) {
        const j = a % L.length, id = "load" + b, def = {...L[b % L.length], id}, ids = [c === 1 || c === 2 ? id : L[j].id];
        const fn = [() => { L[j] = {...L[j], full: true}; }, () => { L.splice(j, 0, def); }, () => { L.push(def); }, () => { L[j].loaded = b; }][c];
        const before = U.stats().records; U.reconcile(p, fn, {library: named ? ids : true}); out.push(U.stats().records - before);
        J.touch(p); const chk = U.stats().records; J.sync(p); eq(U.stats().records, chk);
      } return {json: json(p.library), out};
    }; deq(run(true), run(false));
  }
});
test("partsOf projections, declared reorders, hashes, and 25.6k board cost", () => {
  for (const size of [12, 3000]) {
    seed = 77 + size; const defs = Array.from({length: 9}, (_, i) => "def" + i);
    const make = (k, d) => k % 3 ? {id: d + "-" + k, kind: "part", def: defs[k % defs.length], ref: "R" + k, x: k, y: 0} : via(d + "-" + k, k, 1);
    const p = {name: "Parts", library: defs.map(id => ({id, name: id})), documents: [
      {id: "s", kind: "schematic", name: "Sheet", items: Array.from({length: size}, (_, k) => make(k, "s"))},
      {id: "b", kind: "pcb", name: "Board", items: Array.from({length: size}, (_, k) => make(k, "b"))}]};
    const E = editor(p), scan = ids => { const w = new Set(ids); return p.documents.flatMap(d => d.items.filter(i => i.kind === "part" && w.has(i.def)).map(i => d.id + ":" + i.id)); };
    const read = (ids, left) => {
      const r = J.partsOf(p, ids, left), one = J.partsOf(p, ids, left, true); ok(r && one);
      const all = r.map(([d, i]) => d.id + ":" + i.id), some = one.map(([d, i]) => d.id + ":" + i.id);
      ok(some.length === Math.min(1, all.length) && (!all.length || all.includes(some[0]))); return all;
    };
    let nid = 0;
    for (let s = 0; s < 220; s++) {
      const d = p.documents[rnd(2)], items = d.items, it = items[rnd(items.length)], c = rnd(9);
      if (c < 3 && it?.kind === "part") E.edit(() => { it.def = defs[rnd(defs.length)]; }, {doc: d, items: [it]});
      else if (c === 3) { const n = make(1 + 3 * rnd(100), d.id + "n" + (++nid)); E.edit(() => { items.splice(rnd(items.length + 1), 0, n); }, {doc: d, items: [n]}); }
      else if (c === 4 && it && items.length > 4) E.edit(() => { items.splice(items.indexOf(it), 1); }, {doc: d, items: [it]});
      else if (c === 5 && it) { const n = {...it, def: defs[rnd(defs.length)], kind: rnd(2) ? "part" : "via"}; E.edit(() => { items[items.indexOf(it)] = n; }, {doc: d, items: [it, n]}); }
      else if (c === 6 && it?.kind === "via") E.edit(() => { it.kind = "part"; it.def = defs[rnd(defs.length)]; }, {doc: d, items: [it]});
      else if (c === 7 && E.history.length) E.go(-1 - rnd(Math.min(3, E.history.length))); else if (c === 8 && E.future.length) E.go(1 + rnd(Math.min(2, E.future.length)));
      const out = new Set(); while (out.size < 1 + rnd(3)) out.add(defs[rnd(defs.length)]); const ids = [...out]; deq(read(ids), scan(ids));
      if (s % 11 === 0) {
        const from = defs[rnd(defs.length)], to = defs[rnd(defs.length)], hint = [];
        E.edit(() => {
          for (const doc of p.documents) {
            const mv = []; for (const i of doc.items) if (i.kind === "part" && i.def === from && rnd(2)) { i.def = to; mv.push(i); }
            for (const def of [from, to]) { const k = doc.items.findIndex(i => i.kind === "part" && i.def === def); if (k >= 0) mv.push(...doc.items.splice(k, 1)); }
            hint.push({doc, items: mv});
          } deq([read([to], [from]), read([from], [from])], [scan([to]), scan([from])]);
        }, hint);
      }
    }
    p.documents[0].items[0].def = "def1"; J.touch(p); eq(J.partsOf(p, ["def1"]), null); J.sync(); deq([read(["def1"]), J.stats().missed], [scan(["def1"]), 0]); seed = 501 + size;
    const po = {name: "Order", library: Array.from({length: size}, (_, k) => ({id: "d" + k, name: "D" + k})),
      documents: [{id: "b", kind: "pcb", name: "Board", items: Array.from({length: size}, (_, k) => via("i" + k, k, 0))}]};
    const Eo = editor(po), d = po.documents[0], st = [json(po)];
    for (let s = 0; s < 60; s++) {
      const b = J.stats(), c = rnd(4), mv = [];
      if (c === 0) Eo.edit(() => mv.push(...shuffleList(d.items, 2 + rnd(6), rnd)), [{doc: d, items: mv, order: true}]);
      else if (c === 1) Eo.edit(() => mv.push(...shuffleList(po.library, 2 + rnd(6), rnd)), [{library: mv, order: true}]);
      else if (c === 2) { const it = d.items[rnd(d.items.length)]; mv.push(it); Eo.edit(() => { mv.push(...shuffleList(d.items, 3, rnd)); it.x += 1; }, [{doc: d, items: mv, order: true}]); }
      else { const n = via("n" + s, -s, 1); mv.push(n); Eo.edit(() => { mv.push(...shuffleList(d.items, 3, rnd)); d.items.splice(rnd(d.items.length), 0, n); }, [{doc: d, items: mv, order: true}]); }
      const a = J.stats(); deq([a.full - b.full, a.missed - b.missed], [0, 0]);
      if (c < 3) eq(a.told - b.told, a.structure - b.structure); st.length = Eo.history.length + 1; st[Eo.history.length] = json(po);
    }
    roundTrip(Eo, st, {jumps: 12, rnd, label: "reorder-" + size}); const [a, b, c, e] = [d.items[1], d.items[3], d.items[5], d.items[7]];
    throws(() => Eo.edit(() => { d.items[1] = b; d.items[3] = a; d.items[5] = e; d.items[7] = c; }, [{doc: d, items: [a, b], order: true}]), /did not report/);
    const [f, g, k] = [d.items[2], d.items[4], d.items[6]], was = J.stats(); Eo.edit(() => { d.items[2] = g; d.items[4] = k; d.items[6] = f; }, [{doc: d, items: [f, g], order: true}]);
    deq([J.stats().missed, d.items[2], d.items[4], d.items[6]], [was.missed, g, k, f]); Eo.go(-1); deq([d.items[2], d.items[4], d.items[6], U.stats().mismatch], [f, g, k, 0]);
  }
  const ph = Waffle.project("Board", WaffleParts.catalogue), dh = pcbOf(ph); dh.items.push(via("a", 1, 1), via("b", 2, 2), via("c", 3, 3)); dh.flags = {x: 1, y: "two"};
  const Eh = editor(ph), same = () => eq(J.hash(), J.hash(true)), first = J.hash(), n = dh.items.length;
  Eh.edit(() => { const [a, b] = dh.items.splice(n - 3, 2); dh.items.splice(n - 3, 0, b, a); }, {doc: dh, items: [dh.items[n - 3], dh.items[n - 2]]});
  neq(J.hash(), first); same(); Eh.go(-1); eq(J.hash(), first); same();
  for (const fn of [() => { dh.flags.x = 2; }, () => { delete dh.flags.y; dh.flags.z = 3; }]) {
    Eh.edit(fn, {doc: dh, fields: ["flags"]}); neq(J.hash(), first); same(); Eh.go(-1); eq(J.hash(), first); same();
  }
  Eh.edit(() => { dh.items[0].x = 2; }, {doc: dh, items: [dh.items[0]]}); Eh.history[0].hash += 1; throws(() => Eh.go(-1), /differs from the saved state/); eq(U.stats().mismatch, 1);
  const pd = Waffle.project("Dense", WaffleParts.catalogue), old = pcbOf(pd), {d} = makeWaffleBenchmarkBoard(); pd.documents = pd.documents.map(x => x === old ? d : x);
  withVerify(false, () => {
    const E = editor(pd), parts = d.items.filter(i => i.kind === "part"), full = [], hint = [], undo = [];
    for (let k = 0; k < 20; k++) {
      const it = parts[k * 13];
      for (const mode of ["full", "hint"]) {
        const b = U.mark(pd, {}); it.x += .5; U.checkpoint(E.history, E.future, b, "move");
        const t = clock(); J.record(pd, mode === "hint" ? {doc: d, items: [it]} : undefined); (mode === "hint" ? hint : full).push(clock() - t);
      }
      const t = clock(); E.go(-1); undo.push(clock() - t);
    }
    ok(U.stats().mismatch === 0 && U.stats().verified >= 20 && med(hint) < 2 && med(hint) * 10 < med(full));
    const step = (change, h) => {
      const b = U.mark(pd, {}); change(); U.checkpoint(E.history, E.future, b, "x");
      const s0 = J.stats().structure, t0 = J.stats().told, c = countJsonCalls(() => J.record(pd, h));
      return {n: c.calls, chars: c.chars, compared: J.stats().structure - s0 - (J.stats().told - t0)};
    };
    d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(200)}], annotations: {note: "N".repeat(50000)}};
    J.touch(pd); J.sync();
    const vias = d.items.filter(i => i.kind === "via"), add = via("added", 1, 1, {net: "N1"}), also = via("also", 2, 2, {net: "N1"});
    for (const [k, c] of Object.entries({
      one: step(() => { vias[5].x += 1; }, {doc: d, items: [vias[5]]}), fifty: step(() => { for (const v of vias.slice(100, 150)) v.x += 1; }, {doc: d, items: vias.slice(100, 150)}),
      addEnd: step(() => { d.items.push(add); }, {doc: d, items: [add]}), rmMid: step(() => { d.items.splice(d.items.indexOf(vias[900]), 1); }, {doc: d, items: [vias[900]]}),
      rmAdd: step(() => { d.items.splice(d.items.indexOf(vias[40]), 1); d.items.push(also); }, {doc: d, items: [vias[40], also]}),
      after: step(() => { vias[2000].x += 1; vias[10].x += 1; }, {doc: d, items: [vias[2000], vias[10]]}),
      field: step(() => { d.pcbDrawing.pours[0].count = 2; }, {doc: d, fields: ["pcbDrawing.pours"]})}))
      ok(c.n <= (k === "fifty" ? 50 : 2) + 10 && c.chars < (k === "fifty" ? 20000 : 2000) && c.compared === 0, k);
    while (E.go(-1)) {} eq(U.stats().mismatch, 0);
  });
});
console.log(passed + " undo touched-set tests passed");
