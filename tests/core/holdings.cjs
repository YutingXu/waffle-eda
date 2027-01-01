"use strict";
// WaffleHoldings (app/kernel/holdings/holdings.js): warm expiry, needed/busy/fixed protection,
// cost/size eviction, project switch, fault isolation, trace events & 6000-step model check.
const {assert, eq, load, withConsole} = require("../support/kernel-test.cjs");
load("trace", "holdings");
const H = WaffleHoldings, MB = 1048576, all = [], went = () => H.gone().map(({id, why}) => id + " " + why), clear = () => { for (const x of all.splice(0)) H.end(x.key); };
function add(id, now, {bytes = MB, of = null, cost = 0, ...rest} = {}) {
  const x = {id, bytes, of, cost, busy: false, needed: false, log: [], ...rest};
  x.key = H.hold({id, owner: "test", of: () => x.of, bytes: () => x.bytes, busy: () => x.busy, needed: () => x.needed, ...(!rest.fixed && {letGo: why => x.log.push(why)})}, now);
  if (cost) H.built(x.key, cost); all.push(x); return x;
}
{ // Warm expiry, needed/busy/fixed, budget eviction, 1 GB cap, project switch & fault/trace isolation.
  const a = add("a", 0), b = add("b", 10000); assert.equal(H.look(0), H.WARM); H.used(a.key, 20000);
  eq([H.look(39999), a.log, b.log], [1, [], []]); eq([H.look(40000), a.log, b.log], [10000, [], ["rested"]]); eq([H.look(50000), a.log, H.list()], [null, ["rested"], []]); clear();
  const n = add("a", 0, {needed: true}), bu = add("b", 0, {busy: true}), folder = add("folder", 0, {fixed: true, bytes: 5 * MB});
  eq([H.look(100000), H.list()], [H.WARM, [["a", 1, "needed"], ["b", 1, "busy"], ["folder", 5, "idle"]].map(([id, m, state]) => ({id, owner: "test", bytes: m * MB, state}))]);
  n.needed = bu.busy = false; H.used(bu.key, 110000); eq([H.look(130000), n.log, bu.log], [10000, ["rested"], []]);
  H.look(1e9, 0); eq(H.list().map(x => x.id), ["folder"]); clear();
  const slow = add("slow", 0, {bytes: 10 * MB, cost: 4000}), quick = add("quick", 0, {bytes: 10 * MB, cost: 100}), large = add("large", 0, {bytes: 80 * MB, cost: 700});
  const busy = add("busy", 0, {bytes: 50 * MB, cost: 1, busy: true}), shown = add("shown", 0, {bytes: 50 * MB, cost: 1, needed: true}), empty = add("empty", 0, {bytes: 0});
  const left = () => all.filter(x => !x.log.length).map(x => x.id).join(" ");
  for (const [t, cap, want] of [[1, 200 * MB, "slow quick large busy shown empty"], [1, 199 * MB, "slow quick busy shown empty"], [1, 119 * MB, "slow busy shown empty"],
    [1, 0, "busy shown empty"], [H.WARM, 100 * MB, "busy shown"], [H.WARM, 99 * MB, "busy"]]) { H.look(t, cap); assert.equal(left(), want); }
  eq([slow, quick, large, shown, empty].map(x => x.log[0]), ["total", "total", "total", "total", "rested"]); clear();
  const d1 = add("a", 0, {bytes: 700 * MB}), d2 = add("b", 0, {bytes: 300 * MB, cost: 1});
  H.look(0); eq([d1.log, d2.log], [[], []]); d2.bytes = 400 * MB; H.look(0); eq([d1.log, d2.log], [["total"], []]); clear();
  const one = {name: "PRIVATE"}, two = {}, x1 = add("a", 0, {of: one, busy: true, needed: true}), x2 = add("b", 0, {of: two}), x3 = add("c", 0), f = add("folder", 0, {of: one, fixed: true});
  H.shown(one); eq([x1, x2, x3].map(x => x.log.length), [0, 1, 0]); H.shown(two); H.shown(null); eq([x1, x2, x3, f].map(x => x.log), [["left"], ["left"], [], []]); clear();
  const told = withConsole("error", () => {
    add("bad", 0); H.end(all[0].key); all.length = 0; H.hold({id: "bad", owner: "test", bytes: () => 1, letGo() { throw Error("stuck"); }}, 0);
    const b2 = add("b", 0); H.look(H.WARM); eq([b2.log, H.list()], [["rested"], []]);
  });
  for (let i = 0; i < 100; i++) { add("n" + i, 0, {of: {name: "PRIVATE"}}); H.shown({}); }
  eq([told.map(e => e.message), H.gone().length, went().slice(-2), WaffleTrace.openSpans()], [["stuck"], 64, ["n98 left", "n99 left"], []]);
  assert.doesNotMatch(JSON.stringify([H.list(), H.gone(), WaffleTrace.spans()]), /PRIVATE/);
  assert.match(WaffleTrace.tree(), /holding large 80 MB, held/); assert.match(WaffleTrace.tree(), /holding a 1 MB, left/); clear();
}
{ // 6000-step randomized oracle model.
  let seed = 7, now = 0;
  const rnd = n => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0, (seed >>> 12) % n), projects = [{}, {}, null], why = {rested: 0, total: 0, left: 0};
  for (let step = 0; step < 6000; step++) {
    const x = all[rnd(all.length || 1)], what = rnd(9), expected = new Map();
    if (what === 0 && all.length < 12) add("k" + step, now, {bytes: rnd(5) * 10 * MB, of: projects[rnd(3)], cost: 1 + rnd(500), fixed: !rnd(8), at: now});
    else if (x && what === 1) { H.used(x.key, now); x.at = now; } else if (x && what === 2) x.busy = !x.busy; else if (x && what === 3) x.needed = !x.needed;
    else if (x && what === 4) x.bytes = rnd(6) * 10 * MB; else if (x && what === 5 && !rnd(4)) { H.end(x.key); all.splice(all.indexOf(x), 1); } else if (what === 6) now += rnd(20000);
    if (what === 7 && !rnd(5)) { const proj = projects[rnd(2)]; for (const h of all) if (!h.fixed && h.of && h.of !== proj) expected.set(h, "left"); H.shown(proj); }
    else if (what === 8) {
      const total = rnd(20) * 10 * MB, rested = h => now - h.at >= H.WARM, stays = h => !expected.has(h), idle = h => !h.busy && !h.needed;
      for (const h of all) if (!h.fixed && idle(h) && rested(h)) expected.set(h, "rested");
      const may = all.filter(h => stays(h) && !h.fixed && !h.busy && h.bytes && (!h.needed || rested(h)));
      while (may.length && all.filter(stays).reduce((n, h) => n + h.bytes, 0) > total) {
        const first = may.reduce((a, b) => (b.needed - a.needed || b.cost / b.bytes - a.cost / a.bytes) < 0 ? b : a);
        may.splice(may.indexOf(first), 1); expected.set(first, "total");
      }
      const next = all.filter(h => stays(h) && !h.fixed).map(h => idle(h) ? h.at + H.WARM - now : H.WARM), said = H.look(now, total);
      if (![...expected.values()].includes("total")) assert.equal(said, next.length ? Math.min(...next) : null, "step " + step);
    }
    for (const h of [...all]) { eq(h.log, expected.has(h) ? [expected.get(h)] : [], h.id + "@" + step); if (h.log.length) { why[h.log[0]]++; all.splice(all.indexOf(h), 1); } }
    assert.equal(H.list().length, all.length);
  }
  for (const [name, n] of Object.entries(why)) assert.ok(n > 40, name + ":" + n); clear();
}
console.log("holdings: ok");
