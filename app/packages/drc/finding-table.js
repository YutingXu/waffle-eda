"use strict";
// Findings (rules.js drc's violation objects) held as rows of columns, for keeping and sending many of them.
// A row keeps its finding's fields in the order the finding had them (its shape, shared by the rows of that
// kind), its strings as ids into the table's list of strings, a string by its parts around " ↔ " (the two
// objects' labels of a pair finding, which recur across the findings of an object), its numbers and points
// in a Float64 stream, and any other value (a subject, a fix) by reference. read(row) gives back an equal
// finding: the same keys, in the same order, with the same values. A table is cloned whole (its streams and
// lists) and read where it arrives. (Within a row, a second point Object.is-equal to the first shares that
// point array via SAME_POINT; plain shallow REF values with equal contents, such as subject: {nets}, are
// deduplicated in refs and shared across rows.)
//   WaffleFindingTable.of(list) -> table;  WaffleFindingTable.read(table, row) -> finding;  .list(table) -> findings
globalThis.WaffleFindingTable = (() => {
  const SEP = " \u2194 ";
  // Kinds of a field's value. SAME_POINT repeats the row's first POINT (at === otherAt) without duplicating coordinates.
  const STR = 0, NUM = 1, POINT = 2, TRUE = 3, FALSE = 4, NULL = 5, UNDEF = 6, REF = 7, SAME_POINT = 8;
  const MULTI = 0x80000000;
  class Grow {
    constructor(T, n = 256) {this.T = T; this.a = new T(n); this.n = 0;}
    push(v) {if (this.n === this.a.length) {const b = new this.T(this.a.length * 2); b.set(this.a); this.a = b;} this.a[this.n++] = v;}
    take() {return this.a.slice(0, this.n);}
  }
  function kindOf(v) {
    if (typeof v === "string") return STR;
    if (typeof v === "number") return NUM;
    if (v === true) return TRUE;
    if (v === false) return FALSE;
    if (v === null) return NULL;
    if (v === undefined) return UNDEF;
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === "number" && typeof v[1] === "number" && Object.keys(v).length === 2) return POINT;
    return REF;
  }
  // Canonical key for plain shallow REF values (e.g. subject: {nets: [...]}) so repeated finding metadata
  // is stored and sent once instead of tens of thousands of identical copies. Returns null for anything complex.
  function primKey(v) {
    if (typeof v === "string") return "s" + v.length + ":" + v;
    if (typeof v === "number") return Number.isNaN(v) ? "nNaN" : Object.is(v, -0) ? "n-0" : "n" + v;
    if (typeof v === "boolean") return v ? "t" : "f";
    if (v === null) return "0";
    if (v === undefined) return "u";
    return null;
  }
  function refKey(v) {
    if (!v || typeof v !== "object") return null;
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) return null;
      let out = "[";
      for (let i = 0; i < v.length; i++) {
        if (!Object.hasOwn(v, i)) return null;
        const p = primKey(v[i]);
        if (p === null) return null;
        if (i) out += ",";
        out += p;
      }
      return out + "]";
    }
    if (Object.getPrototypeOf(v) !== Object.prototype) return null;
    const keys = Object.keys(v);
    let out = "{";
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__") return null;
      const x = v[k];
      let p = primKey(x);
      if (p === null && Array.isArray(x) && Object.keys(x).length === x.length) {
        p = "[";
        for (let j = 0; j < x.length; j++) {
          if (!Object.hasOwn(x, j)) {p = null; break;}
          const e = primKey(x[j]);
          if (e === null) {p = null; break;}
          if (j) p += ",";
          p += e;
        }
        if (p !== null) p += "]";
      }
      if (p === null) return null;
      if (i) out += ";";
      out += k.length + ":" + k + "=" + p;
    }
    return out + "}";
  }
  // A builder: add(finding) appends a row; done() gives the table.
  function builder() {
    const strings = [], stringId = new Map(), shapes = [], shapeId = new Map(), refs = [], refId = new Map();
    const rowShape = new Grow(Uint32Array), rowInt = new Grow(Uint32Array), rowNum = new Grow(Uint32Array), ints = new Grow(Uint32Array), nums = new Grow(Float64Array);
    const intern = s => {let id = stringId.get(s); if (id === undefined) {id = strings.length; strings.push(s); stringId.set(s, id);} return id;};
    const internRef = x => {
      const rk = refKey(x);
      if (rk === null) {const id = refs.length; refs.push(x); return id;}
      let id = refId.get(rk);
      if (id === undefined) {id = refs.length; refs.push(x); refId.set(rk, id);}
      return id;
    };
    function add(v) {
      const keys = Object.keys(v), kinds = new Array(keys.length);
      let firstPt = null;
      for (let k = 0; k < keys.length; k++) {
        const x = v[keys[k]];
        let kind = kindOf(x);
        if (kind === POINT) {
          if (!firstPt) firstPt = x;
          else if (Object.is(x[0], firstPt[0]) && Object.is(x[1], firstPt[1])) kind = SAME_POINT;
        }
        kinds[k] = kind;
      }
      const sig = keys.join("\u0000") + "\u0001" + kinds.join(",");
      let shape = shapeId.get(sig);
      if (shape === undefined) {shape = shapes.length; shapes.push({keys, kinds}); shapeId.set(sig, shape);}
      rowShape.push(shape); rowInt.push(ints.n); rowNum.push(nums.n);
      for (let k = 0; k < keys.length; k++) {
        const x = v[keys[k]];
        switch (kinds[k]) {
          case STR: {
            if (x.indexOf(SEP) < 0) {ints.push(intern(x)); break;}
            const parts = x.split(SEP);
            ints.push((MULTI | parts.length) >>> 0);
            for (let p = 0; p < parts.length; p++) ints.push(intern(parts[p]));
            break;
          }
          case NUM: nums.push(x); break;
          case POINT: nums.push(x[0]); nums.push(x[1]); break;
          case REF: ints.push(internRef(x)); break;
        }
      }
      return rowShape.n - 1;
    }
    const done = () => {
      const shape = shapes.length <= 255 ? new Uint8Array(rowShape.n) : shapes.length <= 65535 ? new Uint16Array(rowShape.n) : rowShape.take();
      if (shape.length === rowShape.n && !(shape instanceof Uint32Array)) shape.set(rowShape.a.subarray(0, rowShape.n));
      return {rows: rowShape.n, shape, int: rowInt.take(), num: rowNum.take(), ints: ints.take(), nums: nums.take(), strings, shapes, refs};
    };
    return {add, done};
  }
  function of(list) {const b = builder(); for (const v of list) b.add(v); return b.done();}
  function readRow(t, row) {
    const {keys, kinds} = t.shapes[t.shape[row]], out = {}, strings = t.strings, ints = t.ints, nums = t.nums, refs = t.refs;
    let i = t.int[row], n = t.num[row], firstPt = null;
    for (let k = 0; k < keys.length; k++) {
      let x;
      switch (kinds[k]) {
        case STR: {
          const w = ints[i++];
          if ((w & MULTI) === 0) x = strings[w];
          else {
            const parts = w & 0x7fffffff;
            if (parts === 2) x = strings[ints[i++]] + SEP + strings[ints[i++]];
            else {
              x = strings[ints[i++]];
              for (let p = 1; p < parts; p++) x += SEP + strings[ints[i++]];
            }
          }
          break;
        }
        case NUM: x = nums[n++]; break;
        case POINT: x = [nums[n], nums[n + 1]]; n += 2; if (!firstPt) firstPt = x; break;
        case SAME_POINT: x = firstPt; break;
        case TRUE: x = true; break;
        case FALSE: x = false; break;
        case NULL: x = null; break;
        case UNDEF: x = undefined; break;
        case REF: x = refs[ints[i++]]; break;
      }
      // (A finding's own "__proto__" field stays a field.)
      const key = keys[k];
      if (key === "__proto__") Object.defineProperty(out, "__proto__", {value: x, writable: true, enumerable: true, configurable: true});
      else out[key] = x;
    }
    return out;
  }
  const read = (t, row) => readRow(t, row);
  const LAZY_MIN = 64, REF_SYM = Symbol("waffle.findingRef");
  const tableMeta = new WeakMap(), rowOverrides = new WeakMap(), frozenSelf = new WeakMap();
  class FindingRef {
    constructor(t, r) { this.t = t; this.r = r; this.p = null; }
  }
  function compileShape(s) {
    const {keys, kinds} = s, n = keys.length;
    const byKey = Object.create(null), numOff = new Uint16Array(n), intOff = new Int16Array(n);
    let no = 0, io = 0, firstPt = -1, varInt = false;
    for (let k = 0; k < n; k++) {
      byKey[keys[k]] = k;
      const kd = kinds[k];
      if (kd === NUM) { numOff[k] = no; no += 1; }
      else if (kd === POINT) { numOff[k] = no; if (firstPt < 0) firstPt = no; no += 2; }
      else if (kd === SAME_POINT) numOff[k] = firstPt;
      if (kd === STR || kd === REF) {
        intOff[k] = varInt ? -1 : io;
        if (kd === STR) varInt = true;
        else io++;
      }
    }
    return {keys, kinds, byKey, numOff, intOff};
  }
  function metaOf(t) {
    let m = tableMeta.get(t);
    if (!m) {
      m = {shapes: t.shapes.map(compileShape), ptWeak: typeof WeakRef === "function" ? new Map() : null, ptPrune: 4096, ptTimer: 0};
      tableMeta.set(t, m);
    }
    return m;
  }
  function sweepPoints(m) {
    m.ptTimer = 0;
    const map = m.ptWeak;
    if (!map || !map.size) return;
    for (const [k, wr] of map) if (!wr.deref()) map.delete(k);
    m.ptPrune = Math.max(4096, map.size * 2);
  }
  function intPos(t, row, sm, target) {
    const fixed = sm.intOff[target];
    if (fixed >= 0) return t.int[row] + fixed;
    const kinds = sm.kinds, ints = t.ints;
    let i = t.int[row];
    for (let k = 0; k < target; k++) {
      const kd = kinds[k];
      if (kd === REF) i++;
      else if (kd === STR) {
        const w = ints[i++];
        if ((w & MULTI) !== 0) i += w & 0x7fffffff;
      }
    }
    return i;
  }
  function readPoint(ref, sm, k) {
    const t = ref.t, m = metaOf(t), pIdx = t.num[ref.r] + sm.numOff[k];
    const map = m.ptWeak;
    if (map) {
      const live = map.get(pIdx)?.deref();
      if (live) return live;
    }
    const arr = [t.nums[pIdx], t.nums[pIdx + 1]];
    let promoted = false;
    const promote = () => { if (!promoted && ref.t) { promoted = true; materialize(ref, pIdx, ptProxy); } };
    const ptProxy = new Proxy(arr, {
      set(a, prop, v, receiver) {
        const ok = Reflect.set(a, prop, v, receiver === ptProxy ? a : receiver);
        if (ok) promote();
        return ok;
      },
      defineProperty(a, prop, desc) { const ok = Reflect.defineProperty(a, prop, desc); if (ok) promote(); return ok; },
      deleteProperty(a, prop) { const ok = Reflect.deleteProperty(a, prop); if (ok) promote(); return ok; },
      setPrototypeOf(a, proto) { const ok = Reflect.setPrototypeOf(a, proto); if (ok) promote(); return ok; },
    });
    if (map) {
      map.set(pIdx, new WeakRef(ptProxy));
      if (map.size >= m.ptPrune) {
        sweepPoints(m);
        if (map.size >= 4096 && !m.ptTimer && typeof setTimeout === "function") {
          m.ptTimer = setTimeout(() => sweepPoints(m), 2000);
          m.ptTimer.unref?.();
        }
      }
    }
    return ptProxy;
  }
  function readField(ref, sm, k) {
    const t = ref.t, row = ref.r;
    switch (sm.kinds[k]) {
      case STR: {
        const ints = t.ints, strings = t.strings;
        let i = intPos(t, row, sm, k);
        const w = ints[i++];
        if ((w & MULTI) === 0) return strings[w];
        const parts = w & 0x7fffffff;
        if (parts === 2) return strings[ints[i]] + SEP + strings[ints[i + 1]];
        let s = strings[ints[i++]];
        for (let p = 1; p < parts; p++) s += SEP + strings[ints[i++]];
        return s;
      }
      case NUM: return t.nums[t.num[row] + sm.numOff[k]];
      case POINT:
      case SAME_POINT: return readPoint(ref, sm, k);
      case TRUE: return true;
      case FALSE: return false;
      case NULL: return null;
      case UNDEF: return undefined;
      case REF: return t.refs[t.ints[intPos(t, row, sm, k)]];
    }
  }
  function materialize(ref, pinIdx = -1, pinPt = null) {
    let o = rowOverrides.get(ref);
    if (o) return o;
    const t = ref.t, r = ref.r, m = metaOf(t), sm = m.shapes[t.shape[r]];
    o = readRow(t, r);
    const map = m.ptWeak;
    if (pinPt || map?.size) {
      for (let k = 0; k < sm.keys.length; k++) {
        const kd = sm.kinds[k];
        if (kd !== POINT && kd !== SAME_POINT) continue;
        const pIdx = t.num[r] + sm.numOff[k];
        const pt = pIdx === pinIdx && pinPt ? pinPt : map?.get(pIdx)?.deref();
        if (pt) {
          const key = sm.keys[k];
          if (key === "__proto__") Object.defineProperty(o, "__proto__", {value: pt, writable: true, enumerable: true, configurable: true});
          else o[key] = pt;
        }
      }
    }
    rowOverrides.set(ref, o);
    return o;
  }
  const ROW_HANDLER = {
    getPrototypeOf(ref) {
      const o = rowOverrides.get(ref);
      return o ? Object.getPrototypeOf(o) : Object.prototype;
    },
    ownKeys(ref) {
      const o = rowOverrides.get(ref);
      return o ? Reflect.ownKeys(o) : ref.t.shapes[ref.t.shape[ref.r]].keys;
    },
    has(ref, k) {
      const o = rowOverrides.get(ref);
      if (o) return k in o;
      if (typeof k === "string" && metaOf(ref.t).shapes[ref.t.shape[ref.r]].byKey[k] !== undefined) return true;
      return k in Object.prototype;
    },
    getOwnPropertyDescriptor(ref, k) {
      const o = rowOverrides.get(ref);
      if (o) return Object.getOwnPropertyDescriptor(o, k);
      if (typeof k !== "string") return undefined;
      const sm = metaOf(ref.t).shapes[ref.t.shape[ref.r]], idx = sm.byKey[k];
      if (idx === undefined) return undefined;
      return {value: readField(ref, sm, idx), writable: true, enumerable: true, configurable: true};
    },
    get(ref, k, receiver) {
      if (k === REF_SYM) return ref;
      const o = rowOverrides.get(ref);
      if (o) return Reflect.get(o, k, receiver === (ref.p ?? frozenSelf.get(ref)) ? o : receiver);
      if (typeof k === "string") {
        const sm = metaOf(ref.t).shapes[ref.t.shape[ref.r]], idx = sm.byKey[k];
        if (idx !== undefined) return readField(ref, sm, idx);
      }
      return Reflect.get(Object.prototype, k, receiver);
    },
    set(ref, k, v, receiver) {
      const self = ref.p ?? frozenSelf.get(ref);
      if (receiver !== self) {
        const o = rowOverrides.get(ref);
        return Reflect.set(o || Object.prototype, k, v, receiver);
      }
      const o = materialize(ref);
      return Reflect.set(o, k, v, o);
    },
    defineProperty(ref, k, d) { return Reflect.defineProperty(materialize(ref), k, d); },
    deleteProperty(ref, k) { return Reflect.deleteProperty(materialize(ref), k); },
    setPrototypeOf(ref, proto) { return Reflect.setPrototypeOf(materialize(ref), proto); },
    preventExtensions(ref) {
      const o = materialize(ref), self = ref.p;
      if (o !== ref) {
        if (self) frozenSelf.set(ref, self);
        delete ref.t; delete ref.r; delete ref.p;
        Object.defineProperties(ref, Object.getOwnPropertyDescriptors(o));
        Object.setPrototypeOf(ref, Object.getPrototypeOf(o));
        rowOverrides.set(ref, ref);
      }
      return Reflect.preventExtensions(ref);
    },
  };
  function detach(f) {
    const ref = f && typeof f === "object" ? f[REF_SYM] : null;
    if (!ref || !ref.t) return f;
    materialize(ref);
    ref.t = null;
    return f;
  }
  function compact(items) {
    if (!items) return 0;
    const counts = new Map();
    for (const f of items) {
      const ref = f && typeof f === "object" ? f[REF_SYM] : null;
      if (ref?.t) counts.set(ref.t, (counts.get(ref.t) || 0) + 1);
    }
    let sparse = null;
    for (const [t, n] of counts) if (n < t.rows / 4 || n <= 32 && n < t.rows / 2) (sparse ??= new Set()).add(t);
    if (!sparse) return 0;
    let detached = 0;
    for (const f of items) {
      const ref = f && typeof f === "object" ? f[REF_SYM] : null;
      if (ref?.t && sparse.has(ref.t)) { detach(f); detached++; }
    }
    return detached;
  }
  function plain(f) {
    const ref = f && typeof f === "object" ? f[REF_SYM] : null;
    if (!ref) return f;
    const o = rowOverrides.get(ref);
    if (!o) return readRow(ref.t, ref.r);
    const out = {}, pts = new Map();
    for (const k of Object.keys(o)) {
      const v = o[k];
      let val = v;
      if (Array.isArray(v) && v.length === 2 && typeof v[0] === "number" && typeof v[1] === "number") {
        val = pts.get(v);
        if (!val) pts.set(v, val = [v[0], v[1]]);
      }
      if (k === "__proto__") Object.defineProperty(out, "__proto__", {value: val, writable: true, enumerable: true, configurable: true});
      else out[k] = val;
    }
    return out;
  }
  function list(t) {
    const n = t.rows, out = new Array(n);
    if (n <= LAZY_MIN) {
      for (let k = 0; k < n; k++) out[k] = readRow(t, k);
      return out;
    }
    metaOf(t);
    for (let k = 0; k < n; k++) {
      const ref = new FindingRef(t, k);
      out[k] = ref.p = new Proxy(ref, ROW_HANDLER);
    }
    return out;
  }
  // The table's typed streams, for a postMessage transfer list.
  const buffers = t => [t.shape, t.int, t.num, t.ints, t.nums].map(a => a.buffer);
  // A design rule worker's reply sends its lists of findings as tables (field + "Table"), their streams
  // transferred, and transfers the findings' numbers: pack(reply) -> the buffers to transfer; unpack(reply) gives
  // the lists back.
  const TABLED = ["violations", "pours", "list"], NUMBERS = ["serials", "pourSerials"];
  function pack(reply) {
    const out = [];
    for (const f of TABLED) if (Array.isArray(reply[f])) { const t = of(reply[f]); reply[f + "Table"] = t; delete reply[f]; out.push(...buffers(t)); }
    for (const f of NUMBERS) if (reply[f]) out.push(reply[f].buffer);
    return out;
  }
  function unpack(reply) {
    if (!reply || !TABLED.some(f => reply[f + "Table"])) return reply;
    const out = {...reply};
    for (const f of TABLED) if (out[f + "Table"]) { out[f] = list(out[f + "Table"]); delete out[f + "Table"]; }
    return out;
  }
  return {of, builder, read, list, detach, compact, plain, buffers, pack, unpack, SEP};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleFindingTable;
