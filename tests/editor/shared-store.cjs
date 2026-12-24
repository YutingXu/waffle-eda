"use strict";
// WaffleShared (theme.js): no window loses a change that another window makes to the same stored text.
// The windows here share storage as browsers do: a write shows at once in its own window and reaches the others a moment
// later, in the order the profile received them, and a window with a write still under way keeps its own text until then.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = new vm.Script(fs.readFileSync(path.join(__dirname, "../../app/shell/prefs-theme-i18n/theme.js"), "utf8"));
const KEY = "atrium.test.shared";

function profile(text) {
  let now = 1e6;
  const kept = new Map(text == null ? [] : [[KEY, text]]), windows = [], line = [];
  function open(o = {}) {
    const seen = new Map(kept), waiting = [], on = {}, w = {full: false, off: false, writes: 0, told: 0, copy: {}, waiting: {}};
    const put = (key, value) => {
      if (w.off) throw Error("off"); if (w.full && value != null) throw Error("full");
      if ((seen.get(key) ?? null) === value) return;
      if (value == null) seen.delete(key); else seen.set(key, value);
      w.writes++; w.waiting[key] = (w.waiting[key] || 0) + 1; line.push({from: w, key, value});
    };
    const g = {Date: {now: () => now}, localStorage: {getItem(k) { if (w.off) throw Error("off"); return seen.get(k) ?? null; }, setItem: (k, v) => put(k, String(v)), removeItem: k => put(k, null)},
      addEventListener: (type, fn) => (on[type] ||= []).push(fn), setTimeout: (fn, ms) => { const t = {fn, ms}; waiting.push(t); return t; }, clearTimeout: t => { const i = waiting.indexOf(t); if (i >= 0) waiting.splice(i, 1); }};
    vm.createContext(g); source.runInContext(g);
    w.receive = m => {
      if (m.from === w) { w.waiting[m.key]--; return; }
      if (!w.waiting[m.key]) { if (m.value == null) seen.delete(m.key); else seen.set(m.key, m.value); }
      for (const fn of on.storage || []) fn({key: m.key, newValue: m.value});
    };
    w.wait = ms => { const due = waiting.filter(t => t.ms <= ms); for (const t of due) { g.clearTimeout(t); t.fn(); } return due.length > 0; };
    w.leave = () => { for (const fn of on.pagehide || []) fn(); };
    w.shared = g.WaffleShared(KEY, {read(t) { const o = t == null ? {} : JSON.parse(t); if (Array.isArray(o)) throw Error("a list"); w.copy = {...o}; },
      text: () => o.newer ? undefined : Object.keys(w.copy).length ? JSON.stringify(w.copy) : null, changed() { w.told++; }});
    w.shared.sync();
    w.set = (k, v, ms) => w.shared.change(() => { if (v == null) delete w.copy[k]; else w.copy[k] = v; }, ms);
    windows.push(w); return w;
  }
  // The profile takes the next write in line and tells every window.
  function next() {
    const m = line.shift(); if (!m) return false;
    if (m.value == null) kept.delete(m.key); else kept.set(m.key, m.value);
    for (const w of windows) w.queue ? w.queue.push(m) : w.receive(m);
    return true;
  }
  return {open, next, kept, windows, pass: ms => { now += ms; }, // Until nothing is on its way, with the short waits that follow another window's write. Then a while passes.
    settle(rest = 2000) { let n = 0; do while (line.length) { for (let k = line.length; k--;) next(); for (const w of windows) w.wait(0); assert.ok(++n < 50, "the windows stop writing"); } while (now += 50, windows.some(w => w.wait(50))); now += rest; return n; }, read: () => JSON.parse(kept.get(KEY) ?? "{}")};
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

  // A window that was busy for seconds writes before it has heard of the other's change.
  b.queue = []; a.set("late", 1); P.settle(3000); b.set("busy", 1); while (b.queue.length) b.receive(b.queue.shift()); b.queue = null; P.settle();
  assert.ok(P.read().late === 1 && P.read().busy === 1); same(a.copy, P.read()); same(b.copy, P.read()); a.set("late"); a.set("busy"); P.settle();

  // A write that arrives between the change and its own, delayed, write.
  P = profile('{"o":0}'); a = P.open(); b = P.open();
  a.set("x", 1, 400); b.set("y", 2); P.settle(); same(a.copy, {o: 0, x: 1, y: 2}); same(P.read(), {o: 0, y: 2}); a.wait(400); P.settle(); same(P.read(), {o: 0, x: 1, y: 2});
  a.set("w", 1, 400); a.leave(); P.settle(); assert.equal(P.read().w, 1, "a waiting change is stored when the window goes");

  // Full: the change stays in its window, is made again on what another window stores, and is stored once there is room.
  a.full = true; assert.equal(a.set("f", 1), false); same(P.read(), {o: 0, x: 1, y: 2, w: 1}); assert.equal(a.copy.f, 1);
  b.set("g", 1); P.settle(); assert.ok(a.copy.f === 1 && a.copy.g === 1); a.full = false; assert.equal(a.set("h", 1), true); P.settle();
  same(P.read(), {o: 0, x: 1, y: 2, w: 1, g: 1, f: 1, h: 1}); same(b.copy, P.read());

  // Off, or not readable for a while: what is stored stays as it is, and the window keeps its copy.
  a.off = true; assert.equal(a.set("i", 1), false); a.shared.sync(); assert.ok(a.copy.i === 1 && a.copy.o === 0); a.off = false; a.set("j", 1); P.settle(); assert.ok(P.read().i === 1 && P.read().o === 0);
}

// A text that cannot be read: it is kept beside, and only when a change replaces it. One from another window changes nothing here.
{
  const P = profile("[1,2"), a = P.open(), b = P.open(); same(a.copy, {}); assert.equal(P.settle(), 0); assert.equal(P.kept.get(KEY), "[1,2");
  a.set("x", 1); P.settle(); assert.equal(P.kept.get(KEY + ".unread"), "[1,2"); same(P.read(), {x: 1}); same(b.copy, {x: 1});
  const c = P.open({newer: true}); assert.equal(c.set("y", 1), false); P.settle(); same(P.read(), {x: 1}, "an owner that must not write leaves what is stored");
  P.kept.set(KEY, "[]"); for (const w of [a, b]) { w.receive({key: KEY, value: "[]"}); same(w.copy, {x: 1}); assert.equal(w.told, w === a ? 0 : 1); }
  b.set("z", 1); P.settle(); same(P.read(), {x: 1, z: 1}); assert.equal(P.kept.get(KEY + ".unread"), "[]");
  const D = profile("{"), d = D.open(); d.full = true; assert.equal(d.set("x", 1), false); D.settle(); assert.equal(D.kept.get(KEY), "{", "with no room to keep it, it is not replaced");
}

// Any order of changes, waits and deliveries, each on its way for less than a second: the windows end with one text that has every change.
let state = 7; const random = n => (state = state * 48271 % 2147483647) % n;
for (let round = 0; round < 4000; round++) {
  const P = profile(random(2) ? '{"o":0}' : null), all = [P.open(), P.open(), ...(random(3) ? [] : [P.open()])], want = new Set();
  for (const w of all) w.queue = []; // events wait for their window, as they do while it is busy
  const deliver = w => { const m = w.queue.shift(); if (m) w.receive(m); if (!w.queue.length) w.wait(0); return !!m; };
  const drain = () => { let n = 0; while (P.next() || all.some(deliver) || (P.pass(50), all.some(w => w.wait(400)))) assert.ok(++n < 2000, "the windows stop writing, round " + round); };
  for (let n = 0, steps = 4 + random(14); n < steps; n++) {
    const w = all[random(all.length)];
    P.pass(random(50));
    if (!random(9)) { drain(); P.pass(3000); }
    if (random(2)) { const k = "k" + n; want.add(k); w.set(k, n, random(3) ? 0 : 400); } else if (random(2)) P.next(); else if (random(3)) deliver(w); else w.wait(400);
  }
  drain();
  assert.deepEqual([...want].filter(k => !(k in P.read())), [], "round " + round + " lost a change");
  for (const w of all) same(w.copy, P.read(), "round " + round + ": every window has the stored copy");
}
console.log("PASS shared store: changes one after another, at once, waiting, with storage full, off or unreadable, and in 4,000 random orders.");
