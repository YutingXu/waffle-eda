"use strict";
// What an online check takes off its list is what it measures again (app/packages/drc/drc-online.js
// evaluateLocalRegion). A finding is marked at a place that may lie far from its objects (midway to a pad with a
// wide mask opening, at the centre of a large land), and may depend on an object it does not name (the track that
// turns a corner): an edit beside the mark measures it again, with its objects wherever they lie. So no edit looks
// farther for the sake of one wide opening elsewhere: counted here in objects checked, not in time.
// Run: node tests/checks/drc-measured-again.cjs [seed]
const assert = require("node:assert/strict"), root = require("node:path").resolve(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
const {appFile} = require(root + "/tests/support/app-source-paths.cjs");
for (const m of ["nav-common", "spatial", "kernel/geometry/mask-openings", "drc-pours", "drc-certs", "drc-online", "drc-findings", "checks"]) {
  const f = appFile(m + ".js"); delete require.cache[require.resolve(f)]; require(f);
}
const R = WaffleRules, O = WaffleDRCOnline, C = WaffleDRCCerts, only = process.argv[2] ? [+process.argv[2]] : null;
const rng = seed => () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
const drain = it => { for (;;) { const r = it.next(); if (r.done) return r.value; } };
const rules = R.migrate(R.defaults());
R.placeRule(rules.list, R.make("solderMaskSliver", "Sliver", {id: "sliver"}), 1);
// The objects each check of a part of the board is given.
let given = [];
globalThis.WaffleRules = {...R, drc: (doc, ...rest) => { given.push(doc.items); return R.drc(doc, ...rest); }};
const board = () => { const p = Waffle.project("Again"), doc = p.documents.find(d => d.kind === "pcb"); doc.outline = [[-60, -60], [90, -60], [90, 90], [-60, 90]]; return {p, doc, defs: new Map()}; };
const hint = p => ({project: p, outer: "o", pours: 0});
const open = ({p, doc, defs}, stored) => { const E = O.create(); E.update(doc, defs, rules, {...hint(p), from: null, to: 1, ids: null, items: null}); if (stored) { drain(E.buildStore()); assert.ok(E.store()); } return E; };
const commit = ({p, doc, defs}, E, id, item) => {
  const k = doc.items.findIndex(i => i.id === id); if (!item) doc.items.splice(k, 1); else if (k < 0) doc.items.push(item); else doc.items[k] = item;
  return E.update(doc, defs, rules, {...hint(p), from: E.at(), to: E.at() + 1, ids: new Set([id]), items: new Map(item ? [[id, item]] : [])});
};
const fact = v => JSON.stringify([v.type, v.what ?? "", v.id, v.otherId, v.actual, v.required, v.at, v.otherAt]);
// (Short-Circuit is not checked near an edit.)
const listed = list => list.filter(v => v.type !== "short").map(fact).sort();
const fresh = ({p, doc, defs}, E) => listed(R.drc(doc, defs, rules, {project: p, types: E.types(doc), limit: Infinity, checkMode: "online"}).violations);

function crowded(seed) {
  const r = rng(seed * 7919 + 13), b = board(), {doc, defs} = b, at = () => [r() * 30, r() * 20], id = k => k + Math.floor(r() * 1e9).toString(36), pick = a => a[Math.floor(r() * a.length)];
  defs.set("d", {id: "d", name: "d", pins: [], footprint: {pads: [-1, 1].map((x, n) => ({number: String(n + 1), x, y: 0, w: .8, h: .8, shape: "rect", layer: "Top", ...(n ? {maskExpansion: 3} : {})})),
    shapes: [{kind: "line", layer: "Silk", points: [[-2, -1], [2, -1], [2, 1], [-2, 1], [-2, -1]], width: .15}]}});
  for (let n = 0; n < 20; n++) { const [x, y] = at(), a = r() * Math.PI; doc.items.push({id: id("t"), kind: "track", layer: pick(["Top", "Bottom"]), net: "N" + n % 5, width: .2, points: [[x, y], [x + 5 * Math.cos(a), y + 5 * Math.sin(a)]]}); }
  for (let n = 0; n < 14; n++) { const [x, y] = at(); doc.items.push({id: id("l"), kind: "label", layer: pick(["Top", "Silk", "Silk"]), text: pick(["REV 3", "88"]), x, y, size: 1.2, net: ""}); }
  for (let n = 0; n < 8; n++) { const [x, y] = at(); doc.items.push({id: id("v"), kind: "via", layer: "Multi", net: "N" + n % 5, x, y, diameter: .6, drill: .3}); }
  for (let n = 0; n < 8; n++) { const [x, y] = at(); doc.items.push({id: id("p"), kind: "pad", layer: "Top", number: "1", net: "N" + n % 5, x, y, w: pick([.8, 7]), h: .8, shape: "rect", ...(r() < .5 ? {maskExpansion: pick([.4, 2, 6])} : {})}); }
  for (let n = 0; n < 3; n++) { const [x, y] = at(); doc.items.push({id: id("u"), kind: "part", def: "d", ref: "R" + n, x, y, angle: 0, layer: "Top", pinNets: {1: "N0", 2: "N1"}}); }
  return {...b, r};
}
let dropped = 0, marked = 0, kept = 0;
for (const seed of only || [1, 2, 3]) for (const stored of [false, true]) {
  const b = crowded(seed), {doc, r} = b, E = open(b, stored); let serial = 0;
  for (let n = 0; n < 60; n++) {
    const was = E.violations(), q = r(), it = doc.items[Math.floor(r() * doc.items.length)], far = r() < .3 ? 12 : .6, dx = (r() - .5) * far, dy = (r() - .5) * far;
    let id = it.id, now = it.points ? {...it, points: it.points.map(([x, y]) => [x + dx, y + dy])} : {...it, x: it.x + dx, y: it.y + dy};
    if (q < .5) {
      // Beside a mark.
      const v = was[Math.floor(r() * was.length)], at = r() < .5 && v.otherAt || v.at;
      id = "n" + (++serial); now = {id, kind: "pad", layer: "Top", number: "1", net: "N1", x: at[0] + (r() - .5) * 1.6, y: at[1] + (r() - .5) * 1.6, w: .3, h: .3, shape: "rect"};
    } else if (q < .6) now = null;
    else if (q < .7 && it.kind === "pad") now = {...it, maskExpansion: [.1, 3, 8][Math.floor(r() * 3)]};
    given = [];
    const preview = now && E.preview(doc, b.defs, rules, {items: [now]}, {project: b.p}), seen = given;
    given = [];
    const {violations, mode} = commit(b, E, id, now), name = "seed " + seed + (stored ? " with" : " without") + " the store, step " + n;
    assert.equal(mode, "incremental", name);
    for (const [how, list, sets] of [["online", violations, given], ...(preview ? [["preview", preview.violations, seen]] : [])]) {
      const still = new Set(list), here = new Set(sets.flat().map(i => i.id));
      for (const v of was) {
        const own = v.id === id || v.otherId === id;
        if (still.has(v)) { assert.ok(!own || v.type === "short", name + ": an edited object's finding is measured again, " + how); kept++; continue; }
        if (v.type === "short") continue;
        dropped++; if (!own) marked++;
        for (const x of [v.id, v.otherId]) assert.ok(own || x == null || here.has(x), name + ": " + how + " took off " + fact(v) + " and did not measure " + x);
      }
    }
    const want = fresh(b, E);
    assert.deepEqual(listed(violations), want, name + ": a fresh check's findings");
    if (preview) assert.deepEqual(listed(preview.violations), want, name + ": the preview's findings");
  }
}
assert.ok(dropped > 500 && marked > 50 && kept > 500, JSON.stringify({dropped, marked, kept}));
console.log("ok - every finding an update or a preview takes off is measured again in it (" + dropped + " taken off, " + marked + " of them by their mark; " + kept + " kept)");

// Beside the middle of a large pad whose edge an overlay line touches: too far from the line to look at it.
for (const w of [7, 40]) for (const stored of [false, true]) {
  const b = board(), by = {id: "by", kind: "pad", layer: "Top", net: "N", number: "9", x: 0, y: .5, w: .4, h: .4, shape: "rect"};
  b.doc.items.push({id: "line", kind: "graphic", layer: "Silk", width: .15, points: [[w / 2 + .1, -1], [w / 2 + .1, 1]]}, {id: "pad", kind: "pad", layer: "Top", net: "N", number: "1", x: 0, y: 0, w, h: 4, shape: "rect"});
  const E = open(b, stored), [v] = E.violations().filter(v => v.type === "silkToMask");
  assert.deepEqual([v.id, v.otherId, v.otherAt], ["line", "pad", [0, 0]]);
  const has = list => list.map(fact).includes(fact(v));
  assert.ok(has(E.preview(b.doc, b.defs, rules, {items: [by]}, {project: b.p}).violations), "the preview finds it again");
  assert.ok(has(commit(b, E, "by", by).violations), "and so does the edit");
}
console.log("ok - a finding marked at a pad's centre stays through an edit there");

// The objects such a finding names are measured with the edit, and no others that lie out of its sight.
{
  const b = board(), pad = (id, x) => ({id, kind: "pad", layer: "Top", number: "1", net: "N", x, y: 0, w: .4, h: .4, shape: "rect"});
  b.doc.items.push(pad("far", 40), pad("a", 1), pad("b", 1.5), pad("farther", 60), pad("last", 80));
  const at = [0, 0], away = [70, 0], finding = (id, otherId, more = {}) => ({type: "clearance", ruleId: "clearance-1", id, otherId, actual: 0, required: .2, at, otherAt: at, ...more});
  // (the last three: marked elsewhere, and of two checks that read whole nets and are not made here)
  const held = [finding("far", "a"), finding("a", "far"), finding("farther"), finding("a", "no object"), finding(undefined, undefined), finding("moved", "far", {at: away, otherAt: away}), finding("a", "b", {at: null}),
    finding("a", "last", {at: away, otherAt: away}), finding("a", "last", {type: "unrouted"}), finding("a", "last", {type: "diffPairsRouting"})];
  for (const [how, given1] of [["shown", {baseViolations: held}], ["waived", {baseViolations: [], waived: held}]]) {
    given = [];
    const res = O.preview(b.doc, b.defs, rules, {items: [pad("moved", 0)]}, {project: b.p, ...given1});
    assert.deepEqual(given.map(list => list.map(i => i.id)), [["far", "a", "b", "farther", "moved"]], how + ": in the board's order");
    assert.deepEqual(held.map(v => res.touches(v)), [...Array(7).fill(true), false, false, false], how);
  }
  console.log("ok - the objects of a finding marked beside an edit are measured with it, those of no other");
}

// A corner made by a track its finding does not name (pad and first track): that track edited, the pad out of sight.
const cornerRules = limits => { const list = R.migrate(R.defaults()); R.placeRule(list.list, R.make("smtToCorner", "Corner", {id: "corner", ...limits}), 1); return list; };
const corners = list => list.filter(v => v.type === "smtToCorner").map(v => [v.id, v.otherId, +v.actual.toFixed(3), ...v.at.map(x => +x.toFixed(3))].join(" "));
const track = (id, net, ...points) => ({id, kind: "track", layer: "Top", net, width: .2, points}), land = (id, net, x, y) => ({id, kind: "pad", layer: "Top", number: "1", net, x, y, w: 1, h: 1, shape: "rect"});
for (const stored of [false, true]) for (const [limits, way, was] of [
  [{min: 6}, [track("a", "A", [0, 0], [5.5, 0])], "a p 5 5.5 0"],
  [{min: .1, max: 5}, [track("a", "A", [0, 0], [10, 0]), track("m", "A", [10, 0], [20, 0])], "a p 19.5 20 0"]
]) {
  const end = +was.split(" ")[3], bend = track("c", "A", [end, 0], [end + 1, 3]);
  for (const [what, id, item, now] of [
    ["the bending track goes", "c", null, null],
    ["it goes straight on", "c", track("c", "A", [end, 0], [end + 9, 0]), null],
    ["a via comes beside the corner", "v", {id: "v", kind: "via", layer: "Multi", net: "Z", x: end, y: -1, diameter: .6, drill: .3}, was],
    // (the pad is a mark too: the rest of the way lies at the corner)
    ["a via comes beside the pad", "v", {id: "v", kind: "via", layer: "Multi", net: "Z", x: 0, y: -1.2, diameter: .6, drill: .3}, was],
    ...(way[1] ? [["the way there is made shorter", "m", track("m", "A", [10, 0], [18, 0]), null]] : [])
  ]) {
    const b = board(), own = cornerRules(limits), name = JSON.stringify(limits) + ", " + what + (stored ? ", with the store" : "");
    b.doc.items.push(land("p", "A", 0, 0), ...way, bend);
    const E = O.create(), h = {...hint(b.p)};
    E.update(b.doc, b.defs, own, {...h, from: null, to: 1, ids: null, items: null}); if (stored) { drain(E.buildStore()); assert.ok(E.store()); }
    assert.deepEqual(corners(E.violations()), [was], name);
    if (item) assert.deepEqual(corners(E.preview(b.doc, b.defs, own, {items: [item]}, {project: b.p}).violations), now ? [now] : [], name + ": the preview");
    const k = b.doc.items.findIndex(i => i.id === id); if (!item) b.doc.items.splice(k, 1); else if (k < 0) b.doc.items.push(item); else b.doc.items[k] = item;
    const r = E.update(b.doc, b.defs, own, {...h, from: 1, to: 2, ids: new Set([id]), items: new Map(item ? [[id, item]] : [])});
    assert.equal(r.mode, "incremental", name);
    assert.deepEqual(corners(r.violations), now ? [now] : [], name);
    assert.deepEqual(corners(R.drc(b.doc, b.defs, own, {project: b.p, types: ["smtToCorner"], limit: Infinity, checkMode: "online"}).violations), now ? [now] : [], name + ": a fresh check");
  }
}
// A large edit is checked in parts. The first finds the corner (its first track is edited), the last lies beside it and
// out of the pad's sight.
{
  const b = board(), own = cornerRules({min: .1, max: 5}), E = O.create(), h = hint(b.p), first = track("a", "Z", [0, 0], [70, 0]);
  const vias = Array.from({length: 530}, (_, k) => ({id: "v" + k, kind: "via", layer: "Multi", net: "V", x: k < 240 ? -55 + k * .1 : 62 + (k - 240) * .08, y: 1.2, diameter: .5, drill: .25}));
  b.doc.items.push(land("p", "A", 0, 0), first, track("c", "A", [70, 0], [71, -3]), ...vias);
  E.update(b.doc, b.defs, own, {...h, from: null, to: 1, ids: null, items: null});
  assert.deepEqual(corners(E.violations()), []);
  b.doc.items = b.doc.items.map(i => i.kind === "via" ? {...i, y: 1.21} : i.id === "a" ? {...i, net: "A"} : i);
  const now = b.doc.items.filter(i => i.kind === "via" || i.id === "a"); given = [];
  assert.equal(E.update(b.doc, b.defs, own, {...h, from: 1, to: 2, ids: new Set(now.map(i => i.id)), items: new Map(now.map(i => [i.id, i]))}).mode, "incremental");
  const parts = given.filter(list => list.length < b.doc.items.length);
  assert.deepEqual([parts.length, corners(E.violations())], [3, ["a p 69.5 70 0"]]);
}
// A preview without the engine makes one index of the board's boxes, and hands it over for the next.
{
  const b = board(), own = cornerRules({min: 6}), made = [];
  b.doc.items.push(land("p", "A", 0, 0), track("a", "A", [0, 0], [5.5, 0]), track("c", "A", [5.5, 0], [6.5, 3]));
  const listed = R.drc(b.doc, b.defs, own, {project: b.p, types: ["smtToCorner"], checkMode: "online"}).violations;
  const res = O.preview(b.doc, b.defs, own, {items: [track("c", "A", [5.5, 0], [6.5, 2])]}, {project: b.p, baseViolations: listed, boxIndexSink: index => made.push(index)});
  assert.deepEqual([corners(res.violations), made.length, made[0].doc === b.doc], [["a p 5 5.5 0"], 1, true]);
}
console.log("ok - a corner is measured again when the track that makes it is edited");

// Edits of objects a finding beside them does not name, with every check on whose findings such an object can make or
// unmake: a corner (including multi-track chains), a teardrop (including stale teardrops deleted with the store on),
// a slot in a creepage path, a stub, a stack of microvias, a neck, a return path via, and a summed parallel run.
// What the update lists is what a fresh check finds, with zero exemptions.
{
  for (const m of ["teardrops", "creepage", "via-stubs", "parallel-segment", "via-fence"]) require(appFile(m + ".js"));
  const own = R.migrate(R.defaults()), limits = {smtToCorner: {min: 2, max: 2}, solderMaskSliver: {min: .25}, viaStub: {max: .1}, zClearance: {gap: .4}, smtNeckDown: {minPercent: 50, maxPercent: 80}, hdiVias: {maxStacked: 1, minStagger: .6}, boardOutlineClearance: {gap: .5}, returnPathVia: {distance: 1}, parallelSegment: {gap: .25, limit: 5, accumulate: true}};
  for (const t of R.checkedTypes) if (!O.NET_WIDE.has(t) && !["short", "polygonConnect", "viasUnderSmd"].includes(t) && !own.list.some(r => r.type === t)) R.placeRule(own.list, R.make(t, t, {id: "x-" + t, ...limits[t]}), 1);
  const say = v => fact(v.type === "sameNetClearance" ? {...v, at: null, otherAt: null} : v) + (v.detail || ""), tally = {steps: 0, changed: 0, lost: 0, corners: 0, rpv: 0, par: 0};
  for (const seed of only || [1, 2, 3, 4]) for (const stored of [true, false]) {
    const r = rng(seed * 77 + 5), b = board(), {p, doc, defs} = b; let serial = 0;
    doc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
    p.signals = {version: 1, signals: [], tags: [{name: "HV", params: {voltage: 400}}], nets: {HV: {tags: ["HV"]}}}; WaffleSignals.attach(p);
    const add = o => { o.id = o.kind[0] + serial++; doc.items.push(o); return o; }, line = (net, layer, ...points) => add({kind: "track", net, layer, width: .2, points});
    const via = (net, x, y, more) => add({kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: .3, ...more}), padAt = (net, x, y, w, h, more) => add({kind: "pad", layer: "Top", number: "1", net, x, y, w, h, shape: "rect", ...more});
    ["corner", "tear", "creep", "stub", "stack", "neck", "corner", "hole", "corner", "same", "acute", "over", "rpv", "par"].forEach((kind, n) => {
      const x = n % 4 * 12 + 2 + r() * .3, y = Math.floor(n / 4) * 9 + 2 + r() * .3, net = "S" + n;
      if (kind === "corner") { const l = 2 + r() * 5; padAt(net, x, y, .9, .9); line(net, "Top", [x, y], [x + 1, y]); line(net, "Top", [x + 1, y], [x + 1 + l, y]); line(net, "Top", [x + 1 + l, y], [x + 2 + l, y + 1.5]); }
      if (kind === "tear") { via(net, x, y, {diameter: .9}); line(net, "Top", [x, y], [x + 4, y]); line(net, "Top", [x + 4, y], [x + 6, y + 2]); }
      if (kind === "creep") { padAt("HV", x, y, 1, 1); padAt("GND", x + 4.2 + r(), y, 1, 1); padAt("", x + 2.4, y, 1, 4, {layer: "Multi", number: "", drill: 1, slotLength: 4, slotAngle: 90, plated: false}); }
      if (kind === "stub") { via(net, x, y); line(net, "Top", [x - 2, y], [x, y]); line(net, "Inner 1", [x, y], [x + 3, y]); line(net, "Bottom", [x, y], [x, y + 3]); }
      if (kind === "stack") for (const [fromLayer, toLayer] of [["Top", "Inner 1"], ["Inner 1", "Inner 2"], ["Inner 2", "Bottom"]]) via(net, x, y, {fromLayer, toLayer, microvia: true, diameter: .35, drill: .12});
      if (kind === "neck") { padAt(net, x, y, 2, .4); line(net, "Top", [x, y], [x + 4, y]).width = .35; line(net, "Top", [x + 4, y], [x + 4, y + 3]).width = .35; }
      if (kind === "hole") { via(net, x, y); via(net + "b", x + .4, y); via(net + "c", x + .2, y + .4); }
      if (kind === "same") { line(net, "Top", [x, y], [x + 3, y]); line(net, "Top", [x, y + .3], [x + 3, y + .3]); line(net, "Top", [x + 3, y], [x + 3.4, y + .15]); line(net, "Top", [x + 3.4, y + .15], [x + 3, y + .3]); }
      if (kind === "acute") { line(net, "Top", [x, y], [x + 3, y]); line(net, "Top", [x, y], [x + 3, y + 1]); line(net, "Top", [x + 1.5, y], [x + 1.5, y + 3]); }
      if (kind === "over") { line(net, "Top", [x, y], [x + 4, y]); line(net + "b", "Inner 1", [x, y + .1], [x + 4, y + .1]); line(net + "c", "Inner 2", [x + 1, y - 2], [x + 1, y + 2]); }
      if (kind === "rpv") { via(net, x, y); line(net, "Top", [x - 2, y], [x, y]); line(net, "Bottom", [x, y], [x + 2, y]); via("GND", x + 4.5, y); }
      if (kind === "par") for (const dx of [0, 5, 10]) { line(net, "Top", [x + dx, y], [x + dx + 2.5, y]); line(net + "b", "Top", [x + dx, y + .4], [x + dx + 2.5, y + .4]); }
    });
    WaffleTeardrops.apply(doc, WaffleTeardrops.plan(doc, defs, {})); for (const i of doc.items) i.id ??= "drop" + serial++;
    const E = O.create(), h = hint(p); let at = 1;
    const start = () => { E.reset(); E.update(doc, defs, own, {...h, from: null, to: at, ids: null, items: null}); if (stored) drain(E.buildStore()); };
    start();
    const types = E.types(doc).filter(t => t !== "short" && t !== "polygonConnect"), found = () => R.drc(doc, defs, own, {project: p, types, limit: Infinity, checkMode: "online"}).violations, past = [];
    let now = found();
    for (let step = 0; step < 60; step++) {
      const v = now[Math.floor(r() * now.length)], [x, y] = r() < .5 && v.otherAt || v.at, near = doc.items.filter(i => { const e = E.extents().get(i.id); return i.id !== v.id && i.id !== v.otherId && e && e[0] < x + 3 && e[2] > x - 3 && e[1] < y + 3 && e[3] > y - 3; });
      let id, item = null;
      if (past.length && r() < .25) [id, item] = past.pop();
      else if (near.length && r() < .85) {
        const it = near[Math.floor(r() * near.length)], q = r(), far = r() < .5 ? .2 : 3, dx = (r() - .5) * far, dy = (r() - .5) * far;
        id = it.id; past.push([id, it]);
        if (q < .3) item = null;
        else if (q < .6 || !it.points) item = it.points ? {...it, points: it.points.map(([x, y]) => [x + dx, y + dy])} : {...it, x: it.x + dx, y: it.y + dy};
        else item = q < .7 ? {...it, net: it.net + "z"} : {...it, points: [it.points[0], [it.points[1][0] + dx, it.points[1][1] + dy], ...it.points.slice(2)]};
      } else { id = "new" + serial++; past.push([id, null]); item = r() < .5 ? {id, kind: "via", layer: "Multi", net: "GND", x: x + r() - .5, y: y + r() - .5, diameter: .5, drill: .25} : {id, kind: "track", layer: "Top", net: v.net || "S1", width: .2, points: [[x, y], [x + r() - .5, y + r() - .5]]}; }
      const k = doc.items.findIndex(i => i.id === id); if (!item) { if (k >= 0) doc.items.splice(k, 1); } else if (k < 0) doc.items.push(item); else doc.items[k] = item;
      const got = E.update(doc, defs, own, {...h, from: at, to: ++at, ids: new Set([id]), items: new Map(item ? [[id, item]] : [])}), was = new Set(now.map(say)); now = found();
      const allListed = got.violations.filter(v => types.includes(v.type)), allWant = now.filter(v => types.includes(v.type));
      const has = new Set(allListed.map(say)), due = new Set(allWant.map(say)), name = "seed " + seed + (stored ? " with" : " without") + " the store, step " + step;
      assert.deepEqual(allListed.map(say).filter(v => !due.has(v)), [], name + ": listed and not so");
      assert.equal(allListed.length, has.size, name + ": none twice");
      const lost = allWant.filter(v => !has.has(say(v)));
      assert.deepEqual(lost.map(say), [], name + ": not listed");
      tally.steps++; tally.lost += lost.length; tally.changed += [...due].filter(v => !was.has(v)).length + [...was].filter(v => !due.has(v)).length;
      tally.corners += allWant.filter(v => v.type === "smtToCorner").length;
      tally.rpv += allWant.filter(v => v.type === "returnPathVia").length;
      tally.par += allWant.filter(v => v.type === "parallelSegment").length;
    }
  }
  assert.ok(only || tally.changed > 500 && tally.corners > 500 && tally.rpv > 100 && tally.par > 100 && tally.lost === 0, JSON.stringify(tally));
  console.log("ok - edits of objects that a finding does not name: " + JSON.stringify(tally));
}

// One pad with a wide opening costs an edit elsewhere nothing, and an edit of it what lies within the opening.
{
  const grid = expansion => {
    const b = board(); b.doc.items.push({id: "wide", kind: "pad", layer: "Top", number: "1", net: "W", x: 30, y: 30, w: 1, h: 1, shape: "rect", ...(expansion ? {maskExpansion: expansion} : {})});
    for (let k = 0; k < 1600; k++) { const x = (k % 40) * 1.5, y = Math.floor(k / 40) * 1.5; b.doc.items.push(k % 2 ? {id: "s" + k, kind: "graphic", layer: "Silk", width: .12, points: [[x, y], [x + .8, y]]} : {id: "v" + k, kind: "via", layer: "Multi", net: "N" + k % 40, x, y, diameter: .5, drill: .25}); }
    return b;
  };
  const counted = (b, E, id) => { const it = b.doc.items.find(i => i.id === id), now = {...it, x: it.x + .01}; given = []; E.preview(b.doc, b.defs, rules, {items: [now]}, {project: b.p}); const drag = given[0].length; return [commit(b, E, id, now).checked, drag]; };
  const plain = grid(0), P = open(plain, true), reach = O.reachOf(rules);
  for (const expansion of [.6, 2, 10]) {
    const b = grid(expansion), E = open(b, true);
    for (const id of ["v0", "v78", "v1238"]) assert.deepEqual(counted(b, E, id), counted(plain, P, id), "an edit far from a pad with a " + expansion + " mm opening");
    // Beside it: the pad as well as what lies near.
    const near = b.doc.items.find(i => i.kind === "via" && Math.abs(i.x - 30 - expansion) <= 1.5 && i.y === 30).id;
    assert.ok(counted(b, E, near)[0] <= counted(plain, P, near)[0] + 1);
    // It finds what any edit finds beside its object, measured from the edge of the opening. (A preview takes the
    // object by its land's diagonal, a little more.)
    const within = more => { const room = .5 + expansion + 2 * reach + more; return b.doc.items.filter(i => { const [x0, y0, x1, y1] = E.extents().get(i.id); return x1 > 30 - room && x0 < 30.01 + room && y1 > 30 - room && y0 < 30 + room; }).length; };
    const inside = within(0), more = within(.25), [edited, dragged] = counted(b, E, "wide");
    assert.equal(edited, inside, expansion + " mm: an edit of the pad"); assert.ok(dragged >= inside && dragged <= more, expansion + " mm: a drag of it, " + dragged + " of " + inside + " to " + more);
    // It goes: nothing looks for it any more.
    commit(b, E, "wide", null); const without = counted(b, E, near);
    assert.ok(without[0] < counted(plain, P, near)[0] + 1);
  }
  // What an edit costs: 19.4 objects on average.
  const spread = plain.doc.items.filter((i, k) => k % 80 === 2).map(i => counted(plain, P, i.id));
  assert.deepEqual([0, 1].map(k => spread.reduce((n, c) => n + c[k], 0)), [388, 388], "objects checked by " + spread.length + " edits, and by their previews");
  console.log("ok - a wide mask opening is looked for where it lies, and only there");
}

// A pad whose hole left it no copper opens the mask like any other: moved beside overlay text, it is measured against it.
for (const stored of [false, true]) {
  const b = board(), pad = {id: "pad", kind: "pad", layer: "Multi", net: "", number: "1", x: 10, y: 0, w: 2, h: 2, drill: 2, plotLand: true, shape: "round"}, near = {...pad, x: 1.4};
  b.doc.items.push({id: "line", kind: "graphic", layer: "Silk", width: .15, points: [[0, -1], [0, 1]]}, {id: "text", kind: "label", layer: "Silk", text: "I", x: .3, y: -.6, size: 1.2, net: ""}, pad);
  const E = open(b, stored), silk = list => list.filter(v => v.type === "silkToMask").map(fact).sort();
  assert.deepEqual(silk(E.violations()), []);
  const {violations, mode} = commit(b, E, "pad", near), want = silk(R.drc(b.doc, b.defs, rules, {project: b.p, types: ["silkToMask"], limit: Infinity}).violations);
  assert.equal(mode, "incremental"); assert.ok(want.length, "the text is too near the opening");
  assert.deepEqual(silk(violations), want);
}
console.log("ok - a pad without copper is measured against the overlay it is moved to");

// Issue #799 deterministic regressions: SMD To Corner chains, accumulated Parallel Segment, Return Path Vias,
// deleted stale teardrop & keep-out with certificate store (including end-to-end WaffleDRCWorker.check),
// drag preview with clearance-matrix hole cells, and unresolved rich text outline lazy-load guard.
{
  const viaAt = (id, net, x, y) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: .3});
  const showOf = (list, type) => list.filter(v => v.type === type).map(fact).sort();
  const editDoc = (doc, id, item) => {
    const k = doc.items.findIndex(i => i.id === id);
    if (!item) { if (k >= 0) doc.items.splice(k, 1); } else if (k < 0) doc.items.push(item); else doc.items[k] = item;
  };
  const checkStep = (b, own, E, id, item, type, label) => {
    const pv = item && E.preview(b.doc, b.defs, own, {items: [item]}, {project: b.p});
    editDoc(b.doc, id, item);
    const r = E.update(b.doc, b.defs, own, {...hint(b.p), from: E.at(), to: E.at() + 1, ids: new Set([id]), items: new Map(item ? [[id, item]] : [])});
    assert.equal(r.mode, "incremental", label + ": incremental");
    const want = showOf(R.drc(b.doc, b.defs, own, {project: b.p, types: E.types(b.doc), limit: Infinity, checkMode: "online"}).violations, type);
    assert.deepEqual(showOf(r.violations, type), want, label + ": online matches fresh");
    if (pv) assert.deepEqual(showOf(pv.violations, type), want, label + ": preview matches fresh");
    return want;
  };

  // Item 1: SMD To Corner — 4-track chain, middle-track edits, and multi-pad part isolation.
  for (const stored of [false, true]) {
    const b = board(), own = cornerRules({min: 40});
    b.doc.items.push(land("p", "A", 0, 0), track("a", "A", [0, 0], [10, 0]), track("m", "A", [10, 0], [20, 0]), track("n", "A", [20, 0], [30, 0]), track("c", "A", [30, 0], [31, 3]));
    const E = O.create();
    E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    if (stored) { drain(E.buildStore()); assert.ok(E.store()); }
    assert.equal(showOf(E.violations(), "smtToCorner").length, 1);
    // Placing a via beside the pad keeps the 4-track chain finding.
    assert.equal(checkStep(b, own, E, "v", viaAt("v", "Z", 0, -1.2), "smtToCorner", "smtToCorner via beside pad").length, 1);
    // Bending middle track m updates the corner distance.
    assert.deepEqual(corners(E.update(b.doc, b.defs, own, {...hint(b.p), from: E.at(), to: E.at(), ids: new Set(), items: new Map()}).violations), ["a p 29.5 30 0"]);
    checkStep(b, own, E, "m", track("m", "A", [10, 0], [11, 4]), "smtToCorner", "smtToCorner bend middle track");
    assert.deepEqual(corners(E.violations()), ["a p 9.5 10 0"]);
    // Deleting middle track m breaks the chain and clears the finding.
    assert.equal(checkStep(b, own, E, "m", null, "smtToCorner", "smtToCorner delete middle track").length, 0);
  }
  // Multi-pad part: editing a track on net A preserves net B's smtToCorner finding.
  {
    const b = board(), own = cornerRules({min: 40});
    b.defs.set("u2", {id: "u2", name: "u2", pins: [], footprint: {pads: [
      {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
      {number: "2", x: 0, y: 5, w: 1, h: 1, shape: "rect", layer: "Top"}
    ], shapes: []}});
    b.doc.items.push({id: "u", kind: "part", def: "u2", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}},
      track("a1", "A", [0, 0], [10, 0]), track("a2", "A", [10, 0], [11, 2]),
      track("b1", "B", [0, 5], [10, 5]), track("b2", "B", [10, 5], [11, 7]));
    const E = O.create();
    E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    assert.equal(showOf(E.violations(), "smtToCorner").length, 2);
    assert.equal(checkStep(b, own, E, "a2", null, "smtToCorner", "smtToCorner multi-pad part").length, 1);
  }
  // Two exits on one pad (and two same-net pads on one part) whose combined chains exceed 18 hops: Phase 2 BFS uses its own visited set.
  for (const multiPad of [false, true]) {
    const b = board(), own = cornerRules({min: 40});
    if (multiPad) {
      b.defs.set("u2s", {id: "u2s", name: "u2s", pins: [], footprint: {pads: [
        {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "2", x: 0, y: 4, w: 1, h: 1, shape: "rect", layer: "Top"}
      ], shapes: []}});
      b.doc.items.push({id: "u", kind: "part", def: "u2s", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {1: "A", 2: "A"}});
    } else b.doc.items.push(land("p", "A", 0, 0));
    const y2 = multiPad ? 4 : 0;
    for (let k = 0; k < 16; k++) b.doc.items.push(track("e" + k, "A", [k, 0], [k + 1, 0]));
    b.doc.items.push(track("e16", "A", [16, 0], [17, 2]));
    b.doc.items.push(track("w0", "A", [0, y2], [-2, y2]), track("w1", "A", [-2, y2], [-4, y2]), track("w2", "A", [-4, y2], [-5, y2 + 2]));
    const E = O.create();
    E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    assert.equal(showOf(E.violations(), "smtToCorner").length, 2, "initial 2 exits (multiPad=" + multiPad + ")");
    assert.equal(checkStep(b, own, E, "e16", track("e16", "A", [16, 0], [17, 3]), "smtToCorner", "smtToCorner >18 combined hops (multiPad=" + multiPad + ")").length, 2);
  }

  // Items 2 & 4: Accumulated parallelSegment (accumulate: true).
  for (const stored of [false, true]) {
    const mkPar = limit => { const o = R.migrate(R.defaults()); R.placeRule(o.list, R.make("parallelSegment", "Par", {id: "par", gap: .25, limit, accumulate: true}), 1); return o; };
    // Item 2: via placed beside first run keeps the 9 mm summed finding.
    const b1 = board(), own1 = mkPar(5);
    b1.doc.items.push(...[0, 20, 40].flatMap((x, n) => [track("a" + n, "A", [x, 0], [x + 3, 0]), track("b" + n, "B", [x, .4], [x + 3, .4])]));
    const E1 = O.create(); E1.update(b1.doc, b1.defs, own1, {...hint(b1.p), from: null, to: 1, ids: null, items: null});
    if (stored) { drain(E1.buildStore()); assert.ok(E1.store()); }
    assert.equal(checkStep(b1, own1, E1, "v", viaAt("v", "Z", 1.5, -1.2), "parallelSegment", "parallelSegment via beside run 1").length, 1);
    assert.equal(E1.violations().find(v => v.type === "parallelSegment").actual, 9);
    // Item 4: deleting the last of three runs drops summed length 9 -> 6 <= 8 and removes finding.
    const b2 = board(), own2 = mkPar(8);
    b2.doc.items.push(track("c0", "C", [20, .8], [23, .8]), ...[0, 20, 40].flatMap((x, n) => [track("a" + n, "A", [x, 0], [x + 3, 0]), track("b" + n, "B", [x, .4], [x + 3, .4])]));
    const E2 = O.create(); E2.update(b2.doc, b2.defs, own2, {...hint(b2.p), from: null, to: 1, ids: null, items: null});
    if (stored) { drain(E2.buildStore()); assert.ok(E2.store()); }
    assert.equal(showOf(E2.violations(), "parallelSegment").length, 1);
    assert.equal(checkStep(b2, own2, E2, "a2", null, "parallelSegment", "parallelSegment delete 3rd run").length, 0);
    // Omitted track width (defaults to 0.15 mm in parallel-segment.js) at centerline separation 0.39 (edge gap 0.24 <= 0.25).
    const b3 = board(), own3 = mkPar(5);
    const bare = (id, net, pts) => ({id, kind: "track", layer: "Top", net, points: pts});
    b3.doc.items.push(...[0, 20, 40].flatMap((x, n) => [bare("a" + n, "A", [[x, 0], [x + 3, 0]]), bare("b" + n, "B", [[x, .39], [x + 3, .39]])]));
    const E3 = O.create(); E3.update(b3.doc, b3.defs, own3, {...hint(b3.p), from: null, to: 1, ids: null, items: null});
    if (stored) { drain(E3.buildStore()); assert.ok(E3.store()); }
    assert.equal(checkStep(b3, own3, E3, "a0", bare("a0", "A", [[0, 0], [3.1, 0]]), "parallelSegment", "parallelSegment omitted width").length, 1);
  }

  // Items 3 & 5: returnPathVia (extended +5 mm search radius, moving/deleting/adding return via & previewTentative).
  for (const stored of [false, true]) {
    const b = board(), own = R.migrate(R.defaults());
    R.placeRule(own.list, R.make("returnPathVia", "RPV", {id: "rpv", distance: 1}), 1);
    b.doc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
    b.doc.items.push(viaAt("sig", "S1", 0, 0), track("t1", "S1", [-3, 0], [0, 0]), {id: "t2", kind: "track", layer: "Bottom", net: "S1", width: .2, points: [[0, 0], [3, 0]]}, viaAt("gnd", "GND", 5.5, 0));
    const E = O.create(); E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    if (stored) { drain(E.buildStore()); assert.ok(E.store()); }
    assert.equal(E.violations().find(v => v.type === "returnPathVia").actual, 5.5);
    // Item 3: placing a via beside sig keeps exact 5.5 (not Infinity).
    checkStep(b, own, E, "v2", viaAt("v2", "S2", 0, -1.2), "returnPathVia", "returnPathVia via beside sig");
    assert.equal(E.violations().find(v => v.type === "returnPathVia").actual, 5.5);
    // Item 5: moving return via from 5.5 -> 4 updates finding to 4.
    checkStep(b, own, E, "gnd", viaAt("gnd", "GND", 4, 0), "returnPathVia", "returnPathVia move return via 5.5 -> 4");
    assert.equal(E.violations().find(v => v.type === "returnPathVia").actual, 4);
    // previewTentative dragging signal via sees return via at 4 mm (within distance + 5).
    const tent = O.previewTentative(b.doc, b.defs, own, ["sig"], {project: b.p, next: {rows: [viaAt("sig", "S1", 0, .05)], removed: []}});
    assert.equal(tent.violations.find(v => v.type === "returnPathVia")?.actual, +Math.hypot(4, .05).toFixed(6));
    // Deleting return via (while a distant GND pad keeps GND on the board) updates finding to Infinity incrementally.
    checkStep(b, own, E, "gndFar", land("gndFar", "GND", 50, 50), "returnPathVia", "returnPathVia add far GND pad");
    checkStep(b, own, E, "gnd", null, "returnPathVia", "returnPathVia delete ref via");
    assert.equal(E.violations().find(v => v.type === "returnPathVia").actual, Infinity);
    // Adding return via within distance fixes the violation incrementally.
    checkStep(b, own, E, "gnd", viaAt("gnd", "GND", .8, 0), "returnPathVia", "returnPathVia add close ref via");
    assert.equal(showOf(E.violations(), "returnPathVia").length, 0);
  }

  // Item 6: Deleted stale teardrop and deleted keep-out with certificate store active.
  for (const [label, what, items, delId] of [
    ["stale teardrop", "Stale teardrop", [viaAt("v1", "A", 0, 0), {id: "d", kind: "graphic", layer: "Top", net: "A", teardrop: true, teardropTrack: "gone", teardropAnchor: "v1", fill: true, points: [[0, .3], [2, .1], [2, -.1], [0, -.3]]}], "d"],
    ["keep-out", "Keep-out", [track("t1", "A", [0, 0], [8, 0]), {id: "ko", kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[4, -2], [4, 2]]}], "ko"]
  ]) {
    const b = board(), own = R.migrate(R.defaults());
    b.doc.items.push(...items);
    const E = O.create(); E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    drain(E.buildStore()); assert.ok(E.store(), label + ": cert store active");
    assert.ok(E.violations().some(v => v.type === "clearance" && v.what === what), label + ": initial finding");
    assert.equal(checkStep(b, own, E, delId, null, "clearance", "deleted " + label + " with store").length, 0);
  }

  // Item 7: Drag preview with hole cells in Clearance matrix does not duplicate old positions.
  {
    const b = board(), own = R.migrate(R.defaults());
    own.list.find(r => r.type === "clearance").objects = {"via-hole": .4, "track-hole": .4};
    b.doc.items.push(viaAt("v1", "A", 0, 0), track("t1", "B", [.5, -2], [.5, 2]), track("t2", "B", [10.5, -2], [10.5, 2]));
    const E = O.create(); E.update(b.doc, b.defs, own, {...hint(b.p), from: null, to: 1, ids: null, items: null});
    const moved = viaAt("v1", "A", 10, 0);
    const pv = E.preview(b.doc, b.defs, own, {items: [moved]}, {project: b.p});
    const holeHits = list => list.filter(v => v.type === "clearance" && v.what === "Hole clearance").map(v => [v.id, v.otherId].sort().join("-"));
    assert.deepEqual(holeHits(pv.violations), ["t2-v1"], "E.preview hole-cell clearance reports only new position");
    assert.ok(!pv.violations.some(v => v.id === "t1" || v.otherId === "t1"), "E.preview clears old-position findings");
    const tent = O.previewTentative(b.doc, b.defs, own, ["v1"], {project: b.p, next: {rows: [moved], removed: []}});
    assert.deepEqual(holeHits(tent.violations), ["t2-v1"], "previewTentative hole-cell clearance reports only new position");
    assert.ok(!tent.violations.some(v => v.id === "t1" || v.otherId === "t1"), "previewTentative clears old-position findings");
  }
  console.log("ok - issue #799 deterministic regressions (items 1-7)");
}

// End-to-end WaffleDRCWorker.check (Item 6) & WaffleDRCView rich text lazy-load guard (Item 8).
require("../support/async-suite.cjs")(async () => {
  for (const m of ["problem-marks", "drc-fixes", "drc-worker", "drc-markers", "drc-view"]) require(appFile(m + ".js"));
  require("../support/follow.cjs").page({runs: true});
  const viaAt = (id, net, x, y) => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: .3});
  const req = seq => ({operation: "online", preferences: {}, version: {seq, library: 1, pours: 0, floor: 0}, outer: "o", from: seq > 1 ? seq - 1 : null});
  for (const [label, items, delId] of [
    ["worker keep-out", [track("t1", "A", [0, 0], [8, 0]), {id: "ko", kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[4, -2], [4, 2]]}], "ko"],
    ["worker stale teardrop", [viaAt("v1", "A", 0, 0), {id: "d", kind: "graphic", layer: "Top", net: "A", teardrop: true, teardropTrack: "gone", teardropAnchor: "v1", fill: true, points: [[0, .3], [2, .1], [2, -.1], [0, -.3]]}], "d"]
  ]) {
    const b = board(); b.doc.items.push(...items);
    const r1 = await WaffleDRCWorker.check(b.p, b.doc, b.defs, req(1), {ids: null, items: null});
    assert.equal(r1.wantsStore, true, label + ": wantsStore");
    assert.ok(r1.violations.some(v => v.type === "clearance"), label + ": initial violation");
    await WaffleDRCWorker.check(b.p, b.doc, b.defs, {...req(1), operation: "certificates"}, {});
    b.doc.items.splice(b.doc.items.findIndex(i => i.id === delId), 1);
    const r2 = await WaffleDRCWorker.check(b.p, b.doc, b.defs, req(2), {ids: new Set([delId]), items: new Map()});
    assert.equal(r2.mode, "incremental", label + ": incremental after cert store");
    assert.deepEqual(r2.violations.filter(v => v.type === "clearance"), [], label + ": deleted finding cleared");
    WaffleDRCWorker.forget(b.doc);
  }
  // Item 8: previewDrag requests WafflePCBTextRich for both top-level and footprint copper rich text, and refreshes once loaded.
  const prevRich = globalThis.WafflePCBTextRich, prevLazy = globalThis.WaffleLazy;
  try {
    for (const [label, setup] of [
      ["top-level barcode label", b => { b.doc.items.push({id: "lbl", kind: "label", layer: "Top", text: "CODE", font: "barcode", barcode: {type: "code128", module: .3, quiet: 1}, x: 0, y: 0, size: 3, net: "A"}); }],
      ["footprint copper barcode text", b => {
        b.defs.set("fp_bc", {id: "fp_bc", name: "fp_bc", pins: [], footprint: {pads: [], shapes: [{kind: "text", layer: "Top", text: "CODE", font: "barcode", barcode: {type: "code128", module: .3, quiet: 1}, x: 0, y: 0, size: 3}]}});
        b.doc.items.push({id: "u1", kind: "part", def: "fp_bc", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}});
      }]
    ]) {
      const b = board(), t1 = track("t1", "B", [0, 4], [10, 4]);
      setup(b); b.doc.items.push(t1);
      delete globalThis.WafflePCBTextRich;
      let resolveRich, needed = [];
      globalThis.WaffleLazy = {need(name) { needed.push(name); return new Promise(r => { resolveRich = () => { const f = appFile("pcb-text-rich.js"); delete require.cache[require.resolve(f)]; require(f); r(); }; }); }};
      const host = {project: () => b.p, doc: () => b.doc, docById: id => id === b.doc.id ? b.doc : null, panes: () => [], defs: () => b.defs,
        units: () => "mm", revision: () => 1, selection: () => new Set(["t1"]), highlight: () => "", drag: () => ({kind: "move", item: t1}),
        dragPreview: () => null, info: () => {}, invalidate: () => {}, invalidateDocument: () => {}, on: () => () => {},
        registerAction: () => {}, addRenderer: () => () => {}, hasBoardArtwork: () => true};
      WaffleDRCView.attach(host); WaffleDRCView.setEnabled(true);
      const first = WaffleDRCView.previewDrag({doc: b.doc, drag: {kind: "move", item: t1}, items: [t1], render: false});
      assert.equal(first, null, label + ": preview waits for WafflePCBTextRich");
      assert.deepEqual(needed, ["WafflePCBTextRich"], label + ": requested WafflePCBTextRich");
      resolveRich(); await Promise.resolve();
      const after = WaffleDRCView.previewDrag({doc: b.doc, drag: {kind: "move", item: t1}, items: [t1], render: false});
      assert.equal(after.mode, "preview", label + ": preview runs once WafflePCBTextRich is loaded");
    }
  } finally {
    if (prevRich !== undefined) globalThis.WafflePCBTextRich = prevRich; else delete globalThis.WafflePCBTextRich;
    if (prevLazy !== undefined) globalThis.WaffleLazy = prevLazy; else delete globalThis.WaffleLazy;
  }
  console.log("ok - issue #799 worker cert-store invalidation (item 6) & rich text preview guard (item 8)");
});
