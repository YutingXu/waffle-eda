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
  function read(t, row) {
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
  const list = t => Array.from({length: t.rows}, (_, row) => read(t, row));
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
  // A reader's copies of the replies of its workers, by board (drc-view.js). A worker reply is a copy: each finding the worker
  // kept since its previous reply has the same number, so the reader keeps its earlier copy, and what it hangs on it.
  function replies() {
    const identities = new WeakMap(), mark = d => identities.get(d)?.mark;
    function adopt(d, checked, lists) {
      const held = identities.get(d), before = checked.worker != null && held?.worker === checked.worker ? held.byNumber : null;
      // Partial replies reconstructed by whole() already resolved every kept finding from held.byNumber.
      if (checked._fromHeld === held && before && checked._updates) {
        const byNumber = before;
        for (const [removed, added] of checked._updates) {
          for (let i = 0; i < removed.length; i++) byNumber.delete(removed[i]);
          for (let i = 0; i < added.length; i += 2) byNumber.set(added[i], added[i + 1]);
        }
        identities.set(d, {worker: checked.worker, mark: checked.mark, byNumber,
          vList: lists[0]?.[0] || null, vSerials: lists[0]?.[1] || null,
          pList: lists[1]?.[0] || null, pSerials: lists[1]?.[1] || null});
        return lists.map(([list]) => list);
      }
      const byNumber = new Map();
      const out = lists.map(([list, numbers]) => !list || !numbers ? list : list.map((v, k) => {
        const kept = before?.get(numbers[k]) ?? v;
        byNumber.set(numbers[k], kept);
        return kept;
      }));
      identities.set(d, {worker:checked.worker, mark:checked.mark, byNumber,
        vList: out[0] || null, vSerials: lists[0]?.[1] || null,
        pList: out[1] || null, pSerials: lists[1]?.[1] || null});
      return out;
    }
    // An online reply leaves out the findings of the reply the request named (have), which the editor
    // still holds by number: put them back, so every reader sees whole lists. Null when they are not
    // the ones held (the caller then asks for every finding).
    function whole(d, checked, have) {
      if (!checked.partial) return checked;
      const held = identities.get(d);
      if (!held || have == null || held.mark !== have || held.worker !== checked.worker) return null;
      let complete = true, canReuse = true;
      const updates = [];
      const fill = (fresh, numbers, prevList, prevSerials) => {
        if (!fresh || !numbers) {
          if (prevSerials?.length) canReuse = false;
          return fresh;
        }
        const n = numbers.length;
        // Fast two-pointer path on typed serial arrays avoids N Map lookups for kept findings.
        if (prevList && prevSerials && prevList.length === prevSerials.length) {
          const pl = prevSerials.length, list = new Array(n);
          let pi = 0, ni = 0, k = 0, fast = true;
          const removed = [], added = [], removedSet = new Set();
          while (pi < pl && ni < n) {
            const sn = numbers[ni];
            if (prevSerials[pi] === sn) { list[ni++] = prevList[pi++]; continue; }
            if (removedSet.has(sn)) { fast = false; break; }
            if (held.byNumber.has(sn)) {
              removed.push(prevSerials[pi]); removedSet.add(prevSerials[pi]); pi++;
            } else {
              const v = fresh[k++];
              if (v === undefined) { complete = false; fast = false; break; }
              list[ni++] = v; added.push(sn, v);
            }
          }
          if (fast) {
            while (pi < pl) { removed.push(prevSerials[pi]); removedSet.add(prevSerials[pi]); pi++; }
            while (ni < n) {
              const sn = numbers[ni];
              if (removedSet.has(sn) || held.byNumber.has(sn)) { fast = false; break; }
              const v = fresh[k++];
              if (v === undefined) { complete = false; fast = false; break; }
              list[ni++] = v; added.push(sn, v);
            }
          }
          if (fast && k === fresh.length) {
            updates.push([removed, added]);
            return list;
          }
          if (!complete) return null;
        }
        canReuse = false;
        let k = 0;
        const list = Array.from(numbers, n => held.byNumber.get(n) ?? fresh[k++]);
        if (k !== fresh.length || list.includes(undefined)) complete = false;
        return list;
      };
      const violations = fill(checked.violations, checked.serials, held.vList, held.vSerials);
      const pours = fill(checked.pours, checked.pourSerials, held.pList, held.pSerials);
      return complete ? {...checked, violations, pours, partial: false, ...(canReuse ? {_fromHeld: held, _updates: updates} : null)} : null;
    }
    return {mark, adopt, whole};
  }
  return {of, builder, read, list, buffers, pack, unpack, replies, SEP};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleFindingTable;
