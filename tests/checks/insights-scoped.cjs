"use strict";
// Design Insights checks that read only what an edit changed (app/packages/insights/insights.js and
// insights-pcb.js, insights-intent.js), against a from-scratch pass. Seeded random edits made the way
// the editor makes them (declared and undeclared edits, Undo, Redo, a replaced object, a renamed id,
// objects exactly on others, refills), on a board of ICs, decoupling capacitors, links across an
// isolation barrier, poured copper with islands and necks, small and of thousands of objects (the
// journal indexes lists of 512 and more differently). After every step:
//   * the engine's findings equal WaffleInsights.analyze, every field and the order;
//   * a reader that keeps its own list from the engine's (as the editor's Insights panel does,
//     WaffleInsights.follow with engine.delta) equals that list filtered anew;
//   * a check that has nothing to read again is not run: the pour checks without a refill or an
//     edited polygon, the barrier check without an edited part, the decoupling check without an
//     edited part or pad; the decoupling check reads the nets of the edited objects only.
// Also: a move leaves the net-intent facts as they were (net-intent-index.js), a value does not; and
// a listed finding's fix keeps nothing of the pass that found it alive.
// Run: node tests/checks/insights-scoped.cjs [--quick]
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "pcb-pours", "pcb-appearance", "stackup", "impedance", "rigid-flex", "altium-rules", "net-intent", "signals", "rules",
  "board-shape", "viastack", "polygon-pour", "pdn", "ipc2152", "erc", "design-query", "undo-store", "edit-summary", "net-intent-index", "insights", "insights-pcb", "insights-sch", "insights-intent"]) require(P.appFile(m + ".js"));
const A = Waffle, I = WaffleInsights, U = WaffleUndoStore, J = WaffleJournal, S = WaffleStackup, PP = WafflePolygonPour, X = WaffleNetIntentIndex;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const drain = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };
const shown = x => JSON.stringify([x.key, x.check, x.severity, x.title, x.message, x.why, x.objects, x.at, x.net, x.netPair, x.line, x.land, x.box, x.layer, x.value, x.subject, x.fix?.label, x.dismissalKeys]);

// ---------------------------------------------------------------- the board
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const pad = (number, x, y, w = .5, h = .6) => ({number: String(number), x, y, w, h, shape: "rect"});
const soic = {id: "soic8", name: "SOIC-8", prefix: "U", footprint: {shapes: [], pads: [1, 2, 3, 4].map(k => pad(k, -2.7, (k - 2.5) * 1.27)).concat([5, 6, 7, 8].map(k => pad(k, 2.7, (6.5 - k) * 1.27)))}};
const two = {id: "r0402", name: "0402", prefix: "R", footprint: {shapes: [], pads: [pad(1, -.5, 0), pad(2, .5, 0)]}};
const wide = {id: "wide2", name: "WIDE", prefix: "R", footprint: {shapes: [], pads: [pad(1, -6, 0), pad(2, 6, 0)]}};
const row = {id: "row20", name: "ROW-20", prefix: "J", footprint: {shapes: [], pads: Array.from({length: 20}, (_, k) => pad(k + 1, (k - 9.5) * 1.27, 0))}};
const library = [soic, two, wide, row], defs = new Map(library.map(d => [d.id, d]));
const SUPPLY = ["P3V3", "P1V8", "VDD_ISO"], GROUNDS = ["GND", "GND_ISO", "AGND"], SIGNALS = ["SDA", "SCL", "CLK0", "RESET", "TX", "RX", "EN"];
const NETS = [...SUPPLY, ...GROUNDS, ...SIGNALS];
const CHECKS = ["decap", "isolationBridgeBoard", "neck", "deadCopper", "pourFailed", "acuteAngle", "viaInPad", "silk", "stub", "edgeCopper"];
let uid = 0;
const fresh = p => p + "-x" + (++uid);
function makeProject(count, seed) {
  const r = rng(seed), d = A.sheet("pcb", "Board"), W = Math.max(50, Math.sqrt(count) * 5), H = W * .7;
  d.outline = rect(0, 0, W, H);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Signal"]).layers};
  // Poured copper: ground on Top and Inner 1 around everything, with Remove Dead Copper off (its islands are findings).
  d.items.push({id: "gt", kind: "polygon", net: "GND", layer: "Top", points: rect(0, 0, W, H), removeDeadCopper: false},
    {id: "gi", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, W / 2, H), removeDeadCopper: false},
    {id: "gb", kind: "polygon", net: "GND_ISO", layer: "Bottom", points: rect(W * .6, 0, W, H), removeDeadCopper: false});
  const make = {
    ic: () => ({id: fresh("u"), kind: "part", def: "soic8", ref: "U" + (++uid), value: "MCU", x: r() * (W - 8) + 4, y: r() * (H - 8) + 4, angle: pick(r, [0, 90]),
      pinNets: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map(k => [String(k), k === 4 ? pick(r, GROUNDS) : k === 8 || k === 5 ? pick(r, SUPPLY) : pick(r, NETS)]))}),
    cap: () => ({id: fresh("c"), kind: "part", def: "r0402", ref: "C" + (++uid), value: "100n", x: r() * (W - 4) + 2, y: r() * (H - 4) + 2, angle: pick(r, [0, 90]), pinNets: {"1": pick(r, SUPPLY), "2": pick(r, GROUNDS)}}),
    link: () => ({id: fresh("r"), kind: "part", def: "r0402", ref: pick(r, ["R", "FB", "JP"]) + (++uid), value: pick(r, ["0R", "0", "10k", "1k", "0R"]), x: r() * (W - 4) + 2, y: r() * (H - 4) + 2, angle: 0,
      pinNets: {"1": pick(r, GROUNDS), "2": pick(r, [...GROUNDS, ...SIGNALS])}}),
    track: () => { const x = r() * (W - 10), y = r() * (H - 4); return {id: fresh("t"), kind: "track", net: pick(r, NETS), layer: pick(r, ["Top", "Inner 1", "Bottom"]), width: pick(r, [.15, .2, .3]), points: [[x, y], [x + 2 + r() * 6, y + (r() - .5) * 3], [x + 3 + r() * 6, y + r() * 4]]}; },
    via: () => ({id: fresh("v"), kind: "via", net: pick(r, NETS), x: r() * W, y: r() * H, diameter: .6, drill: .3, layer: "Multi"}),
    silk: () => { const x = r() * (W - 4), y = r() * (H - 2); return {id: fresh("k"), kind: "graphic", layer: "Silk", width: .15, points: [[x, y], [x + 3, y], [x + 3, y + 1]]}; }};
  const share = {ic: .05, cap: .12, link: .06, track: .5, via: .2, silk: .07};
  for (const [kind, f] of Object.entries(share)) for (let k = 0; k < Math.max(3, Math.round(count * f)); k++) d.items.push(make[kind]());
  const p = A.project("Scoped"); p.documents = [d]; p.library = library.slice();
  return {project: p, make, W, H};
}

// A small editor over the undo store, as editor.js uses it, and the editor's insights client.
function editor(project) {
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn, touched) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.touch(project, touched); },
    derive(fn, touched) { fn(project); J.touch(project, touched); },
    go(n) { const t = U.jump(history, future, U.mark(project), n); if (!t) return false; project = J.root(); J.touch(project, undefined, true); return true; }
  };
}
// The panel's reader: it hides some findings (as dismissed ones are) and keeps its list from pass to pass.
const hidden = x => x.key.charCodeAt(x.key.length - 1) % 3 === 0;
function client(ed, docOf) {
  const e = I.engine();
  let mine = null;
  return {e, pass() {
    const res = drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: CHECKS}));
    const all = e.list(docOf().id), delta = e.delta(docOf().id), keep = x => !hidden(x);
    const list = mine && mine.all === all ? mine.list : mine && delta && delta.from === mine.all ? I.follow(mine.list, delta, keep) : all.filter(keep);
    mine = {all, list, followed: !!(mine && delta && delta.from === mine.all)};
    return {...res, mine};
  }};
}
function same(where, res, ed, doc) {
  const a = res.insights.map(shown), b = I.analyze(ed.project, doc, defs, {checks: CHECKS}).insights.map(shown);
  if (a.join("\n") !== b.join("\n")) {
    const as = new Set(a), bs = new Set(b);
    let at = 0;
    while (a[at] === b[at]) at++;
    assert.fail(where + " (" + res.mode + (res.why ? " " + res.why : "") + "): incremental differs from a full pass\n  only incremental: " + a.filter(x => !bs.has(x)).slice(0, 3).join("\n    ") +
      "\n  only full: " + b.filter(x => !as.has(x)).slice(0, 3).join("\n    ") + "\n  first difference at " + at + ":\n    " + a.slice(at, at + 2).join("\n    ") + "\n  full:\n    " + b.slice(at, at + 2).join("\n    "));
  }
  const want = res.insights.filter(x => !hidden(x));
  assert.ok(res.mine.list.length === want.length && res.mine.list.every((x, k) => x === want[k]), where + ": the reader's kept list differs from the list filtered anew");
  return b.length;
}

// ---------------------------------------------------------------- edits
function ops(B, s) {
  const doc = () => s.doc, of = k => doc().items.filter(i => i.kind === k), on = (...items) => ({doc: doc(), items}), {make} = B;
  const parts = () => of("part"), tracks = () => of("track").filter(t => t.points?.length > 1);
  return [
    ["move part", r => { const p = pick(r, parts()); s.ed.edit(() => { p.x += (r() - .5) * 6; p.y += (r() - .5) * 6; }, on(p)); return true; }],
    ["move part (no hint)", r => { const p = pick(r, parts()); s.ed.edit(() => { p.x += (r() - .5) * 3; }); return true; }],
    ["part pin net", r => { const p = pick(r, parts()), k = pick(r, Object.keys(p.pinNets)); s.ed.edit(() => { p.pinNets = {...p.pinNets, [k]: pick(r, NETS)}; }, on(p)); return true; }],
    ["part value", r => { const p = pick(r, parts().filter(x => x.def === "r0402")); if (!p) return false; s.ed.edit(() => { p.value = pick(r, ["0R", "10k", "100n", "1k"]); }, on(p)); return true; }],
    ["part designator", r => { const p = pick(r, parts()); s.ed.edit(() => { p.ref = pick(r, ["C", "R", "FB", "U", "IC", "L"]) + (++uid); }, on(p)); return true; }],
    ["add capacitor", r => { const c = make.cap(); s.ed.edit(() => { doc().items.push(c); }, on(c)); return true; }],
    ["add link", r => { const c = make.link(); s.ed.edit(() => { doc().items.push(c); }, on(c)); return true; }],
    // Objects exactly on others: two parts' findings at one place.
    ["add part on another", r => { const o = pick(r, parts()); const c = {...JSON.parse(JSON.stringify(o)), id: fresh("p"), ref: o.ref.replace(/\d+$/, "") + (++uid), pinNets: {...o.pinNets, "1": pick(r, NETS)}};
      s.ed.edit(() => { doc().items.splice(Math.floor(r() * doc().items.length), 0, c); }, on(c)); return true; }],
    ["add track on another", r => { const o = pick(r, tracks()); const t = {...JSON.parse(JSON.stringify(o)), id: fresh("t"), net: pick(r, NETS.filter(n => n !== o.net))}; s.ed.edit(() => { doc().items.push(t); }, on(t)); return true; }],
    ["move track", r => { const t = pick(r, tracks()), dx = (r() - .5) * 4, dy = (r() - .5) * 4; s.ed.edit(() => { t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); }, on(t)); return true; }],
    ["bend track", r => { const t = pick(r, tracks()), k = Math.floor(r() * t.points.length); s.ed.edit(() => { t.points[k] = [t.points[k][0] + (r() - .5) * 3, t.points[k][1] + (r() - .5) * 3]; }, on(t)); return true; }],
    ["add track", r => { const t = make.track(); s.ed.edit(() => { doc().items.push(t); }, on(t)); return true; }],
    ["move via", r => { const v = pick(r, of("via")); s.ed.edit(() => { v.x += (r() - .5) * 3; v.y += (r() - .5) * 3; }, on(v)); return true; }],
    ["add silk", r => { const k = make.silk(); s.ed.edit(() => { doc().items.push(k); }, on(k)); return true; }],
    ["polygon", r => { const g = pick(r, of("polygon")); if (!g) return false; s.ed.edit(() => { g.net = pick(r, GROUNDS); g.removeDeadCopper = r() < .2; }, on(g)); return true; }],
    ["delete (undeclared)", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }); return true; }],
    ["delete", r => { const o = pick(r, doc().items.filter(i => ["track", "via", "part"].includes(i.kind))); s.ed.edit(() => { doc().items.splice(doc().items.indexOf(o), 1); }, on(o)); return true; }],
    ["replace part", r => { const o = pick(r, parts()), at = doc().items.indexOf(o), c = JSON.parse(JSON.stringify(o)); c.x += .3; s.ed.edit(() => { doc().items[at] = c; }, on(o, c)); return true; }],
    ["rename id", r => { const o = pick(r, doc().items.filter(i => ["track", "part"].includes(i.kind))); s.ed.edit(() => { o.id = o.id + "r" + (++uid); }, on(o)); return true; }],
    ["undo", () => s.ed.go(-1)], ["undo", () => s.ed.go(-1)], ["redo", () => s.ed.go(1)]
  ];
}
function refill(s) {
  const stale = PP.inspectCopper(s.doc, defs, {project: s.ed.project}).stale.slice();
  if (stale.length) s.ed.derive(() => PP.apply(s.doc, defs, {project: s.ed.project, only: stale, derived: true}));
  return stale.length;
}
const ranAs = (res, id) => res.ran?.find(x => x.id === id);
const how = new Map();
function soak(label, count, seed, steps) {
  const B = makeProject(count, seed), ed = editor(B.project), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  const s = {ed, get doc() { return docOf(); }};
  ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); });
  const r = rng(seed * 7 + 1), list = ops(B, s);
  list.push(["refill", () => refill(s) > 0]);
  let res = c.pass(), most = same(label + " open", res, ed, s.doc), followed = 0;
  for (let step = 1; step <= steps; step++) {
    let kind, guard = 0;
    do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
    res = c.pass();
    const where = label + " seed " + seed + " step " + step + " (" + kind[0] + ")";
    const h = how.get(kind[0]) || {incremental: 0, none: 0, full: 0};
    how.set(kind[0], h); h[res.mode]++;
    if (res.mode === "incremental") {
      // What has nothing to read again is not run.
      if (/^(move|bend|add) track|^move via|^add silk/.test(kind[0])) for (const id of ["decap", "isolationBridgeBoard", "neck", "deadCopper"]) assert.ok(!ranAs(res, id), where + ": " + id + " ran");
      if (/part/.test(kind[0]) && !/refill/.test(kind[0])) for (const id of ["neck", "deadCopper"]) assert.ok(!ranAs(res, id), where + ": " + id + " ran");
      // The decoupling check reads the nets of the edited part (as it was and as it is): two parts at most.
      const dc = ranAs(res, "decap");
      if (dc && /^move part$|^part value|^part designator|^add capacitor|^add link/.test(kind[0])) assert.ok(dc.nets <= 16, where + ": the decoupling check read " + dc.nets + " nets");
    }
    if (res.mine.followed) followed++;
    most = Math.max(most, same(where, res, ed, s.doc));
  }
  assert.ok(followed > steps / 3, label + ": the reader followed the engine's list on " + followed + " of " + steps + " passes");
  console.log("  " + label + " seed " + seed + ": " + steps + " steps, up to " + most + " insights, the reader followed " + followed + " passes");
  return most;
}

test("a small board: the scoped checks equal a full pass after every random edit", () => {
  let most = 0;
  for (const seed of [1, 2, 3]) most = Math.max(most, soak("small", 120, seed, quick ? 25 : 60));
  assert.ok(most > 10, "the board has findings to compare");
});
test("a board of thousands of objects", () => {
  for (const seed of [4, 5]) soak("large", quick ? 1200 : 2400, seed, quick ? 15 : 35);
});

test("the engine's place index answers what a walk of the board answers, for any boxes, kinds and filter, after every random edit", () => {
  // A probe check asks ctx.itemsIn (per-kind grids of several cell sizes, the pass's pending edits
  // laid over them) random questions in every pass, and ctx.netItemsOf, against a walk of doc.items:
  // the same objects, in document order. Some objects are wider than the index's widest cells (kept
  // aside) or as wide as its coarsest ones, and some edits move them.
  const misses = [];
  let asked = 0, seed = 0;
  const KINDS = ["track", "via", "part", "pad", "graphic", "polygon", "label"];
  I.register({id: "placeProbe", kind: "pcb", scope: "doc", on: false, run(ctx) {
    const r = rng(++seed), doc = ctx.doc, W = doc.outline[2][0], H = doc.outline[2][1];
    const box = () => { const w = pick(r, [.01, .5, 3, 12, W * 2, 3000]), h = pick(r, [.01, .5, 3, 12, H * 2, 3000]), x = r() * (W + 4) - 2 - w / 2, y = r() * (H + 4) - 2 - h / 2; return [x, y, x + w, y + h]; };
    const ids = list => list.map(i => i.id).join(",");
    for (let k = 0; k < 12; k++) {
      const boxes = Array.from({length: 1 + Math.floor(r() * 3)}, box), kinds = r() < .3 ? null : KINDS.filter(() => r() < .4), net = pick(r, NETS);
      const keep = pick(r, [null, i => i.net === net, i => (i.layer || "Top") === "Top"]);
      const want = doc.items.filter(i => (!kinds || kinds.includes(i.kind)) && (!keep || keep(i)) && (b => !!b && boxes.some(q => b[0] <= q[2] && b[2] >= q[0] && b[1] <= q[3] && b[3] >= q[1]))(ctx.boxOf(i)));
      const got = ctx.itemsIn(boxes, keep, kinds);
      asked++;
      if (ids(got) !== ids(want)) misses.push(JSON.stringify({boxes, kinds}) + "\n    index: " + ids(got) + "\n    walk:  " + ids(want));
    }
    for (const net of NETS) {
      const want = doc.items.filter(i => i.net === net || Object.values(i.pinNets || {}).includes(net)).map(i => i.id).sort().join(","), got = ctx.netItemsOf(net).map(i => i.id).sort().join(",");
      if (got !== want) misses.push("net " + net + "\n    index: " + got + "\n    walk:  " + want);
    }
    return [];
  }});
  for (const [count, s0] of [[120, 21], [1200, 22]]) {
    const B = makeProject(count, s0), ed = editor(B.project), docOf = () => ed.project.documents[0], e = I.engine();
    const s = {ed, get doc() { return docOf(); }};
    ed.edit(() => { PP.apply(s.doc, defs, {project: ed.project}); });
    const r = rng(s0), list = ops(B, s);
    list.push(["refill", () => refill(s) > 0]);
    // Silk lines 700 mm, 2,500 mm and 9,000 mm long (one level below the coarsest, the coarsest, aside).
    const giants = [700, 2500, 9000].map((L, k) => ({id: "giant" + k, kind: "graphic", layer: "Silk", width: .15, points: [[-L / 2, 5 + k], [L / 2, 6 + k]]}));
    ed.edit(() => { s.doc.items.splice(3, 0, ...giants); }, {doc: s.doc, items: giants});
    list.push(["move a giant", r => { const g = pick(r, s.doc.items.filter(i => /^giant/.test(i.id))); if (!g) return false; const dx = pick(r, [-2000, -5, 5, 2000]); ed.edit(() => { g.points = g.points.map(q => [q[0] + dx, q[1] + r()]); }, {doc: s.doc, items: [g]}); return true; }]);
    const pass = where => { drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: ["placeProbe", "acuteAngle"]})); assert.deepEqual(misses.slice(0, 2), [], where); };
    pass("open");
    for (let step = 1; step <= (quick ? 20 : 50); step++) {
      let kind, guard = 0;
      do kind = pick(r, list); while (!kind[1](r) && ++guard < 20);
      pass(count + " objects, step " + step + " (" + kind[0] + ")");
    }
  }
  assert.ok(asked > 300, "the probe asked " + asked + " questions");
});

// ---------------------------------------------------------------- cases the random edits seldom make
test("each kind of finding is found on the board: the soak compares them", () => {
  const B = makeProject(800, 11), ed = editor(B.project), doc = ed.project.documents[0];
  ed.edit(() => { PP.apply(doc, defs, {project: ed.project}); });
  const got = new Set(I.analyze(ed.project, doc, defs, {checks: CHECKS}).insights.map(x => x.check));
  for (const id of ["decap", "isolationBridgeBoard", "deadCopper", "acuteAngle", "silk"]) assert.ok(got.has(id), id + " finds something on the soak's board");
});
test("a move leaves the board's net-intent facts as they were; a value, pin net or designator does not", () => {
  const B = makeProject(300, 12), ed = editor(B.project), doc = ed.project.documents[0], part = doc.items.find(i => i.kind === "part" && i.def === "r0402");
  const F0 = X.facts(ed.project, defs);
  ed.edit(() => { part.x += 1; }, {doc, items: [part]});
  assert.equal(X.facts(ed.project, defs), F0, "a moved part");
  const t = doc.items.find(i => i.kind === "track");
  ed.edit(() => { t.points[0][0] += 1; }, {doc, items: [t]});
  assert.equal(X.facts(ed.project, defs), F0, "a moved track");
  for (const [what, fn] of [["value", () => { part.value = part.value === "0R" ? "10k" : "0R"; }], ["pin net", () => { part.pinNets = {...part.pinNets, "2": "EN"}; }], ["designator", () => { part.ref = "FB" + (++uid); }],
    ["net of a track", () => { t.net = t.net === "SDA" ? "SCL" : "SDA"; }]]) {
    const before = X.facts(ed.project, defs);
    ed.edit(fn, {doc, items: [what === "net of a track" ? t : part]});
    assert.notEqual(X.facts(ed.project, defs), before, "a changed " + what);
  }
  const before = X.facts(ed.project, defs);
  ed.go(-1);
  assert.notEqual(X.facts(ed.project, defs), before, "an undo");
  // A part replaced by another object under its id, the same in every field: the facts name the new one.
  const at = doc.items.indexOf(part), copy = JSON.parse(JSON.stringify(part)), was = X.facts(ed.project, defs);
  ed.edit(() => { doc.items[at] = copy; }, {doc, items: [part, copy]});
  const F = X.facts(ed.project, defs);
  assert.notEqual(F, was, "a replaced part");
  assert.ok(!F.boardTwo.some(x => x.part === part), "the old object is let go");
});
test("the barrier check reads the names of nets with the project's naming dictionary", () => {
  const B = makeProject(300, 13), ed = editor(B.project), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  same("open", c.pass(), ed, docOf());
  const part = docOf().items.find(i => i.kind === "part" && i.def === "r0402");
  ed.edit(() => { part.pinNets = {"1": "ISORET", "2": "GND"}; part.value = "0R"; part.ref = "R" + (++uid); }, {doc: docOf(), items: [part]});
  let res = c.pass();
  same("a link to ISORET", res, ed, docOf());
  assert.ok(!res.insights.some(x => x.check === "isolationBridgeBoard" && x.objects.includes(part.id)), "ISORET is no ground by its name alone");
  // ISORET becomes an isolated ground by the naming dictionary.
  ed.edit(p => { p.signals = {version: 1, tags: [], nets: {}, signals: [], conventions: {stems: {rail: [], ground: ["ISORET"], clock: []}}}; }, [{fields: ["signals"]}]);
  res = c.pass();
  same("a ground stem", res, ed, docOf());
  assert.ok(res.insights.some(x => x.check === "isolationBridgeBoard" && x.objects.includes(part.id)), "ISORET reads as an isolated ground");
  ed.go(-1);
  same("undo", c.pass(), ed, docOf());
});

// A board of a few objects for one case, with the soak's client.
function session(items) {
  const d = A.sheet("pcb", "Board");
  d.outline = rect(0, 0, 60, 40);
  d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Signal"]).layers};
  d.items.push(...items);
  const p = A.project("Case"); p.documents = [d]; p.library = library.slice();
  const ed = editor(p), docOf = () => ed.project.documents[0], c = client(ed, docOf);
  const s = {ed, get doc() { return docOf(); }, on: (...its) => ({doc: docOf(), items: its}), find: id => docOf().items.find(i => i.id === id)};
  s.check = where => { const res = c.pass(); same(where, res, ed, docOf()); return res; };
  return s;
}
const tr = (id, net, points, layer = "Top") => ({id, kind: "track", net, layer, width: .2, points});
test("the barrier check follows an edited part: moved, no longer a bridge, a bridge again, deleted, put back", () => {
  const s = session([{id: "fb", kind: "part", def: "r0402", ref: "FB1", value: "0R", x: 10, y: 10, angle: 0, pinNets: {"1": "GND_ISO", "2": "GND"}},
    {id: "r9", kind: "part", def: "r0402", ref: "R9", value: "0R", x: 30, y: 10, angle: 0, pinNets: {"1": "GND_ISO", "2": "GND"}}]);
  let res = s.check("open");
  assert.equal(res.insights.filter(x => x.check === "isolationBridgeBoard").length, 2, "both links bridge the barrier");
  const fb = s.find("fb"), r9 = s.find("r9");
  s.ed.edit(() => { fb.x = 20; }, s.on(fb)); s.check("moved");
  s.ed.edit(() => { fb.ref = "C1"; }, s.on(fb)); res = s.check("a capacitor now");
  assert.ok(!res.insights.some(x => x.objects.includes("fb")), "a capacitor bridges nothing");
  s.ed.edit(() => { r9.value = "10k"; }, s.on(r9)); s.check("10k");
  s.ed.go(-1); s.check("undo"); s.ed.go(-1); s.check("undo");
  s.ed.edit(() => { s.doc.items.splice(s.doc.items.indexOf(r9), 1); }, s.on(r9)); res = s.check("deleted");
  assert.equal(res.insights.filter(x => x.check === "isolationBridgeBoard").length, 1);
  s.ed.go(-1); s.check("put back");
});
test("an acute junction that a new track changes is found again, though neither of its tracks was edited", () => {
  // a and b meet at (20, 10) at 60°; c comes between them and makes the narrowest angle there.
  const s = session([tr("a", "SDA", [[30, 10], [20, 10]]), tr("b", "SDA", [[20, 10], [25, 18.66]])]);
  let res = s.check("open");
  assert.deepEqual(res.insights.filter(x => x.check === "acuteAngle").map(x => x.objects), [["a", "b"]]);
  const c = tr("c", "SDA", [[20, 10], [22, 10.6]]);
  s.ed.edit(() => { s.doc.items.push(c); }, s.on(c)); res = s.check("a third track at the junction");
  assert.ok(!res.insights.some(x => x.check === "acuteAngle" && x.objects.join() === "a,b"), "the junction is now between other tracks");
  s.ed.go(-1); s.check("undo");
});
test("a hairline track that ends a hair from a junction changes it, though the junction is outside its box", () => {
  // a and b meet at (20, 10) at 60°; c starts 0.8 µm from the junction (within its reach of 1 µm)
  // and comes between them; its box misses the junction, which the check's reach (2 µm) takes in.
  const s = session([tr("a", "SDA", [[30, 10], [20, 10]]), tr("b", "SDA", [[20, 10], [25, 18.66]])]);
  let res = s.check("open");
  const c = {...tr("c", "SDA", [[20.0008, 10], [22, 10.6]]), width: 0};
  s.ed.edit(() => { s.doc.items.push(c); }, s.on(c)); res = s.check("a hairline track a hair from the junction");
  assert.ok(!res.insights.some(x => x.check === "acuteAngle" && x.objects.join() === "a,b"), "the junction is now between other tracks");
  s.ed.go(-1); res = s.check("undo");
  assert.ok(res.insights.some(x => x.check === "acuteAngle" && x.objects.join() === "a,b"));
});
test("a track of another net at a track's end, or across it, makes no junction when the end is read again", () => {
  // a and b (SDA) meet at (20, 10) at 60°; x (SCL) ends at the junction, y (CLK) runs through it at 20°.
  const s = session([tr("a", "SDA", [[30, 10], [20, 10]]), tr("b", "SDA", [[20, 10], [25, 18.66]]), tr("x", "SCL", [[20, 10], [28, 12]]), tr("y", "CLK", [[10, 6.36], [30, 13.64]])]);
  let res = s.check("open");
  assert.deepEqual(res.insights.filter(x => x.check === "acuteAngle").map(x => x.objects), [["a", "b"]]);
  const a = s.find("a");
  s.ed.edit(() => { a.points = [[30, 10.2], [20, 10]]; }, s.on(a)); res = s.check("a moved at its far end");
  assert.deepEqual(res.insights.filter(x => x.check === "acuteAngle").map(x => x.objects), [["a", "b"]]);
  s.ed.go(-1); s.check("undo");
});
test("a junction partner whose box lies just outside the region a pass reads is read with it", () => {
  // Hairline tracks. The pass over a's edit reads its box grown by the check's reach (2 µm): c's end
  // (19.9982, 10.1) is in it; d starts 0.7 µm from that end, just outside it, and leaves at about 48°.
  const h = (id, points) => ({...tr(id, "SDA", points), width: 0});
  const s = session([h("a", [[30, 10], [20, 10]]), h("c", [[15, 10.1], [19.9982, 10.1]]), h("d", [[19.9975, 10.1], [14, 4.6]])]);
  let res = s.check("open");
  const acute = () => res.insights.filter(x => x.check === "acuteAngle" && x.objects.includes("c") && x.objects.includes("d"));
  assert.ok(acute().length, "c and d meet at an acute angle");
  const a = s.find("a");
  for (const y of [10.2, 10.4, 10]) { s.ed.edit(() => { a.points = [[30, y], [20, 10]]; }, s.on(a)); res = s.check("a's far end to " + y); assert.ok(acute().length, "still found with a's far end at " + y); }
  s.ed.go(-1); s.check("undo");
});
test("a silk label a moved part comes under is found by a pass over the part's region", () => {
  const s = session([{id: "u1", kind: "part", def: "soic8", ref: "U1", value: "MCU", x: 10, y: 10, angle: 0, pinNets: {}}, {id: "l1", kind: "label", layer: "Silk", text: "HELLO", x: 30, y: 10, size: 1.2, width: .15}]);
  let res = s.check("open");
  const u1 = s.find("u1"), hit = () => res.insights.some(x => x.check === "silk" && x.objects.includes("l1"));
  assert.ok(!hit(), "the label is clear of the pads");
  s.ed.edit(() => { u1.x = 30 + 2.7; u1.y = 10 - .6; }, s.on(u1)); res = s.check("the part moved under the label");
  assert.ok(hit(), "the label over a pad is found");
  s.ed.go(-1); res = s.check("undo");
  assert.ok(!hit());
});
test("the lands of a part read by one pass are read again once the part is moved, turned or replaced", () => {
  // A via sits on U1's pad 1; an edit of a via makes a pass place the lands of the part under it
  // (kept for the next passes); then U1 moves away, turns, comes back and is replaced, each read by
  // a later edit of the via on the pad (v1) and of one beside the part (v2).
  const s = session([{id: "u1", kind: "part", def: "soic8", ref: "U1", value: "MCU", x: 20, y: 20, angle: 0, pinNets: {"1": "SDA"}},
    {id: "v1", kind: "via", net: "SDA", x: 17.3, y: 20 - 1.5 * 1.27, diameter: .3, drill: .15, layer: "Multi"}, {id: "v2", kind: "via", net: "SCL", x: 22, y: 25, diameter: .3, drill: .15, layer: "Multi"},
    {id: "k1", kind: "graphic", layer: "Silk", width: .15, points: [[12, 19.365], [16, 19.365]]}]);
  let res = s.check("open");
  const vip = () => res.insights.filter(x => x.check === "viaInPad").map(x => x.objects.join()), silk = () => res.insights.filter(x => x.check === "silk").map(x => x.objects.join());
  assert.deepEqual(vip(), ["v1,u1"]);
  const v1 = s.find("v1"), v2 = s.find("v2"), nudge = where => {
    for (const v of [v1, v2]) { s.ed.edit(() => { v.x += .01; }, s.on(v)); res = s.check(where); s.ed.edit(() => { v.x -= .01; }, s.on(v)); res = s.check(where + ", back"); }
  };
  nudge("a via near the part");
  let u1 = s.find("u1");
  s.ed.edit(() => { u1.x = 23; }, s.on(u1)); res = s.check("the part moved away");
  nudge("a via near the part again");
  assert.deepEqual(vip(), []);
  s.ed.edit(() => { u1.x = 20; u1.angle = 90; }, s.on(u1)); res = s.check("the part back, turned");
  nudge("and again");
  s.ed.edit(() => { u1.angle = 0; u1.x = 17.3 + 2.7 - 3; }, s.on(u1)); res = s.check("the part under the silk line");
  nudge("and again");
  assert.ok(silk().length > 0, "the silk line over a pad is found");
  const i = s.doc.items.indexOf(u1), u2 = {...JSON.parse(JSON.stringify(u1)), x: 20};
  s.ed.edit(() => { s.doc.items[i] = u2; }, s.on(u1, u2)); res = s.check("the part replaced");
  nudge("and again");
  assert.deepEqual(vip(), ["v1,u1"]);
});
test("a via on a land of a part of many lands is found as the via moves over the part", () => {
  // J1's twenty lands are gridded with the part; the via moves from land 7 to the gap after it, to
  // land 8, and back.
  const s = session([{id: "j1", kind: "part", def: "row20", ref: "J1", value: "", x: 30, y: 20, angle: 0, pinNets: {}},
    {id: "v1", kind: "via", net: "SDA", x: 30 - 3.5 * 1.27, y: 20, diameter: .3, drill: .15, layer: "Multi"}]);
  let res = s.check("open");
  const vip = () => res.insights.filter(x => x.check === "viaInPad").map(x => x.objects.join() + " " + x.message);
  const at7 = vip();
  assert.equal(at7.length, 1);
  const v1 = s.find("v1");
  for (const [dx, n] of [[.635, 0], [.635, 1], [-1.27, 1]]) { s.ed.edit(() => { v1.x += dx; }, s.on(v1)); res = s.check("the via moved by " + dx); assert.equal(vip().length, n); }
  assert.deepEqual(vip(), at7);
});
test("a silk line over the lands of several parts names the pad a whole-board pass names first", () => {
  // The first pad met: by the first cell of the line's box a land meets, then in document order. R1
  // and R2's pad 2 share a cell, R2 (listed after R1) reaching farther left; R3 (listed last) is in
  // an earlier cell than both.
  const part = (id, def, ref, x) => ({id, kind: "part", def, ref, value: "", x, y: 20, angle: 0, pinNets: {}});
  const s = session([part("r1", "r0402", "R1", 25), part("r2", "wide2", "R2", 19), {id: "k1", kind: "graphic", layer: "Silk", width: .15, points: [[20, 20], [30, 20]]}]);
  let res = s.check("open");
  const named = () => res.insights.filter(x => x.check === "silk").map(x => x.objects.join());
  assert.deepEqual(named(), ["k1,r1"]);
  const k1 = s.find("k1");
  for (const y of [20.05, 20]) { s.ed.edit(() => { k1.points = [[20, y], [30, y]]; }, s.on(k1)); res = s.check("the line at " + y); assert.deepEqual(named(), ["k1,r1"]); }
  const r3 = part("r3", "r0402", "R3", 21);
  s.ed.edit(() => { s.doc.items.push(r3); }, s.on(r3)); res = s.check("R3 under the line's start");
  assert.deepEqual(named(), ["k1,r3"]);
  s.ed.edit(() => { k1.points = [[20, 20.05], [30, 20.05]]; }, s.on(k1)); res = s.check("the line moved over R3");
  assert.deepEqual(named(), ["k1,r3"]);
});
test("of two findings of one key, the one listed is the same whichever pass found them", () => {
  // a and b meet at both ends, at the same narrow angle: two junction findings of one key.
  const s = session([tr("a", "SDA", [[10, 10], [30, 10]]), tr("b", "SDA", [[10, 10], [20, 13], [30, 10]]), {id: "v", kind: "via", net: "SCL", x: 50, y: 30, diameter: .6, drill: .3, layer: "Multi"}]);
  let res = s.check("open");
  assert.equal(res.insights.filter(x => x.check === "acuteAngle" && x.objects.join() === "a,b").length, 1, "one of the two is listed");
  const v = s.find("v");
  // A via comes near each junction in turn (each is found again on its own).
  for (const at of [[30.5, 10.5], [9.5, 10.5], [50, 30], [30.5, 9.5]]) { s.ed.edit(() => { v.x = at[0]; v.y = at[1]; }, s.on(v)); s.check("via at " + at); }
});
test("a new fast net's first tracks are read for stubs in the pass that adds them", () => {
  const s = session([tr("x", "SDA", [[5, 5], [10, 5]])]);
  s.check("open");
  const t1 = tr("t1", "CLK9", [[10, 20], [30, 20]]), t2 = tr("t2", "CLK9", [[20, 20], [20, 26]]);
  s.ed.edit(() => { s.doc.items.push(t1, t2); }, s.on(t1, t2));
  const res = s.check("a T on a new net");
  assert.ok(res.insights.some(x => x.check === "stub" && x.net === "CLK9"), "the branch is a stub");
  const t3 = s.find("x");
  s.ed.edit(() => { t3.net = "CLK8"; t3.points = [[10, 30], [30, 30]]; }, s.on(t3)); s.check("a track moved to a new net");
});
test("area checks keep findings whose rounded place lies on the edited region's boundary (#789)", () => {
  const runCase = (label, check, items, edit, setupProject) => {
    const d = A.sheet("pcb", "Board");
    d.outline = rect(0, 0, 60, 40);
    d.stackup = {version: 1, layers: S.build(["Signal", "Plane", "Signal", "Signal"]).layers};
    d.items.push(...items);
    const p = A.project("Boundary"); p.documents = [d]; p.library = library.slice();
    setupProject?.(p, d);
    const ed = editor(p), docOf = () => ed.project.documents[0], e = I.engine();
    const pass = () => drain(e.update(ed.project, docOf(), defs, {store: J}, {prefs: false, checks: [check]}));
    const fresh = () => I.analyze(ed.project, docOf(), defs, {checks: [check]}).insights.map(shown);
    const first = pass();
    assert.ok(first.insights.length > 0, label + ": initial pass finds the insight");
    assert.deepEqual(first.insights.map(shown), fresh(), label + ": initial matches fresh");
    edit(ed, docOf());
    const next = pass();
    assert.equal(next.mode, "incremental", label + ": edit ran incrementally");
    assert.deepEqual(next.insights.map(shown), fresh(), label + ": incremental matches fresh on boundary");
  };
  // ringMin (reach 1): via at 23.799999999999997 and 23.7996 both round via r3 to 23.8; a 0.4 mm track
  // starting at x = 25 has extent x0 = 24.8, so grown by reach 1 the area starts at x = 23.8.
  for (const vx of [23.799999999999997, 23.7996]) {
    runCase("ringMin x=" + vx, "ringMin",
      [{id: "v1", kind: "via", net: "GND", x: vx, y: 10, diameter: .5, drill: .3, layer: "Multi"}],
      (ed, doc) => { const t = {id: "t1", kind: "track", net: "SDA", layer: "Top", width: .4, points: [[25, 10], [30, 10]]}; ed.edit(() => { doc.items.push(t); }, {doc, items: [t]}); });
  }
  // viaInPad (reach 3): via at x = 23.799999999999997 inside an SMD pad; track extent x0 = 26.8 -> area x0 = 23.8.
  runCase("viaInPad", "viaInPad",
    [{id: "p1", kind: "part", def: "r0402", ref: "R1", value: "10k", x: 24.3, y: 10, angle: 0, pinNets: {"1": "GND", "2": "SDA"}},
     {id: "v1", kind: "via", net: "GND", x: 23.799999999999997, y: 10, diameter: .3, drill: .15, layer: "Multi"}],
    (ed, doc) => { const t = {id: "t1", kind: "track", net: "SDA", layer: "Top", width: .4, points: [[27, 10], [32, 10]]}; ed.edit(() => { doc.items.push(t); }, {doc, items: [t]}); });
  // acuteAngle (reach 2e-3): junction at x = 23.799999999999997, hairline at 23.7996, and half-ULP boundary
  // x = 0.9994999999999999 where r3(x) === 1 while x < 1 - 5e-4 (both junction and corner).
  for (const [jx, w, tx] of [[23.799999999999997, .2, 24.002], [23.7996, 0, 24.002], [0.9994999999999999, 0, 1.202]]) {
    runCase("acuteAngle junction x=" + jx + " w=" + w, "acuteAngle",
      [{...tr("a", "SDA", [[jx - 0.5, 10], [jx, 10]]), width: w}, {...tr("b", "SDA", [[jx, 10], [jx - 0.5, 10.3]]), width: w}],
      (ed, doc) => { const t = {id: "t1", kind: "track", net: "SCL", layer: "Top", width: .4, points: [[tx, 10], [tx + 5, 10]]}; ed.edit(() => { doc.items.push(t); }, {doc, items: [t]}); });
  }
  runCase("acuteAngle corner x=0.9994999999999999 w=0", "acuteAngle",
    [{...tr("c", "SDA", [[0.5, 10], [0.9994999999999999, 10], [0.5, 10.3]]), width: 0}],
    (ed, doc) => { const t = {id: "t1", kind: "track", net: "SCL", layer: "Top", width: .4, points: [[1.202, 10], [6, 10]]}; ed.edit(() => { doc.items.push(t); }, {doc, items: [t]}); });
  // edgeCopper (reach 3): hairline track at x = 0.9994999999999999 near y = 0 board edge; edit box x0 = 4 -> area x0 = 1.
  runCase("edgeCopper hairline x=0.9994999999999999", "edgeCopper",
    [{...tr("e", "SDA", [[0.9994999999999999, 0.3], [0.9994999999999999, 1.5]]), width: 0}],
    (ed, doc) => { const t = {id: "t1", kind: "track", net: "SCL", layer: "Top", width: 0, points: [[4, 0.3], [8, 0.3]]}; ed.edit(() => { doc.items.push(t); }, {doc, items: [t]}); },
    p => { const r = WaffleRules.migrate(WaffleRules.defaults()); r.list.push(WaffleRules.make("boardOutlineClearance", "Edge", {gap: .25})); p.rules = r; });
});

// ---------------------------------------------------------------- memory
// A finding's fix lives as long as the finding is listed; it must not keep the pass that found it
// (its context: the whole board's lazy facts) alive.
const gc = (() => {
  if (typeof globalThis.gc === "function") return globalThis.gc;
  try { require("v8").setFlagsFromString("--expose-gc"); return require("vm").runInNewContext("gc"); } catch { return null; }
})();
// (A WeakRef's target is held to the end of the job that made it: the check is made in one job and
// the collector called in the next.)
async function fixesKeepNoPass() {
  if (!gc) { console.log("ok - a listed finding's fix keeps nothing of the pass that found it (skipped: no garbage collector to call)"); passed++; return; }
  const B = makeProject(600, 14), doc = B.project.documents[0];
  doc.items.push({id: "acute", kind: "track", net: "SDA", layer: "Top", width: .2, points: [[5, 5], [15, 5], [6, 6]]});
  PP.apply(doc, defs, {project: B.project});
  let ref = null;
  I.register({id: "testContextProbe", kind: "pcb", severity: "tip", title: "probe", scope: "doc", run(ctx) { ref = new WeakRef(ctx); void ctx.pads; void ctx.padGrid; return []; }});
  try {
    const kept = I.analyze(B.project, doc, defs, {checks: [...CHECKS, "testContextProbe"]}).insights.filter(x => x.fix);
    assert.ok(new Set(kept.map(x => x.check)).size >= 2, "findings with fixes of several checks are kept");
    await new Promise(r => setTimeout(r, 0));
    for (let k = 0; k < 4; k++) gc();
    // JavaScriptCore may hold it some turns longer on a busy machine. What a fix keeps stays however long this looks.
    for (let k = 0; k < 200 && ref.deref(); k++) { await new Promise(r => setTimeout(r, 10)); gc(); }
    assert.equal(ref.deref() === undefined, true, "the pass's context is collected while its findings' fixes are held");
    assert.ok(kept.every(x => typeof x.fix.apply === "function"));
  } finally { I.register({id: "testContextProbe", kind: "pcb", severity: "tip", title: "probe", scope: "doc", on: false, run: () => []}); }
  passed++; console.log("ok - a listed finding's fix keeps nothing of the pass that found it");
}

require("../support/async-suite.cjs")(async () => {
  await fixesKeepNoPass();
  console.log("how each kind of edit reached the engine (incremental / none / full):");
  for (const [kind, h] of [...how].sort()) console.log("  " + kind.padEnd(24) + " incremental " + String(h.incremental).padStart(3) + "  none " + String(h.none).padStart(2) + "  full " + String(h.full).padStart(2));
  console.log(passed + " scoped insight tests passed");
});
