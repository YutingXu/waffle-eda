// The standalone kernel instance is also serialised into the pour workers. All its dependencies
// travel with the selected module, so workers need no fetch or filesystem access.
function createWaffleEngine(kind, base64, mode = "auto", asyncCompile = false) {
  const stats = {calls: 0, fallbacks: 0, retired: 0};
  let api = null, memory = null, compiled = null, failure = null, ready = null, idle = null, retired = null;

  function decode(text) {
    if (typeof atob === "function") {
      const s = atob(text), out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    }
    const table = new Uint8Array(128);
    for (let i = 0; i < 64; i++) table["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
    const clean = text.replace(/=+$/, ""), out = new Uint8Array(clean.length * 3 >> 2);
    let bits = 0, value = 0, n = 0;
    for (let i = 0; i < clean.length; i++) {
      value = value << 6 | table[clean.charCodeAt(i) & 127]; bits += 6;
      if (bits >= 8) { bits -= 8; out[n++] = value >> bits & 255; }
    }
    return out;
  }
  function accept(instance, module) {
    const e = instance.exports;
    if (!(e.memory instanceof WebAssembly.Memory) || e.engine_version() !== 8) throw Error("Unsupported Waffle engine module");
    api = e; memory = e.memory; compiled = module;
  }
  if (base64 && mode !== "js") {
    try {
      const bytes = decode(base64);
      if (asyncCompile && typeof WebAssembly.instantiate === "function")
        ready = WebAssembly.instantiate(bytes, {}).then(r => accept(r.instance, r.module)).catch(e => { failure = e; });
      else {
        const module = new WebAssembly.Module(bytes);
        accept(new WebAssembly.Instance(module, {}), module);
      }
    } catch (error) { failure = error; }
  }

  // Typed views over a fresh buffer: memory may have grown since the last call.
  const f64 = (address, n) => new Float64Array(memory.buffer, address >>> 0, n);
  const u32 = (address, n) => new Uint32Array(memory.buffer, address >>> 0, n);
  const u16 = (address, n) => new Uint16Array(memory.buffer, address >>> 0, n);
  const i32 = (address, n) => new Int32Array(memory.buffer, address >>> 0, n);
  const u8 = (address, n) => new Uint8Array(memory.buffer, address >>> 0, n);
  // A trap (out of memory, a bug) may leave the module's heap inconsistent: stop using it.
  function refuse(error) {
    stats.fallbacks++;
    if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
      api = memory = compiled = null;
      failure = String(error.message || error);
    }
    return null;
  }

  // Size caps (the module checks them again): beyond these the JS fallback runs.
  const EMPTY = new Int32Array(0);
  const RETAINED_MAX = 32 * 1024 * 1024, IDLE_RETAINED_MAX = 2 * 1024 * 1024, IDLE_MS = 2000;

  // An instance cannot shrink its linear memory, but its compiled module can start a fresh one. After
  // a pour solve or a large broad phase (refused or completed) that left more than RETAINED_MAX, the
  // next call starts a fresh instance, so the thread does not keep the memory of its largest solve
  // (AFC v4: 156 MiB on the page after Repour All), and the JS fallback has room. Nothing reads the
  // old memory afterwards: every view over it is made within one call and every result is a copy.
  function retire() {
    if (memory.buffer.byteLength <= RETAINED_MAX) return false;
    api = memory = null; stats.retired++;
    try { accept(new WebAssembly.Instance(compiled, {}), compiled); }
    catch (error) {
      compiled = null;
      failure = String(error.message || error);
    }
    return true;
  }
  // After each call: a thread without another call for IDLE_MS gives up what smaller calls grew too.
  // The memory of a retired instance returns only at the thread's next collection, so
  //   * not after each call: a busy thread would hold many retired instances;
  //   * not later: Chrome collects a worker once, about five seconds after its last work, and what is
  //     retired after that stays until the thread works again;
  //   * one at a time: while the last one waits for its collection, the instance stays.
  // One timer looks back once per IDLE_MS, so a call costs a comparison, not a timer, and an instance
  // goes between one and two IDLE_MS after its last call. A host that cannot cancel a timer has none,
  // or waits for it before it exits (the JavaScriptCore shell): it gets no timer. The fresh instance
  // is made first: an idle thread that cannot have one keeps the instance it has.
  function rest() {
    if (idle !== null || !memory || memory.buffer.byteLength <= IDLE_RETAINED_MAX || typeof clearTimeout !== "function") return;
    const seen = stats.calls;
    idle = setTimeout(() => {
      idle = null;
      if (stats.calls !== seen) rest();
      else if (!retired?.deref()) {
        const old = memory;
        try { accept(new WebAssembly.Instance(compiled, {}), compiled); } catch { return; }
        retired = new WeakRef(old); stats.retired++;
      }
    }, IDLE_MS);
    idle?.unref?.(); // Node: an idle instance does not keep the process alive
  }
  // MAX_POUR_VALUES also bounds the reassembled component records (componentWords; pour.rs
  // MAX_COMPONENT_WORDS): polygon-pour.js stops a partitioned solve as soon as it passes it.
  const MAX_POUR_VALUES = 64 * 1024 * 1024, MAX_ANCHORS = 4_000_000, MAX_KEY_UNITS = 16 * 1024 * 1024;

  // Airwires of every net (connectivity.js airwireEdges) in one call. `nets` holds each net's
  // islands (arrays of entities with kind and anchors [{at, id, label, key}]); `names` the net
  // names. Returns one array of airwires per net, exactly as airwireEdges builds them, or null.
  function airwires(nets, names) {
    if (!api) return null;
    stats.calls++;
    try {
      const anchors = [], island = [], meta = [];
      let units = 0;
      for (const islands of nets) {
        const start = anchors.length;
        if (islands.length >= 2) islands.forEach((group, index) => {
          let pads = false;
          for (const e of group) if (e.kind === "pad") { pads = true; break; }
          for (const e of group) if (!pads || e.kind === "pad") for (const a of e.anchors) {
            anchors.push(a); island.push(index); units += a.key.length;
          }
        });
        meta.push(anchors.length - start, islands.length >= 2 ? islands.length : 0);
      }
      const n = anchors.length;
      if (!n) return nets.map(() => []);
      if (n > MAX_ANCHORS || units > MAX_KEY_UNITS) return refuse();
      const pXY = api.in_f64(0, 2 * n), pIsland = api.in_u32(0, n), pMeta = api.in_u32(1, meta.length),
        pOffsets = api.in_u32(2, n + 1), pUnits = api.in_u16(0, units);
      if (!pXY || !pIsland || !pMeta || !pOffsets || !pUnits) return refuse();
      const xy = f64(pXY, 2 * n), offsets = u32(pOffsets, n + 1), text = u16(pUnits, units);
      u32(pIsland, n).set(island); u32(pMeta, meta.length).set(meta);
      let o = 0;
      for (let i = 0; i < n; i++) {
        const a = anchors[i], key = a.key;
        xy[2 * i] = a.at[0]; xy[2 * i + 1] = a.at[1];
        offsets[i] = o;
        for (let k = 0; k < key.length; k++) text[o++] = key.charCodeAt(k);
      }
      offsets[n] = o;
      const edges = api.airwire_run();
      if (edges < 0) return refuse();
      const pairs = u32(api.out_u32(0), 2 * edges), lengths = f64(api.out_f64(0), edges), counts = u32(api.out_u32(1), nets.length);
      const out = [];
      // In the order airwireEdges gives: by length, then by the key of the two ends.
      const cmp = (x, y) => x < y ? -1 : x > y ? 1 : 0, keyOf = e => JSON.stringify([anchors[pairs[2 * e]].key, anchors[pairs[2 * e + 1]].key]);
      for (let k = 0, e = 0; k < nets.length; k++) {
        const links = [], net = names[k], order = [];
        for (let end = e + counts[k]; e < end; e++) order.push(e);
        order.sort((x, y) => lengths[x] - lengths[y] || cmp(keyOf(x), keyOf(y)));
        for (const j of order) {
          const a = anchors[pairs[2 * j]], b = anchors[pairs[2 * j + 1]];
          links.push({net, from: a.at, to: b.at, fromId: a.id, toId: b.id, fromLabel: a.label, toLabel: b.label, distance: Math.sqrt(lengths[j])});
        }
        out.push(links);
      }
      return out;
    } catch (error) {
      return refuse(error);
    } finally {
      rest();
    }
  }

  // The DRC broad phase (engine/src/pairs.rs): the pairs rules.js pairs() visits, in its order, as a
  // Uint32Array [a, b, a, b, ...] of feature indices, or null (the JS loop runs). boxes: [x0, y0,
  // x1, y1] per feature; size: the grid cell; reach: the largest gap; split (optional): where the
  // second side starts; owner (optional): a Uint32Array, an owner per feature.
  const MAX_PAIR_FEATURES = 8_000_000;
  function pairsCall(values, stride, params, owner, run) {
    if (!api) return null;
    stats.calls++;
    try {
      if (!(values instanceof Float64Array) || values.length % stride || values.length / stride > MAX_PAIR_FEATURES) return refuse();
      if (owner && (!(owner instanceof Uint32Array) || owner.length * stride !== values.length)) return refuse();
      const pV = api.in_f64(0, values.length), pP = api.in_f64(1, params.length), pO = api.in_u32(0, owner ? owner.length : 0);
      if (!pV || !pP || !pO) return refuse();
      f64(pV, values.length).set(values); f64(pP, params.length).set(params);
      if (owner) u32(pO, owner.length).set(owner);
      const n = run();
      if (n < 0) return refuse();
      const out = u32(api.out_u32(0), 2 * n).slice();
      if (values.length > 1 << 20) api.engine_reset();
      return out;
    } catch (error) {
      return refuse(error);
    } finally {
      if (memory) retire();
      rest();
    }
  }
  const gridPairs = (boxes, size, reach, split, owner) =>
    pairsCall(boxes, 4, split == null ? [size, reach] : [size, reach, split], owner, () => api.pairs_grid());

  // One polygon pour task (polygon-pour.js PourCore().solve): the same {islands, stats} the JS
  // core returns, or null. Timings in stats: tSolve is the whole call; the per-phase ones are 0.
  // task.inside (0, absent: the pour's copper; 1, 2: the last overlay of Remove Necks, of Outlines
  // Only, with K 3) names the copper predicate. Modes 4 and 5 are island shaping's per-island steps
  // (pour.rs erode, dilate): the shapes name islands (class 0 an outer ring, class 1 a hole of it),
  // task.morph the templates. Mode 4 returns per island the islands of its erosion ([{ring, holes:
  // [{closed, ring}]}]), mode 5 its grown rings.
  function pourSolve(task, mode = 0, componentData = EMPTY) {
    if (!api || mode && !api.pour_component) return null;
    stats.calls++;
    try {
      const started = typeof performance === "object" && performance.now ? performance.now() : Date.now();
      const packed = task.packed === 1, {shapes, anchors} = task;
      const ns = packed ? task.nShapes : shapes.length, na = packed ? task.nAnchors : anchors.length;
      const meta = 4 * ns + na;
      let values = 0;
      if (packed) {
        if (!(task.data instanceof Int32Array) || !(task.head instanceof Int32Array) || task.head.length !== meta) return refuse();
        values = task.data.length;
      } else {
        for (const {ring, tags} of shapes) {
          if (!(ring instanceof Int32Array) || tags != null && !(tags instanceof Int32Array)) return refuse();
          values += ring.length + (tags ? tags.length : 0);
        }
        for (const a of anchors) { if (!(a instanceof Int32Array)) return refuse(); values += a.length; }
      }
      if (values > MAX_POUR_VALUES || !Number.isInteger(task.K) || task.K < 0) return refuse();
      const inside = task.inside || 0;
      if (inside !== 0 && inside !== 1 && inside !== 2) return refuse();
      const pHeader = api.in_u32(0, 6 + meta), pData = api.in_i32(0, values), pParams = api.in_f64(0, 2);
      if (!pHeader || !pData || !pParams) return refuse();
      const header = u32(pHeader, 6 + meta), data = i32(pData, values);
      header.set([task.K, task.hasBoard ? 1 : 0, task.removeDead ? 1 : 0, ns, na, inside]);
      let h = 6, o = 0;
      const shape = (cls, sign, n, tags) => {
        if (!Number.isInteger(cls) || cls < 0 || sign !== 1 && sign !== -1 || n < 0 || tags !== -1 && tags !== n / 2) return false;
        header[h++] = cls; header[h++] = sign === -1 ? 1 : 0; header[h++] = n; header[h++] = tags < 0 ? 0 : 1;
        return true;
      };
      if (packed) {
        for (let i = 0; i < 4 * ns; i += 4)
          if (!shape(task.head[i], task.head[i + 1], task.head[i + 2], task.head[i + 3])) return refuse();
        header.set(task.head.subarray(4 * ns), h);
        data.set(task.data);
      } else {
        for (const s of shapes) {
          if (!shape(s.cls, s.sign, s.ring.length, s.tags ? s.tags.length : -1)) return refuse();
          data.set(s.ring, o); o += s.ring.length;
          if (s.tags) { data.set(s.tags, o); o += s.tags.length; }
        }
        for (const a of anchors) { header[h++] = a.length; data.set(a, o); o += a.length; }
      }
      f64(pParams, 2).set([+task.minArea, +task.minSize]);
      // Remove Necks / Outlines Only (task.morph): [mode, |t|, t, |u|, u, keep count, (|ring|, ring)...], or [0].
      const mo = task.morph, on = mo && (mo.mode === 1 || mo.mode === 2);
      let nm = 1;
      if (on) {
        const u = mo.u || EMPTY, keep = mo.keep || [];
        if (!(mo.t instanceof Int32Array) || !(u instanceof Int32Array) || !keep.every(r => r instanceof Int32Array)) return refuse();
        nm = 4 + mo.t.length + u.length; for (const r of keep) nm += 1 + r.length;
        if (nm > MAX_POUR_VALUES) return refuse();
      }
      const pMorph = api.in_i32(1, nm);
      if (!pMorph) return refuse();
      const mv = i32(pMorph, nm);
      if (!on) mv[0] = 0;
      else {
        const u = mo.u || EMPTY;let o = 0;
        mv[o++] = mo.mode; mv[o++] = mo.t.length; mv.set(mo.t, o); o += mo.t.length; mv[o++] = u.length; mv.set(u, o); o += u.length; mv[o++] = mo.keep.length;
        for (const r of mo.keep) { mv[o++] = r.length; mv.set(r, o); o += r.length; }
      }
      if (mode && mode < 4) {
        if (!(componentData instanceof Int32Array) || componentData.length > MAX_POUR_VALUES) return refuse();
        const p = api.in_i32(2, componentData.length);
        if (!p) return refuse();
        i32(p, componentData.length).set(componentData);
      }
      const status = mode ? api.pour_component(mode) : api.pour_solve();
      if (status === 0 && (mode === 1 || mode === 2)) {
        // stuck: where the ordinary split stopped ([x, y], polygon-pour.js stuckWitness), or null.
        const m = u32(api.out_u32(0), api.out_u32_len(0));
        return {edges: i32(api.out_i32(0), api.out_i32_len(0)).slice(), metrics: m.slice(0, 5), stuck: m.length > 7 && m[5] ? [m[6] | 0, m[7] | 0] : null};
      }
      if (status !== 0) return refuse();
      const out = i32(api.out_i32(0), api.out_i32_len(0));
      let at = 0;
      const ints = () => { const n = out[at++], r = out.slice(at, at + n); at += n; return r; };
      if (mode === 4 || mode === 5) {
        const parts = [];
        while (at < out.length) {
          if (mode === 5) { const rings = []; for (let n = out[at++]; n > 0; n--) rings.push(ints()); parts.push(rings); continue; }
          const islands = [];
          for (let n = out[at++]; n > 0; n--) { const ring = ints(), holes = []; for (let k = out[at++]; k > 0; k--) holes.push({closed: out[at++] === 1, ring: ints()}); islands.push({ring, holes}); }
          parts.push(islands);
        }
        return parts;
      }
      const st = u32(api.out_u32(0), 9);
      // The rings and edge tags of a solution are views of one copy of the output: a pour has
      // thousands of rings, and a copy and a buffer for each costs more than the solution's own
      // bytes (to make here, and to hand to another thread). A holder that keeps a few rings of a
      // solution and drops the rest copies those out (polygon-pour.js sameIslands).
      const whole = out.slice();
      const view = () => { const n = whole[at++], r = whole.subarray(at, at + n); at += n; return r; };
      const ring = () => ({ring: view(), tags: view()});
      const islands = [];
      for (let n = out[at++]; n > 0; n--) {
        const r = ring(), links = new Array(out[at++]), holes = [];
        for (let q = 0; q < links.length; q++) links[q] = out[at++];
        for (let h = out[at++]; h > 0; h--) holes.push(ring());
        islands.push({ring: r.ring, tags: r.tags, links, holes});
      }
      // The keys the JS core sets, in its order (faces and rays only after a complete face walk).
      const result = {passes: st[0]};
      if (st[1]) result.unresolved = true;
      Object.assign(result, {edges: st[2], tPlanar: 0, merged: st[3], tMerge: 0});
      if (st[6]) result.faceFallback = true;
      if (st[4] !== 0xffffffff) Object.assign(result, {faces: st[4], rays: st[5]});
      result.tClassify = 0;
      if (st[7]) result.brokenRings = st[7];
      Object.assign(result, {tTrace: 0, tIslands: 0, deadIslands: st[8], tDead: 0});
      result.tSolve = (typeof performance === "object" && performance.now ? performance.now() : Date.now()) - started;
      return {islands, stats: result};
    } catch (error) {
      return refuse(error);
    } finally {
      // All returned arrays own their bytes. A trap already dropped the instance.
      if (memory) retire();
      rest();
    }
  }

  // KiCad S-expression parser + fast PCB/points extractor (engine/src/kicad.rs, kicad_fast.rs).
  // flags: bit 0 = fast pts (Float64Array), bit 1 = fast PCB records, bit 2 = strip one UTF-8 BOM.
  // Returns the root array (with non-enumerable `_kPools` when fast PCB records are present),
  // `{errorCode, offset}` on syntax errors -11..-16 (formatted by single owner sexpr.js), or null to fall back to JS.
  let utf8NoBom = null;
  const isU8 = v => ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === "[object Uint8Array]";
  const KICAD_MAX_BYTES = 512 * 1024 * 1024, KICAD_MAX_STRING = 0x1fffffe8;
  const TAG_ATOM = 0, TAG_LIST = 1, TAG_PTS_F64 = 2, TAG_FP_LINE_RUN = 3, TAG_SEG_RUN = 4, TAG_VIA_RUN = 5;
  const KICAD_LAYOUT = Object.freeze({
    fpLineF64: 5,
    segF64: 5, segU32: 6, segSib: 0, segLayer: 1, segNetA: 2, segNetB: 3, segUuid: 4, segFlags: 5,
    viaF64: 4, viaU32: 7, viaSib: 0, viaLayerA: 1, viaLayerB: 2, viaNetA: 3, viaNetB: 4, viaUuid: 5, viaFlags: 6,
    none: 0xffffffff, locked: 1, micro: 2
  });
  function kicadParse(bytes, flags = 0) {
    if (!api || !api.kicad_parse || !isU8(bytes)) return null;
    if (!utf8NoBom) {
      if (typeof TextDecoder !== "function") return null;
      utf8NoBom = new TextDecoder("utf-8", {ignoreBOM: true});
    }
    const byteLength = bytes.byteLength;
    if (byteLength > KICAD_MAX_BYTES) return null;
    const largeInput = byteLength > 1 << 20;
    let retiredEarly = false;
    stats.calls++;
    try {
      const pIn = api.in_u8(0, byteLength);
      if (!pIn) return refuse();
      u8(pIn, byteLength).set(bytes);
      bytes = null;
      const status = api.kicad_parse(flags >>> 0);
      if (status <= -11 && status >= -16) {
        const offset = status === -13 ? u32(api.out_u32(0), 1)[0] : 0;
        return {errorCode: status, offset};
      }
      if (status !== 0) return refuse();
      let tape = u32(api.out_u32(0), api.out_u32_len(0));
      const tapeStart = tape[0], strCount = tape[1], fpLineCount = tape[2], segCount = tape[3], viaCount = tape[4], ptsF64Len = tape[5];
      const strBytesLen = api.out_u8_len(0);
      if (strBytesLen >= KICAD_MAX_STRING) return refuse();
      const strs = new Array(strCount);
      {
        let strText = "";
        if (strBytesLen) {
          try { strText = utf8NoBom.decode(u8(api.out_u8(0), strBytesLen)); }
          catch { /* silent: probe (host string limit; fall back cleanly without retiring instance) */
            return refuse();
          }
        }
        const strOffs = u32(api.out_u32(1), strCount + 1);
        for (let i = 0; i < strCount; i++) {
          const a = strOffs[i], b = strOffs[i + 1];
          let s = strText.slice(a, b);
          if (b - a > 12) s = (" " + s).slice(1);
          strs[i] = s;
        }
      }
      const ptsF64 = ptsF64Len ? f64(api.out_f64(0), ptsF64Len).slice() : null;
      const fpLinesF64 = fpLineCount ? f64(api.out_f64(1), fpLineCount * KICAD_LAYOUT.fpLineF64).slice() : null;
      const fpLinesU32 = fpLineCount ? u32(api.out_u32(2), fpLineCount).slice() : null;
      const segsF64 = segCount ? f64(api.out_f64(2), segCount * KICAD_LAYOUT.segF64).slice() : null;
      const segsU32 = segCount ? u32(api.out_u32(3), segCount * KICAD_LAYOUT.segU32).slice() : null;
      const viasF64 = viaCount ? f64(api.out_f64(3), viaCount * KICAD_LAYOUT.viaF64).slice() : null;
      const viasU32 = viaCount ? u32(api.out_u32(4), viaCount * KICAD_LAYOUT.viaU32).slice() : null;
      // Free oversized WASM linear memory before allocating JS AST nodes (with zero views still pointing into it).
      if (memory.buffer.byteLength > RETAINED_MAX) {
        tape = tape.slice();
        retiredEarly = retire();
      }
      let ti = tapeStart;
      function readNode() {
        const w = tape[ti++], tag = w >>> 29, n = w & 0x1fffffff;
        if (tag === TAG_ATOM) return strs[n];
        if (tag === TAG_LIST) {
          if (n === 2) return [readNode(), readNode()];
          if (n === 3) return [readNode(), readNode(), readNode()];
          if (n === 4) return [readNode(), readNode(), readNode(), readNode()];
          const out = new Array(n);
          for (let k = 0; k < n; k++) out[k] = readNode();
          return out;
        }
        if (tag === TAG_PTS_F64) { const off = tape[ti++]; return n ? ["pts", ptsF64.subarray(off, off + n * 2)] : ["pts"]; }
        if (tag === TAG_FP_LINE_RUN) return {_kRun: "fp_line", start: tape[ti++], count: n};
        if (tag === TAG_SEG_RUN) return {_kRun: "segment", start: tape[ti++], count: n};
        if (tag === TAG_VIA_RUN) return {_kRun: "via", start: tape[ti++], count: n};
        throw Error("Unknown KiCad tape tag: " + tag);
      }
      const root = readNode();
      if (fpLineCount || segCount || viaCount) {
        Object.defineProperty(root, "_kPools", {
          value: {layout: KICAD_LAYOUT, strs, fpLinesF64, fpLinesU32, segsF64, segsU32, viasF64, viasU32},
          configurable: true
        });
      }
      return root;
    } catch (error) {
      return refuse(error);
    } finally {
      if (memory) {
        const retiredNow = retire();
        if (!retiredEarly && !retiredNow && largeInput && api) api.engine_reset();
      }
      rest();
    }
  }

  const workerSource = () => api ? "globalThis.WaffleEngine=(" + createWaffleEngine.toString() + ")(" +
    JSON.stringify(kind) + "," + JSON.stringify(base64) + ");\n" : "";
  return Object.freeze({
    get available() { return !!api; },
    // The bytes of the instance's linear memory now (0 without one).
    get memoryBytes() { return memory ? memory.buffer.byteLength : 0; },
    get components() { return !!api?.pour_component; },
    componentWords: MAX_POUR_VALUES,
    get failure() { return failure ? String(failure.message || failure) : null; },
    get variant() { return api ? kind : null; }, mode, ready, stats, airwires, pourSolve, gridPairs, kicadParse, workerSource,
    // gridPairs takes split and owner (ABI 6). An engine built before them lacks this flag, and
    // rules.js pairs() then runs its own loop for a two-sided or owned broad phase.
    pairSides: true
  });
}
