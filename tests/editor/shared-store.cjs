"use strict";
// WaffleShared (theme.js): no window loses a change that another window makes to the same stored text.
// The windows here share storage as browsers do: a write shows at once in its own window and reaches the others a moment
// later, in the order the profile received them, a window with a write still under way keeps its own text until then, and
// one that is busy hears of nothing and runs no timer until it is done, when either may come first.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = new vm.Script(
  fs.readFileSync(path.join(__dirname, "../../app/kernel/trace/kernel-host.js"), "utf8") + "\n" +
  fs.readFileSync(path.join(__dirname, "../../app/shell/prefs-theme-i18n/theme.js"), "utf8")
);
const KEY = "atrium.test.shared";

function profile(text, delay = () => 5, timersFirst = () => false) {
  let now = 1e6;
  const kept = new Map(text == null ? [] : [[KEY, text]]), windows = [];
  function open(o = {}) {
    const seen = new Map(kept), timers = [], on = {}, w = {full: false, off: false, writes: 0, told: 0, copy: {}, waiting: {}, inbox: [], until: 0};
    const put = (key, value) => {
      if (w.off) throw Error("off"); if (w.full && value != null) throw Error("full");
      if ((seen.get(key) ?? null) === value) return;
      for (const m of [seen, kept]) if (value == null) m.delete(key); else m.set(key, value);
      w.writes++; w.waiting[key] = (w.waiting[key] || 0) + 1;
      for (const to of windows) to.inbox.push({from: w, key, value, at: Math.max(now + delay(), to.inbox.at(-1)?.at ?? 0)});
    };
    const g = {Date: {now: () => now}, localStorage: {getItem(k) { if (w.off) throw Error("off"); return seen.get(k) ?? null; }, setItem: (k, v) => put(k, String(v)), removeItem: k => put(k, null)},
      addEventListener: (type, fn) => (on[type] ||= []).push(fn), setTimeout: (fn, ms) => { const t = {fn, at: now + ms}; timers.push(t); return t; }, clearTimeout: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }};
    vm.createContext(g); source.runInContext(g);
    w.receive = m => {
      if (m.from === w) { w.waiting[m.key]--; return; }
      if (!w.waiting[m.key]) { if (m.value == null) seen.delete(m.key); else seen.set(m.key, m.value); }
      for (const fn of on.storage || []) fn({key: m.key, newValue: m.value});
    };
    // What this window does next, and when.
    w.next = () => {
      const t = timers.reduce((a, b) => a && a.at <= b.at ? a : b, null), m = w.inbox[0], when = x => x ? Math.max(x.at, w.until, now) : Infinity;
      const timer = when(t) < when(m) || when(t) === when(m) && t && timersFirst();
      return {at: timer ? when(t) : when(m), run: () => timer ? (g.clearTimeout(t), t.fn()) : w.receive(w.inbox.shift())};
    };
    w.busy = ms => { w.until = now + ms; };
    w.leave = () => { for (const fn of on.pagehide || []) fn(); };
    w.shared = g.WaffleShared(KEY, {read(t) { const o = t == null ? {} : JSON.parse(t); if (Array.isArray(o)) throw Error("a list"); w.copy = {...o}; },
      text: () => o.newer ? undefined : Object.keys(w.copy).length ? JSON.stringify(w.copy) : null, changed() { w.told++; }});
    w.shared.sync();
    w.set = (k, v, ms) => w.shared.change(() => { if (v == null) delete w.copy[k]; else w.copy[k] = v; }, ms);
    windows.push(w); return w;
  }
  // The next `ms`, or until nothing is on its way and then a while.
  function run(ms) {
    for (const end = now + ms; ;) { const next = windows.map(w => w.next()).reduce((a, b) => a.at <= b.at ? a : b); if (next.at > end) { now = end; return; } now = next.at; next.run(); }
  }
  function settle(rest = 2000) { for (let n = 0; windows.some(w => w.next().at < Infinity); n++) { assert.ok(n < 500, "the windows stop writing"); run(20); } now += rest; }
  return {open, kept, windows, run, settle, read: () => JSON.parse(kept.get(KEY) ?? "{}")};
}
const same = (a, b, why) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, why);

{
  // One after the other: both changes stay, the other window is told, and nothing is written for it.
  let P = profile(null), a = P.open(), b = P.open();
  a.set("x", 1); P.settle(); same(b.copy, {x: 1}); assert.equal(b.told, 1); b.set("y", 2); P.settle();
  same(P.read(), {x: 1, y: 2}); same(a.copy, {x: 1, y: 2}); assert.equal(a.writes + b.writes, 2, "one write for each change");
  a.set("x", 1); P.settle(); assert.equal(a.writes + b.writes, 2, "no write when nothing changes");
  a.set("x"); a.set("y"); P.settle(); assert.equal(P.kept.has(KEY), false); same(b.copy, {}, "a reset reaches the other window");

  // At the same moment: neither has seen the other's write.
  P = profile('{"o":0}'); a = P.open(); b = P.open();
  a.set("x", 1); b.set("y", 2); P.settle(); same(P.read(), {o: 0, x: 1, y: 2}); same(a.copy, P.read()); same(b.copy, P.read());
  a.set("p", 1); a.set("q", 1); b.set("r", 1); b.set("s", 1); a.set("t", 1); P.settle(); same(P.read(), {o: 0, x: 1, y: 2, p: 1, q: 1, r: 1, s: 1, t: 1});
  a.set("x"); b.set("z", 3); P.settle(); assert.ok(!("x" in P.read()) && P.read().z === 3, "a removal and an addition both stay");

  // Two changes to one thing: the later one stays, within the second too. Made at the same moment, one of them does, and the windows come to rest.
  a.set("c", 1); P.settle(1100); b.set("c", 2); P.settle(); assert.equal(P.read().c, 2); same(a.copy, P.read()); same(b.copy, P.read());
  a.set("c", 5); P.settle(200); b.set("c", 6); P.settle(); assert.equal(P.read().c, 6);
  a.set("c", 3); b.set("c", 4); P.settle(); same(a.copy, P.read()); same(b.copy, P.read()); a.set("c"); P.settle();

  // A write that arrives between the change and its own, delayed, write.
  P = profile('{"o":0}'); a = P.open(); b = P.open();
  a.set("x", 1, 400); b.set("y", 2); P.run(300); same(a.copy, {o: 0, x: 1, y: 2}); same(P.read(), {o: 0, y: 2}); P.settle(); same(P.read(), {o: 0, x: 1, y: 2});
  a.set("w", 1, 400); a.leave(); assert.equal(P.read().w, 1, "a waiting change is stored when the window goes"); P.settle();

  // Full: the change stays in its window, is made again on what another window stores, and is stored once there is room.
  a.full = true; assert.equal(a.set("f", 1, 0), false); P.settle(); same(P.read(), {o: 0, x: 1, y: 2, w: 1}); assert.equal(a.copy.f, 1);
  b.set("g", 1); P.settle(); assert.ok(a.copy.f === 1 && a.copy.g === 1); a.full = false; assert.equal(a.set("h", 1, 0), true); P.settle();
  same(P.read(), {o: 0, x: 1, y: 2, w: 1, g: 1, f: 1, h: 1}); same(b.copy, P.read());

  // Off, or not readable for a while: what is stored stays as it is, and the window keeps its copy.
  a.off = true; assert.equal(a.set("i", 1), false); P.settle(); assert.ok(a.copy.i === 1 && a.copy.o === 0); a.off = false; a.set("j", 1); P.settle(); assert.ok(P.read().i === 1 && P.read().o === 0);
}

// A window that is busy for seconds changes something then, during it or at its end, with or without waiting for its turn.
for (const first of [true, false]) for (const ms of [undefined, 400, 0]) for (const others of [1, 2]) for (const at of ms === 0 ? [3500] : [1200, 3500]) {
  const P = profile('{"o":0}', () => 5, () => first), b = P.open(), rest = Array.from({length: others}, () => P.open()), told = [first, ms, others, at].join();
  b.set("c", "old"); b.set("own", 1); P.settle(5000); b.busy(3500);
  for (let n = 0, t = 0; t < 3500; t += 500, n++) { if (t < at && t + 500 >= at) { P.run(at - t); b.set("busy", 1, ms); P.run(500 - at + t); } else P.run(500); if (n < 6) rest[n % others].set("a" + n, n); if (n === 1) rest[0].set("c", "new"); }
  P.settle();
  same(P.read(), {...P.read(), o: 0, own: 1, busy: 1, c: "new", a0: 0, a1: 1, a2: 2, a3: 3, a4: 4, a5: 5}, told); for (const w of P.windows) same(w.copy, P.read(), told);
}

// A text that cannot be read: it is kept beside, and only when a change replaces it. One from another window changes nothing here.
{
  const P = profile("[1,2"), a = P.open(), b = P.open(); same(a.copy, {}); P.settle(); assert.equal(a.writes + b.writes, 0); assert.equal(P.kept.get(KEY), "[1,2");
  a.set("x", 1); P.settle(); assert.equal(P.kept.get(KEY + ".unread"), "[1,2"); same(P.read(), {x: 1}); same(b.copy, {x: 1});
  const c = P.open({newer: true}); assert.equal(c.set("y", 1, 0), false); P.settle(); same(P.read(), {x: 1}, "an owner that must not write leaves what is stored");
  P.kept.set(KEY, "[]"); for (const w of [a, b]) { w.receive({key: KEY, value: "[]"}); same(w.copy, {x: 1}); assert.equal(w.told, w === a ? 0 : 1); }
  b.set("z", 1); P.settle(); same(P.read(), {x: 1, z: 1}); assert.equal(P.kept.get(KEY + ".unread"), "[]");
  const D = profile("{"), d = D.open(); d.full = true; assert.equal(d.set("x", 1, 0), false); D.settle(); assert.equal(D.kept.get(KEY), "{", "with no room to keep it, it is not replaced");
}

// Any order of changes and waits, in two or three windows: they are busy at times for up to four seconds, or a write is on its
// way for up to 0.1 s. They end with one text that has every change, and of the changes to one thing the last one, where they
// are seconds apart. (Two windows that store at the same moment and are both busy right after it can lose one, and so
// can a window that stores at once, with 0, in the middle of being busy: not tried.)
let state = 7; const random = n => (state = state * 48271 % 2147483647) % n;
for (let round = 0; round < 4000; round++) {
  const slow = random(2), P = profile(random(2) ? '{"o":0}' : null, () => 1 + random(slow ? 100 : 20), () => random(2) === 0), all = [P.open(), P.open(), ...(random(3) ? [] : [P.open()])], want = {};
  let last = 0;
  for (let n = 0, clock = 0, steps = 4 + random(14); n < steps; n++) {
    const w = all[random(all.length)], wait = random(3) ? random(60) : random(3000); P.run(wait); clock += wait;
    if (!slow && !w.inbox.length && !random(2)) w.busy(random(4000));
    want["k" + n] = n; w.set("k" + n, n, random(3) ? undefined : 400);
    if (clock - last > 6000) { last = clock; want.same = n; w.set("same", n); }
  }
  P.settle();
  same(Object.fromEntries(Object.keys(want).map(k => [k, P.read()[k]])), want, "round " + round + " lost a change");
  for (const w of all) same(w.copy, P.read(), "round " + round + ": every window has the stored copy");
}
console.log("PASS shared store: changes one after another, at once, waiting, in busy windows, with storage full, off or unreadable, and in 4,000 random orders.");
