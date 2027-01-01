"use strict";
// Follow service (app/kernel/jobs/follow.js): rank order, invalidation, holds, drags, hidden windows,
// answers, failures, and 8000-seed randomized model. Runs with timers and Promise.then removed.
const {assert, eq, withoutAsync, mulberry32} = require("../support/kernel-test.cjs");
const restoreAsync = withoutAsync(), {follow} = require("../support/follow.cjs"), F = globalThis.WaffleFollow, {WAIT} = F;
const engine = (id, docs, over = {}) => {
  const log = [], done = new Map();
  F.client({id, owner: "test", key: d => id + ":" + d.id, docs: () => docs, reads: d => d.at, due: d => done.get(d) !== d.at, rank: () => "check",
    *start(d) { const at = d.at; log.push("start " + d.id + at); yield; log.push("end " + d.id + at); done.set(d, at); return at; },
    done: (d, v) => log.push("done " + d.id + v), failed: (d, e) => log.push("failed " + d.id + " " + e.message), ...over});
  return {log, done, take: () => log.splice(0)};
};
const withF = (o, fn) => { const h = typeof o === "function" ? follow() : follow(o); try { (typeof o === "function" ? o : fn)(h); } finally { h.done(); } };
const edited = (h, ...ds) => { F.edit(); for (const d of ds) d.at++; F.changed(); F.resume(); return F.follow(); };
const edit = (...ds) => { for (const d of ds) d.at++; F.edit(); F.resume(); F.changed(); }, plan = h => { h.posted = false; F.follow(); h.ahead(); F.frame(); F.opened(); };
const docs = (...ns) => ns.map(id => ({id, at: 1}));

for (const fn of [
  h => {
    const ran = []; F.stage("idle", "search", (c, d) => { assert.ok(c() && d === h.deadline); ran.push("search"); });
    F.stage("derive", "tiles", () => ran.push("tiles")); F.stage("check", "drc", () => ran.push("drc"));
    F.stage("base", "contacts", () => { ran.push("contacts"); F.stage("view", "projection", () => ran.push("airwires")); });
    eq([ran, h.asked], [[], "paint"]); h.settle(); eq([ran, h.asked], [["contacts", "airwires", "tiles", "drc"], "idle"]);
    h.turn(); eq([ran, h.paints], [["contacts", "airwires", "tiles", "drc", "search"], 1]);
    assert.throws(() => F.stage("rules", "x", () => {}), RangeError); assert.throws(() => F.hold("later", {owner: "x"}), RangeError);
  },
  ...[2, 5, 2].map((ct, i) => s => {
    const pt = [1, 1, 4][i], [t1, t2] = [[["contacts", "airwires", "inline"], ["contacts", "airwires", "inline"]],
      [["contacts"], ["contacts", "airwires", "inline"]], [["contacts", "airwires"], ["contacts", "airwires", "separate"]]][i], r = [];
    F.stage("base", "contacts", () => { r.push("contacts"); s.spend(ct); F.stage("view", "projection", (c, d) => {
      assert.ok(c() && d.timeRemaining() === (ct < 5 ? 4 : 6)); r.push("airwires"); s.spend(pt);
    }, {short: true}); });
    F.stage("derive", "tiles", (c, d) => { assert.ok(c()); r.push(d ? "inline" : "separate"); }, {short: true});
    s.turn(); eq(r, t1); s.turn(); eq(r, t2);
  }),
  s => {
    const r = [], start = n => { F.stage("derive", "tiles", () => r.push(n + " tiles"), {short: true}); F.stage("base", "board", () => {
      r.push(n + " contacts"); F.stage("view", "board", () => { r.push(n + " slice"); F.stage("view", "board", () => r.push(n + " lines"), {short: true}); }, {short: true});
    }); };
    start("old"); s.turn(); eq(r, ["old contacts", "old slice"]); F.edit(); start("new"); s.settle();
    eq([r, s.paints], [["old contacts", "old slice", "new contacts", "new slice", "new lines", "new tiles"], 2]);
  },
  s => {
    const r = []; let accept; F.stage("derive", "worker", cur => { accept = () => { if (cur()) r.push("first result"); }; }); s.turn();
    const drc = F.stage("check", "drc", () => r.push("drc")); F.edit(true); F.resume(); accept();
    eq([r, s.asked, drc.current()], [["first result"], "paint", true]); s.settle(); eq(r, ["first result", "drc"]); F.edit(); accept(); eq(r, ["first result", "drc"]);
    const old = F.stage("check", "drc", () => r.push("old")), nxt = F.stage("check", "drc", () => r.push("next"));
    eq([old.current(), nxt.current()], [false, true]); old.cancel(); assert.ok(nxt.current()); nxt.cancel(); assert.equal(s.asked, null);
  },
  h => {
    const ran = [], fault = Error("fixture"), put = (r, n) => F.stage(r, n, () => ran.push(n));
    put("idle", "search"); h.turn(); assert.equal(h.asked, "idle"); put("base", "airwires"); assert.equal(h.asked, "turn"); h.settle(true); eq(ran, ["airwires", "search"]);
    ran.length = 0; F.stage("base", "a", () => { throw fault; }); put("view", "b"); assert.throws(() => h.turn(), e => e === fault); h.settle(); eq(ran, ["b"]);
    ran.length = 0; const wk = l => F.stage("derive", "viewport", () => ran.push(l), {short: true, dispatch: true});
    wk("obsolete"); F.edit(); wk("replaced"); wk("first"); eq(ran, []); h.ahead(); eq(ran, ["first"]); h.settle(); eq(ran, ["first"]);
    F.edit(); wk("saved"); const rel = F.hold("derive", {owner: "save", reason: "writing"}); h.ahead(); h.settle(); eq(ran, ["first"]);
    rel(); h.settle(); eq(ran, ["first", "saved"]); F.edit(); wk("frame first"); h.settle(); h.ahead(); eq(ran, ["first", "saved", "frame first"]);
    ran.length = 0; const save = F.hold("derive", {owner: "save", reason: "writing"}), viewer = F.hold("idle", {owner: "3D", reason: "opening", limit: 250});
    const ab = put("derive", "old copper"); assert.equal(h.asked, null); F.edit(); assert.equal(ab.current(), false);
    for (const [r, n] of [["derive", "copper"], ["check", "rules"], ["idle", "search"], ["view", "lines"]]) put(r, n);
    eq(F.stats().holds.map(({rank, owner, reason}) => [rank, owner, reason]), [["derive", "save", "writing"], ["idle", "3D", "opening"]]);
    h.settle(true); eq(ran, ["lines"]); save(); save(); h.settle(true); eq(ran, ["lines", "copper", "rules"]);
    h.pass(249); assert.equal(h.asked, null); h.pass(1); h.settle(true); eq(ran, ["lines", "copper", "rules", "search"]); viewer(); assert.equal(h.timers.size, 0);
    ran.length = 0; const wt = put("view", "airwires"); F.show(false); F.stage("derive", "tiles", () => ran.push("tiles"), {dispatch: true});
    h.ahead(); F.step(); eq([ran, h.asked, wt.current()], [[], null, true]); F.show(true); assert.equal(h.asked, "paint"); h.settle(); eq(ran, ["airwires", "tiles"]);
  },
  h => {
    const spec = {id: "x", owner: "test", key: () => "x", reads: () => 1, due: () => true, start() {}};
    for (const k of Object.keys(spec)) assert.throws(() => F.client({...spec, [k]: undefined}), new RegExp("needs " + k));
    for (const fn of [() => F.plan("ruels"), () => F.cancel("ruels"), () => F.stop("ruels"), () => F.clearFault("ruels", {}), () => F.queue("ruels", {})]) assert.throws(fn, /ruels is not a client/);
    const a = {id: "a", at: 0}, b = {id: "b", at: 0}, e = engine("rules", [a, b]);
    assert.equal(edited(h, a, b), true); h.settle(); h.settle(true); eq([e.take(), F.frame()], [["start a1", "end a1", "done a1", "start b1", "end b1", "done b1"], false]);
    h.posted = false; F.edit(); a.at++; F.changed(); assert.ok(h.posted); F.follow();
    h.posted = false; F.edit(); a.at++; F.changed(); assert.ok(!h.posted); assert.equal(F.frame(), true); F.opened(); h.settle(true);
    eq([e.take(), F.state("rules", a), F.stats().waiting, F.running("rules")], [["start a3", "end a3", "done a3"], "current", [], false]);
  },
  h => {
    const [c, d] = docs("a", "b"), ended = [];
    const e = engine("rules", [c, d], {*start(x) {
      try { for (let n = 0; n < 3; n++) { e.log.push(x.id + x.at + "." + n); yield WAIT; } e.done.set(x, x.at); return x.at; } finally { ended.push(x.id); }
    }});
    F.plan("rules"); h.settle(); eq(e.take(), ["a1.0", "b1.0"]); edited(h, c); eq(ended, ["a"]);
    h.settle(true); eq(e.take(), ["a2.0", "b1.1", "a2.1", "b1.2", "a2.2", "done b1", "done a2"]);
  },
  h => {
    const [g] = docs("a"), e = engine("rules", [g], {*start(x) { const at = x.at, r = yield {ask: at}; e.log.push("heard " + r); e.done.set(x, at); return r; }});
    F.plan("rules"); h.settle(); assert.equal(F.state("rules", g), "pending"); h.say({value: "one"}); eq(e.take(), ["heard one", "done aone"]);
    g.at++; F.plan("rules"); h.settle(); g.at++; h.say({value: "stale"}); eq(e.take(), []);
    h.settle(); eq(h.waits.map(w => w.value), [{ask: 3}]); edited(h, g); h.settle(); eq(h.waits.map(w => w.value), [{ask: 3}, {ask: 4}]);
    h.say({value: "late"}); eq(e.take(), []); h.say({value: "now"}); eq(e.take(), ["heard now", "done anow"]);
    for (const [nm, beg] of Object.entries({held: () => F.hold("check", {owner: "save", reason: "writing"}), hidden: () => (F.show(false), () => F.show(true)),
      dragged: () => (h.drag = true, () => { h.drag = false; F.resume(); })})) {
      g.at++; F.plan("rules"); h.settle(); const end = beg(); h.say({value: nm}); h.settle(true);
      eq([e.take(), F.state("rules", g)], [[], "pending"], nm); end(); h.settle(true); eq([e.take(), h.waits.length], [["heard " + nm, "done a" + nm], 0], nm);
    }
    g.at++; F.plan("rules"); h.settle(); h.drag = true; h.say({value: "old"}); g.at++; h.drag = false; F.resume(); h.settle(); eq([e.take(), h.waits.map(w => w.value)], [[], [{ask: g.at}]]);
  },
  h => {
    const [a, b] = docs("a", "b"); let gives = false;
    const [pause, go, prev, own] = [engine("pause", [a]), engine("go", [a], {drag: "go"}), engine("preview", [a], {drag: "preview"}), engine("own", [a, b], {drag: d => d === a ? "pause" : "go"})];
    h.drag = true; for (const id of ["pause", "go", "preview", "own"]) F.plan(id); h.settle(true);
    eq([pause, go, prev, own].map(e => e.take().filter(s => s.startsWith("start"))), [[], ["start a1"], ["start a1"], ["start b1"]]);
    a.at++; F.plan("preview"); h.drag = false; F.resume(); h.settle(true);
    eq([pause, prev, own].map(e => e.take().filter(s => s.startsWith("start"))), [["start a2"], [], ["start a2"]]); F.cancel("preview");
    const disp = engine("disp", [a], {dispatch: r => r === "check", yields: () => gives}); F.plan("disp"); h.ahead(); eq(disp.take(), ["start a2", "end a2", "done a2"]);
    const rel = F.hold("derive", {owner: "save", reason: "writing"}); a.at++; F.plan("disp"); h.ahead(); h.settle(); eq(disp.take(), []);
    rel(); h.settle(); eq(disp.take(), ["start a3", "end a3", "done a3"]);
    gives = true; a.at++; F.edit(); F.plan("disp"); h.ahead(); eq([disp.take(), h.asked], [[], "paint"]); h.settle(); assert.equal(disp.take().length, 3);
  },
  h => {
    let broken = "start", how = "gives up"; const [c] = docs("a");
    const fe = engine("rules", [c], {*start(d) { if (broken === "start") throw Error("no engine"); const r = yield {ask: 1}; fe.done.set(d, d.at); return r; },
      done() { if (broken === "done") throw Error("not published"); }});
    assert.equal(F.state("rules", c), "old"); F.plan("rules"); h.settle();
    eq([F.state("rules", c), F.fault("rules", c).message, fe.take(), h.failed], ["failed", "no engine", ["failed a no engine"], [["rules", "no engine"]]]);
    broken = "answer"; F.plan("rules"); h.settle(); assert.equal(F.state("rules", c), "pending"); h.say({error: Error("worker lost")}); assert.equal(F.fault("rules", c).message, "worker lost");
    broken = "done"; F.plan("rules"); h.settle(); h.say({value: 1}); assert.equal(F.fault("rules", c).message, "not published");
    broken = ""; fe.done.clear(); F.plan("rules"); h.settle(); h.say({value: 1}); eq([F.state("rules", c), F.fault("rules", c)], ["current", null]); c.at++; assert.equal(F.state("rules", c), "old");
    const ge = engine("give", [c], {*start(d) { yield; if (how === "fails") throw Error("no engine"); if (how === "gives up") return; ge.done.set(d, d.at); return d.at; }});
    const pass = as => { how = as; F.plan("give"); h.settle(); return [F.state("give", c), F.fault("give", c)?.message, ge.take()]; };
    eq([pass("gives up"), pass("fails")], [["old", undefined, []], ["failed", "no engine", ["failed a no engine"]]]);
    F.plan("give"); eq([F.state("give", c), F.fault("give", c).message], ["pending", "no engine"]); h.settle(); ge.take();
    eq([pass("gives up"), pass("ends well")], [["failed", "no engine", []], ["current", undefined, ["done a2"]]]);
    ge.done.clear(); pass("fails"); F.cancel("give"); eq([F.state("give", c), F.fault("give", c)], ["old", null]);
    // stop(id, doc), clearFault(id, doc), and KEEP sentinel preserve/clear faults with per-doc scoping.
    {
      const [x, y] = docs("x", "y"); let mode = "fail";
      const ke = engine("keepc", [x, y], {delay: () => 0, *start(d) {
        yield {ask: d.id};
        if (mode === "fail") throw Error("boom " + d.id);
        if (mode === "keep") return F.KEEP;
        ke.done.set(d, d.at);
        return "ok:" + d.id;
      }});
      F.plan("keepc"); h.settle();
      h.say({value: 1}, 0); h.say({value: 1}, 0);
      eq([F.fault("keepc", x)?.message, F.fault("keepc", y)?.message], ["boom x", "boom y"]);
      // F.KEEP preserves prior fault and skips done().
      mode = "keep"; ke.take(); F.plan("keepc", {doc: x}); h.settle(); h.say({value: 1}, 0);
      eq([F.state("keepc", x), F.fault("keepc", x)?.message, ke.take()], ["failed", "boom x", []]);
      // F.stop(id, doc) stops pending work for x without wiping x's fault or cancelling y's work.
      mode = "ok"; F.plan("keepc"); h.settle();
      eq([F.pending("keepc", x), F.pending("keepc", y)], [true, true]);
      F.stop("keepc", x);
      eq([F.pending("keepc", x), F.pending("keepc", y), F.fault("keepc", x)?.message, F.fault("keepc", y)?.message], [false, true, "boom x", "boom y"]);
      // F.clearFault(id, doc) clears x's fault without touching y's pending task or fault.
      assert.equal(F.clearFault("keepc", x), true);
      assert.equal(F.clearFault("keepc", x), false);
      assert.equal(F.clearFault("keepc"), false);
      eq([F.fault("keepc", x), F.fault("keepc", y)?.message, F.pending("keepc", y)], [null, "boom y", true]);
      // Finishing y with a non-KEEP value clears y's fault and calls done().
      ke.take(); h.say({value: 1}, 1);
      eq([F.state("keepc", y), F.fault("keepc", y), ke.take()], ["current", null, ["done yok:y"]]);
      // clearFault does not wipe a "done" entry.
      assert.equal(F.clearFault("keepc", y), false);
      assert.equal(F.state("keepc", y), "current");
    }
    for (const hook of ["rank", "delay", "dispatch", "due", "drag", "yields", "unrecorded"]) {
      F.reset(); h.failed.length = 0; F.drive({...h.driver, unrecorded: () => hook === "unrecorded"});
      const bad = engine("bad", [c], {dispatch: () => true, [hook]() { throw Error("no " + hook); }}), ok = engine("rules", [c]);
      edit(c); plan(h); h.settle(true);
      eq([ok.take().at(-1), F.fault("bad", c)?.message, bad.take(), h.failed], ["done a" + c.at, "no " + hook, ["failed a no " + hook], [["bad", "no " + hook]]], hook);
    }
  },
  h => {
    const ds = docs("a", "b"), [x, y] = ds, quiet = [], said = []; let on = true;
    const slow = engine("slow", [x], {delay: (_o, s) => (quiet.push(s), 300)});
    edited(h, x); h.pass(200); edited(h, y); eq(F.stats().armed, ["slow"]);
    h.pass(99); assert.equal(h.asked, null); h.pass(1); h.settle(true); eq([slow.take(), quiet], [["start a2", "end a2", "done a2"], [0]]);
    edited(h, x); h.pass(200); edited(h, x); h.pass(200); h.settle(true); eq(slow.take(), []);
    F.plan("slow", {now: true}); h.settle(true); eq([slow.take(), h.timers.size], [["start a4", "end a4", "done a4"], 0]);
    const ve = engine("rules", ds, {enabled: () => on, *start(d) { ve.log.push("start " + d.id); yield WAIT; ve.done.set(d, d.at); }});
    F.plan("rules"); h.settle(); ds.pop(); F.replan(); h.settle(true); eq([ve.take(), F.running("rules")], [["start a", "start b"], false]);
    F.show(false); edited(h, x); assert.equal(F.pending("rules", x), false); F.show(true); h.settle(true); eq(ve.take(), ["start a"]);
    on = false; edited(h, x); h.settle(true); eq(ve.take(), []);
    const me = engine("solve", [x], {manual: true, reads: () => null}); F.plan("solve"); edited(h, x); h.settle(true); eq(me.take(), []);
    F.queue("solve", x, "derive", {why: "refill"}); edited(h, x); h.settle(true); assert.equal(me.take().length, 3);
    const le = engine("leave", [x], {onDocument: rep => said.push(rep)}); F.plan("leave"); F.left();
    eq([said, F.stats().waiting], [[true], []]); h.pass(0); h.settle(true); eq(le.take(), ["start a" + x.at, "end a" + x.at, "done a" + x.at]);
  },
  h => {
    const [x, y] = docs("a", "b"), pe = engine("rules", [x, y], {*start(d) { pe.log.push("start " + d.id); pe.done.set(d, yield {ask: d.id}); return ""; }});
    F.plan("rules"); h.settle(); pe.take(); F.plan("rules", {doc: x}); h.settle(); eq([pe.take(), h.waits.map(w => w.value.ask)], [["start a"], ["a", "b", "a"]]);
    F.cancel("rules", x); eq([F.pending("rules", x), F.pending("rules", y)], [false, true]); h.say({value: 1}, 1); eq(pe.take(), ["done b"]);
    engine("slow2", [x, y], {delay: () => 300}); F.plan("slow2"); F.plan("slow2", {doc: x}); F.cancel("slow2", x); eq([F.pending("slow2", x), F.pending("slow2", y), h.timers.size], [false, true, 1]);
  },
  h => {
    const [x, y] = docs("a", "b"), q1 = engine("q1", [x, y]), qs = engine("qs", [x, y], {delay: () => 300});
    edit(x, y); F.queue("q1", x, "idle"); plan(h); h.settle(true); eq(q1.take().filter(s => s.startsWith("done")).sort(), ["done a2", "done b2"]);
    edit(x); plan(h); edit(y); h.pass(300); plan(h); h.pass(300); h.settle(true); eq([qs.take().filter(s => s.startsWith("done")).sort(), F.state("qs", y)], [["done a3", "done b3"], "current"]);
  },
  h => {
    const [x] = docs("a"); let brk = false;
    const br = engine("br", [x], {reads: () => { if (brk) throw Error("no journal"); return null; },
      *start(d) { const at = d.at; br.log.push("heard " + at + (yield {ask: 1})); br.done.set(d, at); return at; }});
    F.plan("br"); h.settle(); edit(x); h.say({value: "!"}); eq([br.take(), F.pending("br", x)], [[], false]);
    plan(h); h.settle(); h.say({value: "!"}); eq(br.take(), ["heard 2!", "done a2"]);
    x.at++; F.plan("br"); h.settle(); brk = true; edit(x); h.say({value: "!"}); eq(br.take(), []); plan(h); h.settle(); h.say({value: "!"}); eq(br.take(), ["heard 4!", "done a4"]);
  },
  h => {
    const [x] = docs("a"); let kn = false;
    const ke = engine("kn", [x], {reads: () => kn ? x.at : null, *start(d) { const at = d.at; ke.log.push("heard " + at + (yield {ask: 1})); ke.done.set(d, at); return at; }});
    F.plan("kn"); h.settle(); kn = true; h.say({value: "!"}); eq([ke.take(), F.state("kn", x)], [["heard 1!", "done a1"], "current"]);
  },
  h => {
    const [x, y] = docs("a", "b"), sh = engine("sh", [x, y], {key: () => "shared", *start(d) { sh.log.push("start " + d.id); sh.done.set(d, yield {ask: d.id}); return d.id; }});
    F.queue("sh", x, "check"); h.settle(); sh.take(); F.queue("sh", y, "check"); h.settle(); eq([sh.take(), h.waits.map(w => w.value.ask)], [["start b"], ["a", "b"]]);
    h.say({value: 1}, 0); eq(sh.take(), []); h.say({value: 1}, 0); eq(sh.take(), ["done bb"]);
  }
]) withF(fn);
{
  let unread = true, read = 0, owes = true, owed = null; const [x] = docs("a"), [a1, b1] = docs("a", "b"), light = [], heavy = []; let shown = [a1];
  withF({unrecorded: () => unread, record() { read++; unread = false; }}, h => {
    const sy = engine("sync", [x], {unrecorded: "sync"}), idl = engine("idle", [x]); F.plan("sync"); F.plan("idle"); h.settle();
    eq([read, sy.take(), idl.take(), h.asked], [0, [], [], "idle"]); h.settle(true); eq([read, sy.take().length, idl.take().length], [1, 3, 3]);
  });
  withF({sparing: () => true}, h => {
    F.client({id: "tips", owner: "test", key: () => "tips", docs: () => [a1], reads: () => null, due: (_d, o) => o.heavy ? owes : true, heavy: true, owes: () => owes,
      *start(d, _s, o) { (o.heavy ? heavy : light).push(d.at); if (o.heavy) owes = false; }});
    F.plan("tips"); h.settle(true); h.pass(7999); h.settle(true); eq([light, heavy], [[1], []]);
    h.pass(1); assert.equal(F.pending("tips", a1), false); h.settle(true); eq([light, heavy], [[1], [1]]); F.plan("tips"); h.settle(true); assert.equal(h.timers.size, 0);
  });
  withF({sparing: () => true}, h => {
    const he = engine("hints", [], {heavy: true, docs: () => shown, owes: d => owed === d, due: (d, o) => he.done.get(d) !== d.at || !!o.heavy && owed === d,
      *start(d, _s, o) { yield; he.done.set(d, d.at); if (d === a1) owed = o.heavy ? null : a1; return o.heavy ? " heavy" : ""; }});
    F.plan("hints"); h.settle(true); F.replan(); eq([he.take(), F.stats().armed], [["done a"], ["hints"]]);
    shown = [b1]; F.replan(); h.settle(true); shown = [a1]; F.replan(); h.pass(8000); h.settle(true); eq([he.take(), F.stats().armed], [["done b", "done a heavy"], []]);
  });
}
for (let seed = 1; seed <= 8000; seed++) { // 8000-seed randomized model
  const r = mulberry32(seed), ch = p => r() < p, pick = l => l[Math.floor(r() * l.length)], ranks = ["base", "view", "derive", "check", "idle"], wrong = [];
  let sparing = false, visible = true, unread = false, framed = false, opened = false, throwing = 0, clients = [];
  const h = follow({sparing: () => sparing, unrecorded: () => unread, record() { unread = false; }, report(id, e) { if (!e.message.startsWith("planned")) wrong.push(id + ": " + e.stack); }});
  const open = () => ({docs: ["a", "b"].map(id => ({id, at: 1, copper: 1})), shown: pick([[0], [0, 1]])}); let project = open();
  const thr = w => { if (throwing > 0 && ch(.3)) { throwing--; throw Error("planned " + w); } };
  for (let k = 1 + Math.floor(r() * 4); k; k--) {
    const c = {id: "c" + k, on: true, done: new WeakMap(), owed: new WeakSet()}, cop = ch(.3), blind = ch(.2), delay = pick([0, 0, 200, 400]), rank = pick(["check", "idle", "derive"]);
    const steps = Math.floor(r() * 4), asks = ch(.5), waits = ch(.3), fails = ch(.15), again = ch(.2), both = ch(.6), heavy = ch(.25), early = ch(.5);
    c.at = d => cop ? d.at + "/" + d.copper : d.at; c.docs = () => (both ? project.shown : project.shown.slice(0, 1)).map(i => project.docs[i]);
    c.spec = {id: c.id, owner: "test", key: d => c.id + d.id, docs: c.docs, enabled: () => c.on, drag: pick(["pause", "pause", "go"]), unrecorded: pick(["idle", "sync"]),
      reads(d) { thr("reads"); return blind ? null : c.at(d); }, rank() { thr("rank"); return rank; }, delay() { thr("delay"); return delay; },
      dispatch(n) { thr("dispatch"); return early && n !== "idle"; }, due: (d, o) => c.done.get(d) !== c.at(d) || (o.heavy || !sparing) && c.owed.has(d),
      ...heavy && {heavy, efficiency: true, owes: d => c.owed.has(d)},
      *start(d, _s, o) {
        const at = c.at(d), from = project, whole = o.heavy || !sparing; if (waits) yield WAIT;
        for (let i = 0; i < steps; i++) { h.spend(ch(.3) ? 10 : 1); yield; }
        if (asks) { if ((yield {ask: c.id}) !== "yes") wrong.push("wrong answer"); if (at !== c.at(d)) wrong.push(c.id + " stale"); }
        if (fails && ch(.4)) throw Error("planned failure"); if (again && ch(.3)) return F.again();
        if (at !== c.at(d)) return undefined; if (from !== project) wrong.push(c.id + " left project");
        c.done.set(d, at); if (heavy) c.owed[whole ? "delete" : "add"](d); return at;
      }};
    clients.push(c); F.client(c.spec);
  }
  const holds = [], early = () => { for (let n = 0; h.dispatched.length && n < 100; n++) h.ahead(); };
  const answer = (res = {value: "yes"}) => { if (h.waits.length) h.say(res, Math.floor(r() * h.waits.length)); };
  const change = () => { const cop = ch(.25); for (const i of pick([[0], [1], [0, 1]])) project.docs[i][cop ? "copper" : "at"]++; unread ||= ch(.3); F.edit(cop);
    if (ch(.3)) F.stage(pick(ranks), "once", () => {}, {short: ch(.5), dispatch: ch(.5)}); F.resume(); F.changed(cop); framed = true; };
  const post = () => { if (h.posted) { h.posted = false; F.follow(); } }, free = () => { if (h.drag) { h.drag = false; F.resume(); } };
  const frame = () => { if (!visible) return; if (opened) { opened = false; F.opened(); } if (framed) { framed = false; opened = F.frame(); } };
  const fails = ch(.5), events = [change, change, change, post, post, frame, frame, h.turn, h.turn, h.turn, answer, answer,
    () => answer(ch(.2) && fails ? {error: Error("planned error")} : undefined), () => h.pass(pick([1, 20, 100, 250, 500, 3000])), () => h.pass(250),
    () => { change(); answer(); }, () => { throwing = 2; }, () => F.replan(), () => holds.push(F.hold(pick(ranks), {owner: "test", reason: "test", limit: pick([0, 250])})),
    () => holds.pop()?.(), () => { if (h.drag) free(); else h.drag = true; }, () => F.show(visible = !visible), () => { sparing = !sparing; F.spare(); },
    () => { project.shown = pick([[0], [1], [0, 1], [1, 0]]); F.arrived(); F.replan(); }, () => { project = open(); F.edit(); F.left(); },
    () => { const c = pick(clients); F.plan(c.id, {now: ch(.5), doc: pick([undefined, ...c.docs()])}); },
    () => { const c = pick(clients), d = pick(c.docs()); if (c.done.get(d) !== c.at(d)) F.queue(c.id, d, "idle"); },
    () => { const c = pick(clients); F.client(c.spec); F.plan(c.id); }, () => { const c = pick(clients); if ((c.on = !c.on)) F.plan(c.id); else F.cancel(c.id); }];
  F.replan(); early(); for (let n = 5 + Math.floor(r() * 40); n; n--) { pick(events)(); early(); }
  throwing = 0; for (const rel of holds) rel(); free(); if (!visible) F.show(visible = true);
  for (let n = 0, quiet = 0; quiet < 4; n++) {
    if (n > 3000) { wrong.push("never ends"); break; }
    early(); post(); early(); frame(); early(); while (h.waits.length) { answer(); early(); }
    for (let k = 0; k < 50 && h.asked; k++) { h.turn(); early(); } h.pass(500); early();
    quiet = h.asked || h.waits.length || h.timers.size || h.posted || framed ? 0 : quiet + 1;
  }
  const {waiting, armed, holds: left} = F.stats();
  if (waiting.length || armed.length || left.length) wrong.push("left: " + JSON.stringify({waiting, armed, left}));
  for (const c of clients) if (c.on) for (const d of c.docs()) if (F.state(c.id, d) !== "failed") {
    if (F.pending(c.id, d) || c.done.get(d) !== c.at(d)) wrong.push([c.id, d.id, F.state(c.id, d), c.done.get(d), c.at(d)].join(" "));
    else if (c.owed.has(d)) wrong.push(c.id + " owes heavy " + d.id);
  }
  h.done(); eq(wrong, [], "seed " + seed);
}
restoreAsync();
console.log("PASS follow");
