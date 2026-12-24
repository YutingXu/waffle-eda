"use strict";
// What an online check takes off its list is what it measures again (app/packages/drc/drc-online.js
// evaluateLocalRegion). A finding is marked at a place that may lie far from its objects (midway to a pad with a
// wide mask opening, at the centre of a large land): an edit beside the mark, that touches neither object, keeps it.
// So no edit looks farther for the sake of one wide opening elsewhere: counted here in objects checked, not in time.
// Run: node tests/checks/drc-measured-again.cjs [seed]
const assert = require("node:assert/strict"), root = require("node:path").resolve(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
const {appFile} = require(root + "/tests/support/app-source-paths.cjs");
for (const m of ["nav-common", "spatial", "kernel/geometry/mask-openings", "drc-pours", "drc-certs", "drc-online", "checks"]) {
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
  assert.ok(E.preview(b.doc, b.defs, rules, {items: [by]}, {project: b.p}).violations.includes(v), "the preview keeps it");
  assert.ok(commit(b, E, "by", by).violations.includes(v), "and so does the edit");
}
console.log("ok - a finding marked at a pad's centre stays through an edit there");

// Whichever of its objects lies out of the edit's sight; one that names no object, or none of the board's, is
// measured with whatever lies near its mark.
{
  const b = board(), pad = (id, x) => ({id, kind: "pad", layer: "Top", number: "1", net: "N", x, y: 0, w: .4, h: .4, shape: "rect"});
  b.doc.items.push(pad("a", 1), pad("b", 1.5), pad("far", 40));
  const at = [0, 0], finding = (id, otherId) => ({type: "clearance", ruleId: "clearance-1", id, otherId, actual: 0, required: .2, at, otherAt: at});
  const held = [["far", "a"], ["a", "far"], ["far", undefined], ["a", "b"], [undefined, undefined], ["a", "no object"], ["moved", "far"]].map(x => finding(...x));
  const left = O.preview(b.doc, b.defs, rules, {items: [pad("moved", 0)]}, {project: b.p, baseViolations: held}).violations;
  assert.deepEqual(held.map(v => left.includes(v)), [true, true, true, false, false, false, false]);
  console.log("ok - a finding stays when either of its objects is out of the edit's sight");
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
  console.log("ok - a wide mask opening is looked for where it lies, and only there");
}
