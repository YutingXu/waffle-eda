"use strict";
// WaffleKernelHost (app/kernel/trace/kernel-host.js): Level-0 service registry.
const {assert, eq, load, withSlot, withConsole, mockPrefs} = require("../support/kernel-test.cjs");
load("kernel-host");
const H = globalThis.WaffleKernelHost;
{ // provide / get / version, when() lifecycle & edge cases (double off, same-ref, unsub during emit, re-entrant provide).
  const s = "test.slot", a = {id: "a"}, b = {id: "b"}, ws = "test.when", seen = [], late = [], keyed = [], afterThrow = [];
  eq([H.get(s), H.version(s), H.provide(s, a), H.get(s) === a, H.version(s), H.provide(s, a) === a, H.version(s),
    H.provide(s, b) === a, H.get(s) === b, H.version(s), H.provide(s, null) === b, H.get(s), H.version(s), H.provide(s, undefined), H.version(s)],
  [null, 0, null, true, 1, true, 1, true, true, 2, true, null, 3, null, 3]);
  const off = H.when(ws, x => seen.push(x.v)); eq(seen, []);
  H.provide(ws, {v: 1}); eq(seen, [1]); H.provide(ws, null); eq(seen, [1]);
  H.provide(ws, {v: 2}); const offLate = H.when(ws, x => late.push(x.v)); eq(late, [2]);
  H.when(ws, x => keyed.push("first:" + x.v), "k1"); H.when(ws, x => keyed.push("second:" + x.v), "k1");
  H.provide(ws, {v: 3}); eq(keyed, ["first:2", "second:2", "second:3"]);
  const logged = withConsole("error", () => {
    const o1 = H.when(ws, () => { throw new Error("watcher boom"); }), o2 = H.when(ws, x => afterThrow.push(x.v));
    H.provide(ws, {v: 4}); o1(); o2();
  });
  eq([afterThrow, logged.length >= 2], [[3, 4], true]); off(); offLate(); H.provide(ws, null);
  const es = "test.edge", eSeen = [], v1 = {v: 1}, order = [], delivered = []; let offB = () => {}, trig = false;
  const o1 = H.when(es, () => {}); o1(); const o2 = H.when(es, x => eSeen.push(x.v)); o1(); H.provide(es, v1); H.provide(es, v1); o2();
  const oA = H.when(es, x => { order.push("A:" + x.v); offB(); }); offB = H.when(es, x => order.push("B:" + x.v)); order.length = 0; H.provide(es, {v: 2}); oA();
  const oR1 = H.when(es, x => { if (!trig && x.v === 3) { trig = true; H.provide(es, {v: 4}); } }), oR2 = H.when(es, x => delivered.push(x.v));
  delivered.length = 0; H.provide(es, {v: 3}); oR1(); oR2(); H.provide(es, null); eq([eSeen, order, delivered], [[1], ["A:2"], [4]]);
}
withSlot("editor", {id: "ed1"}, () => eq(H.activeEditor(), {id: "ed1"}));
withSlot("prefs", null, () => {
  eq([H.pref("k", "fb"), H.setPref("k", 1), H.resetPrefs(["k"])], ["fb", undefined, undefined]);
  const m1 = mockPrefs([["mode", "auto"]], {withOn: false}); H.provide("prefs", m1.prefs);
  eq([H.pref("mode", "off"), H.pref("missing", "fb"), (H.setPref("mode", "always"), H.pref("mode"))], ["auto", "fb", "always"]);
  const changes = [], offPref = H.onPref("mode", ev => changes.push(ev), "test-pref-watch"), m2 = mockPrefs([...m1.store], {withOn: true});
  H.provide("prefs", m2.prefs); m2.prefs.set("mode", "off"); H.resetPrefs(["mode"]); eq([changes, H.pref("mode", "auto")], [[{key: "mode", value: "off"}], "auto"]);
  offPref(); m2.prefs.set("mode", "always"); eq([m2.unsubs, changes.length], [["mode"], 1]);
  let active = 0; const fns = new Set(), seen = [];
  H.provide("prefs", {get: () => "auto", on: (_k, fn) => { active++; fns.add(fn); return () => { active--; fns.delete(fn); }; }});
  const oA = H.onPref("k", e => seen.push("first:" + e.value), "watch-k"), oB = H.onPref("k", e => seen.push("second:" + e.value), "watch-k");
  assert.equal(active, 1); for (const fn of [...fns]) fn({key: "k", value: "x"}); H.provide("prefs", null); eq([seen, active], [["second:x"], 0]); oA(); oB();
});
withSlot("i18n", null, () => {
  const tf = H.define({"kh.test.hello": "Hello {name}", "kh.proto.ok": "Val {x} {toString}"}), dict = {};
  eq([tf("kh.test.hello", {name: "Ada"}), H.t("kh.test.direct", "Count: {n}", {n: 3}), H.t("kh.test.unknown"), tf("constructor"), tf("kh.proto.ok", {x: 0})],
    ["Hello Ada", "Count: 3", "kh.test.unknown", "constructor", "Val 0 {toString}"]);
  H.provide("i18n", {define: tbl => Object.assign(dict, tbl), t: (k, a) => k in dict ? dict[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s) : k});
  eq([dict["kh.test.hello"], tf("kh.test.hello", {name: "Grace"}), H.t("kh.test.not.in.dict", "Fallback {x}", {x: 7})], ["Hello {name}", "Hello Grace", "Fallback 7"]);
});
{ const before = globalThis.WaffleKernelHost, p = require.resolve("../../app/kernel/trace/kernel-host.js"); delete require.cache[p]; require(p); assert.equal(globalThis.WaffleKernelHost, before); }
withSlot("performance", null, () => {
  let active = null; const rec = {begin: () => ({end() {}})};
  assert.equal(H.performance(), null); H.provide("performance", () => active); assert.equal(H.performance(), null);
  active = rec; assert.equal(H.performance(), rec); active = null; assert.equal(H.performance(), null);
  H.provide("performance", rec); assert.equal(H.performance(), rec); H.provide("performance", () => undefined); assert.equal(H.performance(), null);
});
withSlot("prefs", null, () => {
  load("power"); const P = globalThis.WafflePower, m = mockPrefs(); P.setMode("always"); assert.equal(P.mode(), "always");
  H.provide("prefs", m.prefs); eq([m.store.get("general.efficiency"), P.mode()], ["always", "always"]); P.setMode("auto"); H.provide("prefs", null);
});
{
  load("undo-store"); const J = globalThis.WaffleJournal, U = globalThis.WaffleUndoStore, hits = [];
  const oBad = J.onPathReplay("test-bad", () => { throw new Error("hook boom"); }), oGood = J.onPathReplay("test-good", (_d, p) => hits.push(p));
  try {
    const logged = withConsole("error", () => {
      const doc = {id: "b1", kind: "pcb", items: [{id: "v1", kind: "via", x: 1, y: 2}], stackup: {version: 1}};
      const proj = {name: "Isolate", library: [], documents: [doc]}, hist = [], fut = []; U.reset();
      const mark = U.mark(proj); doc.items[0].x = 5; U.checkpoint(hist, fut, mark); J.record(proj);
      assert.ok(U.jump(hist, fut, U.mark(proj), -1)); eq([J.root().documents[0].items[0].x, fut.length], [1, 1]);
    });
    assert.ok(hits.length >= 2 && logged.length >= 2);
  } finally { oBad(); oGood(); U.reset(); }
}
console.log("PASS kernel-host");
