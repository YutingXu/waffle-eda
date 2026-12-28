"use strict";
// A layer's instances are kept by the GPU alone once uploaded (canvas-gpu.js, instance buffers). Seeded random
// edits (objects that come, go, change in place, grow and are put in order, with several between two frames)
// are made to a layer's buffer and to one that keeps its values: after every upload, the simulated GPU memory
// of the two holds the same values and states for every live slot.
// Run: node tests/canvas/canvas-gpu-one-copy.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "pcb-appearance"]) require(appFile(m + ".js"));
const code = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8"), sceneExport = "{render, damage, stats,";
assert.ok(code.includes(sceneExport));
const context = vm.createContext({Waffle, WaffleLayers, WafflePCBAppearance});
vm.runInContext(code.replace(sceneExport, "{buffer, push, writeSlot, mark, kill, reorder, upload, trimBuffer, fanOf, slabFanOf, freePourFan, cachePourAlternate, trimPourAlternates, render, damage, stats,"), context);
const gpu = context.WaffleCanvasGPU;

// Buffer objects as bytes, with the bounds and usage WebGL2 checks.
function simulated() {
  const T = {ARRAY_BUFFER: 1, COPY_READ_BUFFER: 2, COPY_WRITE_BUFFER: 3, FLOAT: 4, SHORT: 5, DYNAMIC_DRAW: 6, STREAM_COPY: 7}, bound = {}, live = new Set(), log = {sent: 0, layouts: []};
  const at = target => { assert.ok(bound[target] && live.has(bound[target]), "a live buffer is bound"); return bound[target]; };
  const bytes = view => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  return {...T, live, log,
    createBuffer: () => { const b = {data: null}; live.add(b); return b; }, deleteBuffer: b => live.delete(b),
    createVertexArray: () => ({}), deleteVertexArray() {}, bindVertexArray() {}, enableVertexAttribArray() {}, vertexAttribDivisor() {},
    vertexAttribPointer: (loc, size, type, normalized, stride) => log.layouts.push([size, type, stride]),
    bindBuffer: (target, b) => { bound[target] = b; },
    bufferData(target, value) { if (typeof value === "number") at(target).data = new Uint8Array(value).fill(0xee); else { at(target).data = bytes(value).slice(); log.sent += value.byteLength; } },
    bufferSubData(target, offset, view, first = 0, count = view.length - first) {
      const part = bytes(view.subarray(first, first + count)), to = at(target).data;
      assert.ok(part.length === count * view.BYTES_PER_ELEMENT && offset + part.length <= to.length, "the write is within the buffer");
      to.set(part, offset); log.sent += part.length;
    },
    copyBufferSubData(from, to, a, b, n) {
      const src = at(from), dst = at(to); assert.notEqual(src, dst);
      assert.ok(a + n <= src.data.length && b + n <= dst.data.length, "the copy is within the buffers");
      dst.data.set(src.data.subarray(a, a + n), b);
    }};
}
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

function run(kind, seed, steps) {
  const r = rng(seed), stride = {seg: 8, blob: 12, tri: 4}[kind], all = [];
  const sides = [true, false].map(geometry => {
    const gl = simulated(), b = gpu.buffer(kind); b.geometry = geometry;
    return {b, gl, st: {gl}, S: {recs: new Map(), dep: new Map(), textBoxes: new Map(), reorder: new Set(), cache: {all}, fresh: []}};
  });
  const values = () => Array.from({length: stride}, (_, k) => k === 7 && kind === "seg" ? (r() < .1 ? -1 : 1) : Math.fround(r() * 100));
  let ids = 0;
  const add = (item, n) => { const list = Array.from({length: n}, values); for (const {b, S} of sides) { let first = -1; for (const v of list) { const s = gpu.push(b, v, item, item.net); if (first < 0) first = s; } S.recs.set(item.id, [[b, first, n]]); } };
  const kill = item => { for (const {S} of sides) gpu.kill(S, item.id); };
  const pick = () => all[Math.floor(r() * all.length)];
  const ops = {
    comes() { const item = {id: "i" + ids++, net: 1 + Math.floor(r() * 9)}; all.push(item); add(item, 1 + Math.floor(r() * 5)); },
    "comes in the middle"() { const item = {id: "i" + ids++, net: 2}; all.splice(Math.floor(r() * all.length), 0, item); add(item, 1 + Math.floor(r() * 3)); return true; },
    goes() { if (all.length < 8) return; const item = pick(); all.splice(all.indexOf(item), 1); kill(item); },
    grows() { const item = pick(), n = sides[0].S.recs.get(item.id)[0][2]; kill(item); add(item, n + 1); return true; },
    "changes in place"() { const item = pick(), n = sides[0].S.recs.get(item.id)[0][2], list = Array.from({length: n}, values);
      for (const {b, S} of sides) list.forEach((v, k) => gpu.writeSlot(b, S.recs.get(item.id)[0][1] + k, v, item, item.net)); },
    "takes a state"() { const item = pick(); for (const {b, S} of sides) { const s = S.recs.get(item.id)[0][1]; b.st[2 * s] = 1; b.st[2 * s + 1] = 4000; gpu.mark(b, s); } },
    many() { for (let k = 0; k < 90; k++) ops.comes(); }};
  for (let k = 0; k < 300; k++) ops.comes();
  for (const {b} of sides) gpu.trimBuffer(b);
  let frames = 0, grown = 0, ordered = 0, cap = 0;
  const frame = () => {
    for (const {st, b} of sides) gpu.upload(st, b);
    const [one, two] = sides, a = one.b, z = two.b;
    assert.equal(a.f, null, "a layer's values are not kept beside the GPU's");
    assert.ok(z.f, "the reference keeps them");
    assert.equal(one.gl.live.size, 2, "no buffer is left behind");
    assert.equal(a.n, z.n); assert.deepEqual(a.own.slice(0, a.n), z.own.slice(0, z.n)); assert.equal(a.arcs?.size || 0, z.arcs?.size || 0);
    const read = ({b}) => [new Float32Array(b.gl.data.buffer.slice(0)), new Int16Array(b.gst.data.buffer.slice(0))], [av, as] = read(one), [zv, zs] = read(two);
    for (let s = 0; s < a.n; s++) {
      assert.deepEqual([as[2 * s], as[2 * s + 1]], [zs[2 * s], zs[2 * s + 1]], "state of slot " + s);
      if (!a.own[s]) { assert.ok(!a.arcs?.has(s), "a dead slot is no arc"); continue; }
      for (let q = s * stride; q < (s + 1) * stride; q++) if (av[q] !== zv[q]) assert.fail(kind + ", frame " + frames + ": slot " + s + " holds " + av[q] + ", not " + zv[q]);
      if (kind === "seg") assert.equal(!!a.arcs?.has(s), av[s * stride + 7] < 0, "the arcs are the slots drawn as arcs");
    }
    if (a.glCap > cap) { if (cap) grown++; cap = a.glCap; }
    frames++;
  };
  frame();
  const first = sides[0].gl.log.sent;
  ops["changes in place"](); frame();
  assert.ok(sides[0].gl.log.sent - first < first / 20, "an edit sends its own slots");
  for (let k = 0; k < steps; k++) {
    const names = Object.keys(ops), name = r() < .02 ? "many" : names[Math.floor(r() * (names.length - 1))];
    if (ops[name]()) { for (const {S, b} of sides) { S.reorder.add(b); gpu.reorder(S); } ordered++; }
    if (r() < .5) frame();
  }
  frame();
  assert.ok(grown && ordered > 20 && frames > steps / 3);
  assert.deepEqual(sides[0].gl.log.layouts, sides[1].gl.log.layouts);
  return frames;
}
let frames = 0;
for (const kind of ["seg", "blob", "tri"]) for (const seed of [1, 2, 3]) frames += run(kind, seed, 500);

// Empty buffers hold zero slots until first push, and net indices promote from Uint16 to Int32 above 65535.
{
  const b = gpu.buffer("tri");
  assert.equal(b.cap, 0);
  gpu.push(b, [1, 2, 0, 0], {id: "a"}, 42);
  assert.equal(b.net.BYTES_PER_ELEMENT, 2);
  assert.equal(b.net[0], 42);
  gpu.push(b, [3, 4, 0, 0], {id: "b"}, 70000);
  assert.equal(b.net.BYTES_PER_ELEMENT, 4);
  assert.deepEqual([b.net[0], b.net[1]], [42, 70000]);
}

// Pour slab pooling packs many small/medium pours into shared 16-bit slabs while enforcing WebGL2's
// ELEMENT_ARRAY_BUFFER target-separation rule and matching standalone fanOf vertex/index data exactly.
{
  const T = {ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2, COPY_READ_BUFFER: 3, COPY_WRITE_BUFFER: 4,
    FLOAT: 5, UNSIGNED_SHORT: 6, UNSIGNED_INT: 7, STATIC_DRAW: 8, DYNAMIC_DRAW: 9, STREAM_COPY: 10};
  const bound = {}, liveBufs = new Set(), liveVaos = new Set();
  const gl = {
    ...T,
    createBuffer: () => { const b = {data: null, kind: null}; liveBufs.add(b); return b; },
    deleteBuffer: b => liveBufs.delete(b),
    createVertexArray: () => { const v = {}; liveVaos.add(v); return v; },
    deleteVertexArray: v => liveVaos.delete(v),
    bindVertexArray() {}, enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    bindBuffer(target, b) {
      if (b) {
        const isElem = target === T.ELEMENT_ARRAY_BUFFER;
        if (b.kind == null) b.kind = isElem ? "elem" : "array";
        else assert.equal(b.kind, isElem ? "elem" : "array", "WebGL2 forbids binding ELEMENT_ARRAY_BUFFER to non-element targets");
      }
      bound[target] = b;
    },
    bufferData(target, value) {
      const b = bound[target]; assert.ok(b && liveBufs.has(b));
      b.data = typeof value === "number" ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    },
    bufferSubData(target, offset, view) {
      const b = bound[target]; assert.ok(b && liveBufs.has(b));
      const src = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      assert.ok(offset + src.length <= b.data.length);
      b.data.set(src, offset);
    },
    copyBufferSubData(from, to, a, b, n) {
      const src = bound[from], dst = bound[to];
      assert.ok(src && dst && src !== dst && src.kind === "array" && dst.kind === "array");
      dst.data.set(src.data.subarray(a, a + n), b);
    }
  };
  const st = {gl, pourSlabs: new Set(), openSlab: new Map(), pourAlternates: new Map(), stats: {pourBytes: 0, pourCacheBytes: 0}};
  const fans = [];
  for (let i = 0; i < 80; i++) {
    const x = i * 2, ring = new Float64Array([x, 0, x + 1, 0, x + 1, 1, x, 1]);
    const ref = gpu.fanOf(gl, [ring], true);
    const slabFan = gpu.slabFanOf(st, [ring], true, -1);
    const refV = new Float32Array(ref.vb.data.buffer), refI = new Uint16Array(ref.ib.data.buffer);
    const slabV = new Float32Array(slabFan.vb.data.buffer, slabFan.vBase * 12, refV.length);
    const slabI = new Uint16Array(slabFan.ib.data.buffer, slabFan.indexByteOffset, refI.length);
    assert.deepEqual(Array.from(slabV), Array.from(refV));
    assert.deepEqual(Array.from(slabI), Array.from(refI, idx => idx + slabFan.vBase));
    gl.deleteBuffer(ref.vb); gl.deleteBuffer(ref.ib); gl.deleteVertexArray(ref.vao); gl.deleteVertexArray(ref.evao);
    fans.push(slabFan);
  }
  assert.equal(liveBufs.size, 2, "80 base pours share 1 slab (1 VB + 1 IB)");
  assert.equal(liveVaos.size, 2, "80 base pours share 1 slab (1 VAO + 1 eVAO)");
  const baseBytes = st.stats.pourBytes;
  assert.ok(baseBytes > 0);
  // Transient LOD alternates pack into a separate slab bucket so trimming alternates frees their GPU bytes even while base pours stay live.
  for (let i = 0; i < 10; i++) {
    const x = i * 2, ring = new Float64Array([x, 0, x + 1, 0, x + 1, 1, x, 1]);
    const altFan = gpu.slabFanOf(st, [ring], true, 5);
    gpu.cachePourAlternate(st, {id: "r" + i}, {level: 5, fan: altFan});
  }
  assert.equal(liveBufs.size, 4, "LOD alternates use a separate slab from permanent base pours");
  assert.ok(st.stats.pourBytes > baseBytes);
  gpu.trimPourAlternates(st, 0);
  assert.equal(liveBufs.size, 2, "trimPourAlternates frees LOD alternate slab buffers while base pours remain live");
  assert.equal(liveVaos.size, 2, "trimPourAlternates frees LOD alternate slab VAOs");
  assert.equal(st.stats.pourBytes, baseBytes, "pourBytes returns to baseBytes after trimming LOD alternates");
  for (const f of fans) gpu.freePourFan(st, f);
  assert.equal(liveBufs.size, 0, "dropping all fans frees slab buffers");
  assert.equal(liveVaos.size, 0, "dropping all fans frees slab VAOs");
  assert.equal(st.stats.pourBytes, 0, "pourBytes returns to zero");
}
console.log("PASS a layer kept by the GPU alone holds what a kept copy would (" + frames + " frames) + pour slab pooling");
