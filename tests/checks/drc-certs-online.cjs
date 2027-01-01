"use strict";
// Online DRC with margin certificates (app/packages/drc/drc-view.js online(), app/packages/drc/drc-certs.js): once the store is
// built (idle work after the first check), an edit re-measures only the Clearance pairs it can have
// brought too close and a rule edit is answered from the stored distances. After random edits and rule
// edits, with keep-outs and a net tie on the board, the online result equals a full check of the same
// types, every field. A rule edit on the 25.6k-object perf board runs no check, measures no distance again and reads few
// of the board's rows. (The work is counted, as its time depends on the machine: 5 to 10 ms on a Mac.)
// Run: scripts/test-jsc.sh drc-certs-online   (or node tests/checks/drc-certs-online.cjs)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "rules", "viastack", "polygon-pour", "connectivity", "drc", "drc-findings", "checks", "drc-view", "drc-certs", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../support/drc-geometry.cjs");
require("../pcb/dense-board.js");
const V = WaffleDRCView, R = WaffleRules, X = R.kit;
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
const clone = x => JSON.parse(JSON.stringify(x));
// Shorts are compared as the online engine always kept them: per sub-board (a short's detail names the
// nets it joins there), so only the other types are compared field for field.
function same(got, doc, defs, rules, types, what) {
  const want = R.drc(doc, defs, rules, {types, limit: 5000}).violations.filter(v => v.type !== "short").map(key).sort(), have = got.filter(v => v.type !== "short").map(key).sort();
  if (want.join("\n") === have.join("\n")) return want.length;
  const w = new Set(want), h = new Set(have);
  assert.fail(what + ": online DRC differs from a full check\n  missing " + (want.find(x => !h.has(x)) || "-") + "\n  extra   " + (have.find(x => !w.has(x)) || "-"));
}
const drain = it => {for (;;) {const r = it.next(); if (r.done) return r.value;}};

// A board from an Altium file: a pair that misses its gap by up to 50 nm is no finding, from the store too, after edits
// of the copper and of the rule.
{
  const {d: doc, defs} = makeWaffleBenchmarkBoard(4), short = [0, 13, 50, 60, 2400], gap = .2;
  const at = n => ({y: 100 + n, d: .2 + gap - short[n] * 1e-6});
  doc.sourceArcVersion = 1;
  short.forEach((_, n) => {const {y, d} = at(n); for (const [net, dy] of [["A", 0], ["B", d]]) doc.items.push({id: net + n, kind: "track", layer: "Top", net, width: .2, points: [[0, y + dy], [5, y + dy]]});});
  let rules = X.migrate(R.defaults()), v = 1;
  rules.list.find(r => r.type === "clearance").gap = gap;
  const E = V.online(), ours = r => r.violations.filter(x => x.type === "clearance" && /^[AB]\d$/.test(x.id)).map(x => +x.id.slice(1)).sort().join();
  const run = (ids, items) => {const r = E.update(doc, defs, rules, {from: v > 1 ? v - 1 : null, to: v, ids, items, outer: "o", pours: 0}); v++; same(r.violations, doc, defs, rules, E.types(), "Altium board"); return ours(r);};
  assert.equal(run(null, null), "3,4");
  assert.ok(drain(E.buildStore()), "the store agrees with the full check");
  const b1 = doc.items.find(i => i.id === "B1"), move = dy => {b1.points = b1.points.map(([x, y]) => [x, y + dy]); return run(new Set(["B1"]), new Map([["B1", b1]]));};
  assert.equal(move(-47e-6), "1,3,4", "13 nm and 47 more");
  assert.equal(move(47e-6), "3,4");
  rules = clone(rules); rules.list.find(r => r.type === "clearance").gap = gap + 45e-6;
  assert.equal(run(new Set(), new Map()), "1,2,3,4", "the rule raised by 45 nm");
}

{
  let seed = 5;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
  const {d: doc, defs} = makeWaffleBenchmarkBoard(30);
  const tie = WaffleParts.catalogue.find(x => x.id === "std-nettie-2"); defs.set(tie.id, tie);
  let k = 0;
  for (const i of doc.items) {if (i.kind === "part") i.pinNets = {"1": "N" + (k % 10), "2": "N" + ((k + 1) % 10)}; else i.net = "N" + (k % 10); k++;}
  doc.items.push({id: "nt", kind: "part", def: tie.id, ref: "NT1", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {1: "N1", 2: "N2"}});
  for (let n = 0; n < 3; n++) doc.items.push({id: "ko" + n, kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[5 + n * 20, 3], [5 + n * 20, 40]]});
  let rules = X.migrate(R.defaults());
  const E = V.online();
  let at = 1, r = E.update(doc, defs, rules, {from: null, to: at, ids: null, items: null, outer: "o", pours: 0});
  assert.equal(r.mode, "full");
  assert.ok(E.wantsStore(), "the engine wants a store once the board is checked");
  assert.ok(drain(E.buildStore()), "the store is built and agrees with the full check");
  assert.ok(E.store() && !E.wantsStore());
  const types = E.types(), removed = [], modes = {};
  assert.ok(r.violations.some(v => v.what === "Keep-out"), "the board has keep-out results (the rest of Clearance)");
  for (let n = 0; n < 160; n++) {
    const items = doc.items, it = items[Math.floor(rnd() * items.length)], q = rnd();
    let ids = [it.id];
    if (q < .4) {const s = rnd() < .6 ? .1 : .8, dx = (rnd() - .5) * s, dy = (rnd() - .5) * s; if (it.points) it.points = it.points.map(p => [p[0] + dx, p[1] + dy]); else {it.x += dx; it.y += dy;}}
    else if (q < .5) {if (it.kind === "part") it.pinNets = {...it.pinNets, "1": "N" + Math.floor(rnd() * 10)}; else it.net = "N" + Math.floor(rnd() * 10);}
    else if (q < .58 && it.kind === "track") it.width = Math.max(.1, it.width + (rnd() - .5) * .1);
    else if (q < .64) {items.splice(items.indexOf(it), 1); removed.push(it);}
    else if (q < .7 && removed.length) {const b = removed.pop(); items.push(b); ids = [b.id];}
    else {
      ids = []; rules = clone(rules);
      const w = rnd(), c = rules.list.find(x => x.type === "clearance"), tw = rules.list.find(x => x.type === "width");
      if (w < .5) c.gap = Math.round((.15 + rnd() * .2) * 1000) / 1000;
      else if (w < .7) c.objects = c.objects ? undefined : {"track-via": Math.round((c.gap + .04) * 1000) / 1000};
      else if (w < .85) tw.min = Math.round((.1 + rnd() * .15) * 1000) / 1000;
      else if (w < .93) c.gap = .9; // beyond the store's band: Clearance runs over the board, the store is built again
      else {const h = rules.list.find(x => x.type === "holeToHole"); h.gap = Math.round((.2 + rnd() * .3) * 1000) / 1000;} // not a per-object check: a full check
      if (c.objects === undefined) delete c.objects;
    }
    const map = new Map(ids.filter(id => doc.items.some(i => i.id === id)).map(id => [id, doc.items.find(i => i.id === id)]));
    r = E.update(doc, defs, rules, {from: at, to: at + 1, ids: new Set(ids), items: map, outer: "o", pours: 0}); at++;
    modes[r.mode] = (modes[r.mode] || 0) + 1;
    same(r.violations, doc, defs, rules, types, "edit " + (n + 1) + " (" + r.mode + ")");
    if (E.wantsStore()) drain(E.buildStore());
  }
  assert.ok(modes.rules > 10 && modes.incremental > 50 && modes.full >= 1, JSON.stringify(modes));
  console.log("ok - 160 random edits and rule edits with the store: the online result equals a full check " + JSON.stringify(modes));
}

{
  // Edits let pairs go until the engine asks for idle work again: the store it has is swept, not built anew.
  const {d: doc, defs} = makeWaffleBenchmarkBoard(80);
  let k = 0, at = 1, edits = 0;
  for (const i of doc.items) {if (i.kind === "part") i.pinNets = {"1": "N" + k % 10, "2": "N" + (k + 1) % 10}; else i.net = "N" + k % 10; k++;}
  const rules = X.migrate(R.defaults()), E = V.online();
  rules.list.find(x => x.type === "clearance").gap = .9;
  E.update(doc, defs, rules, {from: null, to: at, ids: null, items: null, outer: "o", pours: 0});
  drain(E.buildStore());
  const store = E.store(), parts = doc.items.filter(i => i.kind === "part");
  assert.ok(store && !E.wantsStore());
  const edit = () => {
    const items = new Map();
    for (let n = 0; n < 100; n++) {const it = parts[(edits * 100 + n) % parts.length]; it.x += .01; items.set(it.id, it);}
    edits++;
    return E.update(doc, defs, rules, {from: at, to: ++at, ids: new Set(items.keys()), items, outer: "o", pours: 0});
  };
  while (!E.wantsStore()) {assert.equal(edit().mode, "incremental"); assert.ok(edits < 200, "a sweep is asked for");}
  const {dead, live} = store.memory();
  assert.ok(dead >= 4096 && dead > store.pairs() / 8);
  assert.equal(drain(E.buildStore()), store);
  assert.ok(E.store() === store && !E.wantsStore());
  assert.deepEqual([store.memory().dead, store.memory().live], [0, live]);
  same(edit().violations, doc, defs, rules, E.types(), "an edit after the sweep");
  console.log("ok - the engine asks for idle work to sweep " + dead + " pairs let go, and keeps the store");
}

{
  // The perf board with every copper object on a net (dense-netted): a Clearance rule edit.
  const {d: doc, defs} = makeWaffleBenchmarkBoard(160);
  let n = 0;
  for (const i of doc.items) if (i.kind !== "part") i.net = "N" + (n++ % 400); else i.pinNets = {"1": "N" + (n % 400), "2": "N" + ((n + 1) % 400)};
  const base = X.migrate(R.defaults()), gaps = [.21, .19, .2, .22, .15, .2];
  const receipts = WaffleGeometryReceipts, check = R.drc, rows = doc.items;
  // The work of an edit: rows of the board read, rule checks run, and bounds of rows worked out.
  let scans = 0, reads = 0, checks = 0;
  doc.items = new Proxy(rows, {get(list, k, self) {if (typeof k === "string" && k >= "0" && k < ":") reads++; return Reflect.get(list, k, self);}});
  R.drc = (...args) => {checks++; return check(...args);};
  globalThis.WaffleGeometryReceipts = {...receipts,boardItemBounds(...args) {
    scans++;
    return receipts.boardItemBounds(...args);
  }};
  const edits = (E, stored) => {
    const before = scans, work = [];
    let at = 1, rules = base, widest = .2, found = null;
    E.update(doc, defs, rules, {from: null, to: at, ids: null, items: null, outer: "o", pours: 0});
    if (stored) {drain(E.buildStore()); assert.ok(E.store(), "the store is built");}
    for (const g of gaps) {
      rules = clone(rules); rules.list.find(x => x.type === "clearance").gap = g;
      const store = E.store(), was = {...store?.stats, reads, checks}, r = E.update(doc, defs, rules, {from: at, to: at + 1, ids: new Set(), items: new Map(), outer: "o", pours: 0}); at++;
      work.push({rows: reads - was.reads, checks: checks - was.checks});
      if (stored) {
        const did = k => store.stats[k] - was[k], edit = "gap " + g + ": ";
        assert.deepEqual([r.mode, E.store() === store], ["rules", true], edit + "answered from the store");
        assert.deepEqual([did("narrow"), did("requeries"), did("arithmetic")], [0, 0, store.pairs()], edit + "no distance is measured again, each stored pair is asked once");
        assert.ok(g > widest || !did("candidates"), edit + "no pairs are looked for within a gap the store has covered");
        widest = Math.max(widest, g);
      }
      if (g === .22) found = {violations: r.violations, rules};
    }
    assert.equal(scans,before+1,"rule-only edits keep the initial physical bounds");
    same(found.violations, doc, defs, found.rules, E.types(), (stored ? "store" : "full") + " gap 0.22");
    return work;
  };
  // Without a store the engine runs Clearance over the board again (only the type whose rules changed), which reads every
  // row several times; from the store an edit runs no check and reads the rows of its findings.
  // (A full check reports at most 5,000 results per rule; the store reports them all, so the comparison
  // above is at a gap with fewer.)
  let full, stored;
  try {full = edits(V.online(), false); stored = edits(V.online(), true);}
  finally {globalThis.WaffleGeometryReceipts = receipts; R.drc = check; doc.items = rows;}
  assert.ok(full.every(w => w.checks === 1 && w.rows >= rows.length), JSON.stringify(full));
  assert.ok(stored.every(w => w.checks === 0 && w.rows < rows.length / 4), "a Clearance rule edit does not go over the board: " + JSON.stringify(stored));
  console.log("ok - perf board (" + rows.length + " objects, netted): a Clearance rule edit reads " + full[0].rows + " rows (Clearance over the board) → at most " + Math.max(...stored.map(w => w.rows)) + " with the store");
}
