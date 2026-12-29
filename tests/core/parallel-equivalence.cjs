"use strict";
// Serial vs parallel / flattened paths: KiCad fracture & UUID v5, and parallel Repour All.
const {assert, load, lcg31, signedArea, rect, benchBoard, withGlobals} = require("../support/kernel-test.cjs");
load("model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms",
  "component-classes", "pcb-pours", "polygon-pour", "rules", "pcb-text-rich", "pcb-text", "pcb-draw", "zip", "kicad-export");
require("../pcb/dense-board.js"); try { require("../../app/engine-core.js"); } catch { /* JS core */ }
const PP = WafflePolygonPour, apply = (x, o) => PP.apply(x.d, x.defs, {project: x.p, ...o}), par = (x, pool, o) => PP.repourParallel(x.d, x.defs, {project: x.p, ...o}, pool);

function fractureRef(rings) {
  const list = rings.filter(r => r.length >= 3); if (!list.length) return null;
  let o = 0; for (let i = 1; i < list.length; i++) if (Math.abs(signedArea(list[i])) > Math.abs(signedArea(list[o]))) o = i;
  let outer = list[o].slice(); if (signedArea(outer) < 0) outer.reverse();
  const minX = r => r.reduce((m, p) => Math.min(m, p[0]), Infinity);
  const holes = list.filter((_, i) => i !== o).map(r => { const h = r.slice(); if (signedArea(h) > 0) h.reverse(); return h; }).sort((a, b) => minX(a) - minX(b));
  for (const h of holes) {
    let mi = 0; for (let i = 1; i < h.length; i++) if (h[i][0] < h[mi][0] || h[i][0] === h[mi][0] && h[i][1] < h[mi][1]) mi = i;
    const M = h[mi]; let best = null;
    for (let i = 0; i < outer.length; i++) {
      const p = outer[i], q = outer[(i + 1) % outer.length]; if ((p[1] > M[1]) === (q[1] > M[1])) continue;
      const x = p[0] + (M[1] - p[1]) * (q[0] - p[0]) / (q[1] - p[1]); if (x <= M[0] && (!best || x > best.x)) best = {x, i};
    }
    if (!best) continue;
    const I = [best.x, M[1]]; outer = [...outer.slice(0, best.i + 1), I, ...h.slice(mi), ...h.slice(0, mi), M, I, ...outer.slice(best.i + 1)];
  }
  return outer;
}
const text = r => r === null ? "null" : r.map(p => p[0] + "," + p[1]).join(" "), rnd = lcg31(7);
const sq = (x, y, s) => rect(x, y, x + s, y + s), dm = (x, y, s) => [[x, y - s], [x + s, y], [x, y + s], [x - s, y]];
const cases = [[sq(0, 0, 10), sq(2, 2, 2).reverse(), sq(6, 6, 2), sq(2, 6, 1)], [sq(0, 0, 1)], [], [[[0, 0], [1, 1]]]];
for (const n of [3, 8, 20]) {
  const r = [sq(0, 0, n * 3 + 2)];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) r.push((i + j) % 3 ? sq(1 + i * 3, 1 + j * 3, 1.5) : dm(2 + i * 3, 2 + j * 3, .7));
  cases.push(r);
}
for (let c = 0; c < 40; c++) {
  const r = [c % 2 ? sq(0, 0, 50) : [[0, 0], [50, 0], [50, 20], [30, 25], [50, 30], [50, 50], [0, 50], [10, 25]]];
  for (let k = 5 + Math.floor(rnd() * 60); k--;) {
    const x = Math.round(rnd() * 24) * 2, y = Math.round(rnd() * 24) * 2, s = 1 + Math.floor(rnd() * 2) * .5;
    r.push(rnd() < .5 ? sq(x, y, s) : dm(x + 1, y + 1, s / 2));
  }
  cases.push(r);
}
{
  const f = benchBoard(40, [["Top", "GND", [0, 0, .5, 1]], ["Top", "VCC", [.5, 0, 1, 1]], ["Bottom", "GND", [0, 0, 1, .5]], ["Bottom", "N3", [.1, .1, .4, .3]]]
    .map(r => [...r, {removeDeadCopper: false}]), "Fracture");
  apply(f); let holes = 0;
  for (const reg of f.d.pcbDrawing.pours) {
    const rings = WafflePCBPours.contours(reg).map(xy => Array.from({length: xy.length / 2}, (_, i) => [xy[i * 2], xy[i * 2 + 1]]));
    holes += rings.length - 1; cases.push(rings);
  }
  assert.ok(holes > 100);
}
for (const [n, c] of cases.entries()) assert.equal(text(WaffleKiCadFootprint.fracture(c)), text(fractureRef(c)), "f" + n);
{
  const enc = new TextEncoder(), ns = Uint8Array.from([0x27, 0x77, 0xf2, 0x22, 0x74, 0x9b, 0x46, 0x85, 0xa1, 0xd8, 0x49, 0x96, 0xd0, 0xfa, 0x58, 0x21]), rol = (x, n) => (x << n) | (x >>> (32 - n));
  const ref = name => {
    const t = enc.encode(name), len = 16 + t.length, inp = new Uint8Array(Math.ceil((len + 9) / 64) * 64), vw = new DataView(inp.buffer);
    inp.set(ns); inp.set(t, 16); inp[len] = 128; vw.setUint32(inp.length - 4, len * 8);
    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0], w = new Int32Array(80);
    for (let p = 0; p < inp.length; p += 64) {
      for (let i = 0; i < 16; i++) w[i] = vw.getInt32(p + i * 4);
      for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let [a, b, c, d, e] = h;
      for (let i = 0; i < 80; i++) {
        const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
        const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6, tmp = (rol(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rol(b, 30); b = a; a = tmp;
      }
      [a, b, c, d, e].forEach((v, i) => h[i] = (h[i] + v) | 0);
    }
    const bytes = new Uint8Array(16), v = new DataView(bytes.buffer); for (let i = 0; i < 4; i++) v.setInt32(i * 4, h[i]);
    bytes[6] = bytes[6] & 15 | 80; bytes[8] = bytes[8] & 63 | 128;
    const x = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  };
  for (const s of ["", "a", "x".repeat(47), "x".repeat(48), "y".repeat(55), "z".repeat(56), "w".repeat(119), "v".repeat(300), "Ω board \u001f id/segment/3", "\u{1F600}" + "q".repeat(70),
    ...Array.from({length: 400}, (_, i) => "doc-" + i + "\u001f" + "item".repeat(i % 37) + "/pad/" + i)]) assert.equal(WaffleKiCadRecords.uid(s), ref(s));
}

require("../support/async-suite.cjs")(async () => {
  const layout = [["Top", "GND", [0, 0, .5, 1]], ["Top", "VCC", [.5, 0, 1, 1]], ["Bottom", "GND", [0, 0, 1, .5]], ["Bottom", "VCC", [0, .5, 1, 1]],
    ...[0, 1, 2, 3, 4, 5].map(j => [j % 2 ? "Top" : "Bottom", "N" + j, [.03 + j * .15, .04, .14 + j * .15, .15]]),
    ["Inner 1", "GND", [0, 0, 1, 1]], ["Top", "", [.4, .4, .6, .6]], ["Top", "GND", [.45, .7, .55, .8]], ["Bottom", "N7", [.6, .6, .9, .9], {fillMode: "hatched"}]]
    .map(([l, n, o, ex], j) => [l, n, o, {removeDeadCopper: j % 3 === 0, ...ex}]);
  const rnd2 = lcg31(11), json = d => JSON.stringify(d.pcbDrawing);
  const shuffledPool = (size = 4) => { const w = []; return {size, available: true, run: task => new Promise((ok, no) => { w.push([task, ok, no]);
    setTimeout(() => { const [t, yes, nope] = w.splice(Math.min(w.length - 1, Math.floor(rnd2() * w.length)), 1)[0]; try { yes(PP._internal.core.solve(t)); } catch (e) { nope(e); } }, 0); })}; };
  const cloneB = a => { const p = JSON.parse(JSON.stringify(a.p)); return {p, d: p.documents[0], defs: new Map(p.library.map(x => [x.id, x]))}; };
  for (const [size, polys, label] of [[40, layout, "40"], [24, layout.slice(0, 4), "24"], [60, layout.slice(0, 10), "60"]]) {
    const a = benchBoard(size, polys), b = cloneB(a), c = cloneB(a), ej = cloneB(a);
    apply(a); PP.pourDependencies(b.d, b.defs, PP.polygons(b.d), {project: b.p});
    apply(b, {result: await par(b, shuffledPool())}); apply(c, {result: await par(c, null)});
    withGlobals({WaffleEngine: undefined}, () => apply(ej, {reuse: false}));
    assert.deepEqual([json(b.d), json(c.d), json(ej.d)], [json(a.d), json(a.d), json(a.d)], label);
    for (const n of [1, 2, 8]) {
      const e = cloneB(a); if (n === 2) PP.noteView([0, 0, 10, 10], 4, e.d);
      apply(e, {result: await par(e, shuffledPool(n))}); PP.noteView([-1e9, -1e9, 1e9, 1e9], 1, null); assert.equal(json(e.d), json(a.d), label + ":" + n);
    }
    const ids = PP.polygons(a.d).filter((_, k) => k % 2).map(x => x.id);
    for (const x of [a, b]) for (const it of x.d.items) if (it.kind === "via") { it.x += .05; break; }
    apply(a, {only: ids}); apply(b, {only: ids, result: await par(b, shuffledPool(), {only: ids})}); assert.equal(json(b.d), json(a.d), label + ":partial");
  }
  const slotted = (size, cold) => {
    const home = new Map(), jobs = new Array(size).fill(0), seen = new Set(), log = {posts: 0, moves: 0, doubled: 0, used: new Set()};
    const kOf = r => r.id + ":" + r.stage + (r.part ? "j" : ""), hOf = r => { const k = kOf(r); if (!home.has(k)) home.set(k, 0); return k; };
    return {size, available: true, busy: true, log, gather: () => { for (const k of home.keys()) home.set(k, 0); }, slotFor: r => home.get(hOf(r)),
      free: i => jobs[i] === 0, left: i => jobs[i] ? 40 : 0, cost: r => seen.has(kOf(r)) ? {warm: 5, cold} : {warm: -1, cold: -1},
      run(task, _t, _p, _r, route, to) {
        const k = hOf(route); if (to != null && to !== home.get(k)) { log.moves++; home.set(k, to); }
        const at = home.get(k); log.posts++; log.used.add(at); if (jobs[at]) log.doubled++; jobs[at]++;
        return new Promise((ok, no) => setTimeout(() => { jobs[at]--; seen.add(k); try { ok(PP._internal.core.solve(task)); } catch (e) { no(e); } }, 1));
      }};
  };
  const a = benchBoard(40, layout); apply(a);
  for (const cold of [1, 30, 1e9]) {
    const pool = slotted(4, cold);
    for (let round = 0; round < 2; round++) {
      if (round) pool.gather(); const b = cloneB(a), mv = pool.log.moves;
      apply(b, {result: await par(b, pool, {reuse: false})});
      assert.deepEqual([json(b.d), pool.log.doubled], [json(a.d), 0]);
      assert.ok(!round ? pool.log.used.size > 1 : cold < 1e9 ? pool.log.moves > mv : pool.log.moves === mv);
    }
  }
  console.log("PASS parallel-equivalence");
});
