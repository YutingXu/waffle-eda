"use strict";
// The record of what is held (app/kernel/holdings/holdings.js): how long it is kept, what goes first when all together are
// too large, what goes with its project, and that random use agrees with a plain model of the same rules.
const assert = require("node:assert/strict");
require("../../app/kernel/trace/trace.js");
require("../../app/kernel/holdings/holdings.js");
const H = WaffleHoldings, MB = 1048576, went = () => H.gone().map(({id, why}) => id + " " + why);
// What is held in a test: let go of, it is ended in the record already.
function make(id, now, {bytes = MB, of = null, cost = 0, ...rest} = {}) {
  const x = {id, bytes, of, cost, busy: false, needed: false, log: [], ...rest};
  x.key = H.hold({id, owner: "test", of: () => x.of, bytes: () => x.bytes, busy: () => x.busy, needed: () => x.needed,
    ...(!rest.fixed && {letGo: why => x.log.push(why)})}, now);
  if (cost) H.built(x.key, cost);
  return x;
}
const clear = () => { for (const x of all.splice(0)) H.end(x.key); }, all = [];
const add = (...args) => { const x = make(...args); all.push(x); return x; };

{ // Kept WARM ms after its last use, whatever that use was; then it goes, and the next look is when the next one is due.
  const a = add("a", 0), b = add("b", 10000);
  assert.equal(H.look(0), H.WARM);
  H.used(a.key, 20000);
  assert.equal(H.look(39999), 1);
  assert.deepEqual([a.log, b.log], [[], []]);
  assert.equal(H.look(40000), 10000);
  assert.deepEqual([a.log, b.log], [[], ["rested"]]);
  assert.equal(H.look(50000), null, "with nothing that can go, nobody has to look");
  assert.deepEqual([a.log, H.list()], [["rested"], []]);
  clear();
}
{ // What is needed or busy stays, however long it rests, and goes at the first look after that.
  const a = add("a", 0, {needed: true}), b = add("b", 0, {busy: true}), folder = add("folder", 0, {fixed: true, bytes: 5 * MB});
  assert.equal(H.look(100000), H.WARM);
  assert.deepEqual(H.list(), [["a", 1, "needed"], ["b", 1, "busy"], ["folder", 5, "idle"]].map(([id, n, state]) => ({id, owner: "test", bytes: n * MB, state})));
  a.needed = b.busy = false; H.used(b.key, 110000);
  assert.equal(H.look(130000), 10000);
  assert.deepEqual([a.log, b.log], [["rested"], []]);
  H.look(1e9, 0);
  assert.deepEqual(H.list().map(x => x.id), ["folder"], "what only its owner ends is never let go of");
  clear();
}
{ // Over the total: the cheapest to have again for its size goes first, and no more than has to.
  const slow = add("slow", 0, {bytes: 10 * MB, cost: 4000}), quick = add("quick", 0, {bytes: 10 * MB, cost: 100}),
    large = add("large", 0, {bytes: 80 * MB, cost: 700}), busy = add("busy", 0, {bytes: 50 * MB, cost: 1, busy: true}),
    shown = add("shown", 0, {bytes: 50 * MB, cost: 1, needed: true}), empty = add("empty", 0, {bytes: 0});
  const left = () => all.filter(x => !x.log.length).map(x => x.id).join(" ");
  H.look(1, 200 * MB); assert.equal(left(), "slow quick large busy shown empty");
  H.look(1, 199 * MB); assert.equal(left(), "slow quick busy shown empty");
  H.look(1, 119 * MB); assert.equal(left(), "slow busy shown empty");
  H.look(1, 0); assert.equal(left(), "busy shown empty", "what the window needs stays while it was just used");
  H.look(H.WARM, 100 * MB); assert.equal(left(), "busy shown", "(what is empty goes by the other rule)");
  H.look(H.WARM, 99 * MB); assert.equal(left(), "busy");
  assert.deepEqual([slow, quick, large, shown, empty].map(x => x.log[0]), ["total", "total", "total", "total", "rested"]);
  clear();
  const a = add("a", 0, {bytes: 700 * MB}), b = add("b", 0, {bytes: 300 * MB, cost: 1});
  H.look(0); assert.deepEqual([a.log, b.log], [[], []]);
  b.bytes = 400 * MB;
  H.look(0); assert.deepEqual([a.log, b.log], [["total"], []], "the total is 1 GB");
  clear();
}
{ // Another project is shown: what was held for the last one goes, busy or needed, once. What has no project stays.
  const one = {name: "PRIVATE"}, two = {}, a = add("a", 0, {of: one, busy: true, needed: true}), b = add("b", 0, {of: two}), c = add("c", 0),
    folder = add("folder", 0, {of: one, fixed: true});
  H.shown(one); assert.deepEqual([a, b, c].map(x => x.log.length), [0, 1, 0]);
  H.shown(two); H.shown(null);
  assert.deepEqual([a, b, c, folder].map(x => x.log), [["left"], ["left"], [], []]);
  clear();
}
{ // One whose owner fails to let go is out of the record, and the others go on. The record is bounded, and names no project.
  const {error} = console, told = [];
  console.error = e => told.push(e.message);
  add("bad", 0); H.end(all[0].key); all.length = 0;
  H.hold({id: "bad", owner: "test", bytes: () => 1, letGo() { throw Error("stuck"); }}, 0);
  const b = add("b", 0);
  H.look(H.WARM); console.error = error;
  assert.deepEqual([told, b.log, H.list()], [["stuck"], ["rested"], []]);
  for (let i = 0; i < 100; i++) { add("n" + i, 0, {of: {name: "PRIVATE"}}); H.shown({}); }
  assert.equal(H.gone().length, 64); assert.deepEqual(went().slice(-2), ["n98 left", "n99 left"]);
  const seen = JSON.stringify([H.list(), H.gone(), WaffleTrace.spans()]);
  assert.doesNotMatch(seen, /PRIVATE/);
  assert.match(WaffleTrace.tree(), /holding large 80 MB, held/); assert.match(WaffleTrace.tree(), /holding a 1 MB, left/);
  assert.deepEqual(WaffleTrace.openSpans(), [], "the trace has events, and nothing that stays open");
  clear();
}
{ // Random use, against the rules said in the plainest way: which go, why, and when to look again.
  let seed = 7, now = 0;
  const random = n => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0, (seed >>> 12) % n), projects = [{}, {}, null], why = {rested: 0, total: 0, left: 0};
  for (let step = 0; step < 6000; step++) {
    const x = all[random(all.length || 1)], what = random(9);
    if (what === 0 && all.length < 12) add("k" + step, now, {bytes: random(5) * 10 * MB, of: projects[random(3)], cost: 1 + random(500), fixed: !random(8), at: now});
    else if (x && what === 1) { H.used(x.key, now); x.at = now; }
    else if (x && what === 2) x.busy = !x.busy;
    else if (x && what === 3) x.needed = !x.needed;
    else if (x && what === 4) x.bytes = random(6) * 10 * MB;
    else if (x && what === 5 && !random(4)) { H.end(x.key); all.splice(all.indexOf(x), 1); }
    else if (what === 6) now += random(20000);
    const expected = new Map();
    if (what === 7 && !random(5)) {
      const project = projects[random(2)];
      for (const h of all) if (!h.fixed && h.of && h.of !== project) expected.set(h, "left");
      H.shown(project);
    } else if (what === 8) {
      const total = random(20) * 10 * MB, rested = h => now - h.at >= H.WARM, stays = h => !expected.has(h), idle = h => !h.busy && !h.needed;
      for (const h of all) if (!h.fixed && idle(h) && rested(h)) expected.set(h, "rested");
      const may = all.filter(h => stays(h) && !h.fixed && !h.busy && h.bytes && (!h.needed || rested(h)));
      while (may.length && all.filter(stays).reduce((n, h) => n + h.bytes, 0) > total) {
        const first = may.reduce((a, b) => (b.needed - a.needed || b.cost / b.bytes - a.cost / a.bytes) < 0 ? b : a);
        may.splice(may.indexOf(first), 1); expected.set(first, "total");
      }
      const next = all.filter(h => stays(h) && !h.fixed).map(h => idle(h) ? h.at + H.WARM - now : H.WARM);
      const said = H.look(now, total);
      if (![...expected.values()].includes("total")) assert.equal(said, next.length ? Math.min(...next) : null, "step " + step);
    }
    for (const h of [...all]) {
      assert.deepEqual(h.log, expected.has(h) ? [expected.get(h)] : [], h.id + " at step " + step);
      if (h.log.length) { why[h.log[0]]++; all.splice(all.indexOf(h), 1); }
    }
    assert.equal(H.list().length, all.length);
  }
  for (const [name, n] of Object.entries(why)) assert.ok(n > 40, name + ": " + n);
  clear();
}
console.log("holdings: ok");
