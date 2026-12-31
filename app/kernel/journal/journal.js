"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleFixedJournal && typeof require === "function") require("./fixed-journal.js");
// WaffleJournal: per-project change shadow, delta log, content hashes and incremental readers.
// Records: e (in-place element edit), s (array identity splice), k (container key/order edit), r (project replace).
globalThis.WaffleJournal = (() => {
  const G = globalThis, SPLICE_MAX = 16, CELL_CHUNK = 64, H21 = 2097152, HM = 4503599627370496;
  const H_A = 0x811c9dc5, H_B = 0x9747b28c, H_MA = 16777619, H_MB = 0x5bd1e995, H_MX = 0x27d4eb2d;
  const UNTRACKED = new Set(["revisionStore", "revisionsUnavailable", "revisionAssets"]);
  const HISTORY = new Set(["revision", "revisions", "releases"]);
  const NO_COPPER = Object.freeze([]), NONE_HELD = Object.freeze([NO_COPPER, NO_COPPER]), NONE = new Set(), NOTHING = [];
  const hasOwn = Object.prototype.hasOwnProperty, protoOf = Object.getPrototypeOf;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v) && (protoOf(v) === Object.prototype || protoOf(v) === null);
  const skip = v => v === undefined || typeof v === "function" || typeof v === "symbol";
  const isObj = v => v !== null && typeof v === "object";
  const js = v => { const s = JSON.stringify(v); return s === undefined ? "null" : s; };
  const getOr = (m, k, make) => { let v = m.get(k); if (v === undefined) m.set(k, v = make()); return v; };

  // ---- structural snapshots for plain array elements ([keys, bytes*2+locked, v0, ...]) ---------
  const ARR_TAG = Symbol("a"), OBJ_TAG = Symbol("o"), keyTrie = {m: new Map(), keys: []};
  let keyTrieSize = 0, snapBytes = 0, snapLocked = false, snapCleanProto = true;
  const snapTmp = [], snapKTmp = [], recentByLen = [];
  const isSnap = v => Array.isArray(v), snapIsLocked = v => (v[1] & 1) === 1;
  const hasToJSON = /** @param {any} o */ o => o.toJSON !== undefined && typeof o.toJSON === "function";
  const isPlainObj = v => { if (v === null || typeof v !== "object") return false; const p = protoOf(v); return p === Object.prototype || p === null; };
  function checkCleanProto() { for (const _ in Object.prototype) return false; return true; }
  function internKeys(base, count) {
    let node = keyTrie;
    for (let i = 0; i < count; i++) {
      const k = snapKTmp[base + i]; let next = node.m.get(k);
      if (!next) { if (keyTrieSize < 4096) { next = {m: new Map(), keys: node.keys.concat(k)}; node.m.set(k, next); keyTrieSize++; } else return snapKTmp.slice(base, base + count); }
      node = next;
    }
    return node.keys;
  }
  function matchRecentKeys(base, count) {
    if (count >= 32) return internKeys(base, count);
    const ks = recentByLen[count];
    if (ks) { let ok = true; for (let i = 0; i < count; i++) if (ks[i] !== snapKTmp[base + i]) { ok = false; break; } if (ok) return ks; }
    return recentByLen[count] = internKeys(base, count);
  }
  function capArr(x, depth) {
    if (depth > 64) return undefined;
    const n = x.length;
    if (n > 0) {
      const p0 = x[0];
      if (Array.isArray(p0) && p0.length === 2 && typeof p0[0] === "number" && typeof p0[1] === "number" && Number.isFinite(p0[0]) && Number.isFinite(p0[1]) && !hasToJSON(p0)) {
        const pt = new Array(n * 2); pt[0] = p0[0] === 0 ? 0 : p0[0]; pt[1] = p0[1] === 0 ? 0 : p0[1]; let ok = true;
        for (let i = 1, j = 2; i < n; i++, j += 2) { const p = x[i];
          if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "number" || typeof p[1] !== "number" || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || hasToJSON(p)) { ok = false; break; }
          pt[j] = p[0] === 0 ? 0 : p[0]; pt[j + 1] = p[1] === 0 ? 0 : p[1]; }
        if (ok) { snapBytes += n * 18 + 2; return pt; }
      }
    }
    const a = new Array(n + 1); a[0] = ARR_TAG; snapBytes += 2;
    for (let i = 0; i < n; i++) { const el = x[i];
      if (el === undefined || typeof el === "function" || typeof el === "symbol") { a[i + 1] = null; snapBytes += 5; continue; }
      const cv = capVal(el, depth + 1); if (cv === undefined) return undefined; a[i + 1] = cv; }
    return a;
  }
  function capVal(x, depth) {
    const t = typeof x;
    if (t === "string") { snapBytes += x.length + 2; return x; }
    if (t === "number") { snapBytes += 8; return Number.isFinite(x) ? (x === 0 ? 0 : x) : null; }
    if (t === "boolean" || x === null) { snapBytes += 5; return x; }
    if (t !== "object" || x.toJSON !== undefined && typeof x.toJSON === "function") return undefined;
    if (Array.isArray(x)) return capArr(x, depth);
    return isPlainObj(x) ? capSubObj(x, depth + 1) : undefined;
  }
  // A path that the board holds packed (WafflePackedBoard) is read where it lies, into pathBuf: item.points would unpack it.
  // How many numbers it has; 0: not packed, or not finite.
  let paths = null, pathBuf = new Float64Array(256);
  function packedPath(e) {
    const n = paths ? paths.readPoints(e, pathBuf) * 2 : 0; if (n > pathBuf.length) { pathBuf = new Float64Array(n * 2); paths.readPoints(e, pathBuf); }
    for (let i = 0; i < n; i++) if (!Number.isFinite(pathBuf[i])) return 0; return Math.max(n, 0);
  }
  const samePath = (n, sv) => { if (!isObj(sv) || sv.length !== n) return false; for (let i = 0; i < n; i++) if (pathBuf[i] !== sv[i]) return false; return true; };
  const capPath = n => { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = pathBuf[i] === 0 ? 0 : pathBuf[i]; snapBytes += n * 9 + 2; return a; };
  function capSubObj(e, depth) {
    if (depth > 64) return undefined;
    const base = snapTmp.length; snapBytes += 2;
    for (const k of Object.keys(e)) {
      const path = k === "points" ? packedPath(e) : 0, x = path ? e : e[k], t = typeof x;
      if (t === "string") { snapBytes += k.length + x.length + 6; snapTmp.push(x); snapKTmp.push(k); continue; }
      if (t === "number") { snapBytes += k.length + 12; snapTmp.push(Number.isFinite(x) ? (x === 0 ? 0 : x) : null); snapKTmp.push(k); continue; }
      if (x === undefined || t === "function" || t === "symbol") continue;
      if (t === "boolean" || x === null) { if (k === "locked" && x === true) snapLocked = true; snapBytes += k.length + 9; snapTmp.push(x); snapKTmp.push(k); continue; }
      snapBytes += k.length + 4;
      const cv = path ? capPath(path) : capVal(x, depth); if (cv === undefined) { snapTmp.length = base; snapKTmp.length = base; return undefined; }
      snapTmp.push(cv); snapKTmp.push(k);
    }
    const count = snapTmp.length - base, ks = matchRecentKeys(base, count), out = new Array(count + 2);
    out[0] = OBJ_TAG; out[1] = ks; for (let i = 0; i < count; i++) out[i + 2] = snapTmp[base + i];
    snapTmp.length = base; snapKTmp.length = base; return out;
  }
  // The snapshot of an element has the layout of a nested object's, with its size and lock where that has its keys.
  function captureSnap(e) {
    if (!isPlainObj(e) || e.toJSON !== undefined && typeof e.toJSON === "function") return null;
    snapBytes = snapTmp.length = snapKTmp.length = 0; snapLocked = false; const out = capSubObj(e, 1); if (!out) return null;
    out[0] = out[1]; out[1] = snapBytes * 2 + (snapLocked ? 1 : 0); return out;
  }
  function sameVal(x, sv) {
    if (sv === null) return x === null || (typeof x === "number" && !Number.isFinite(x));
    if (typeof sv !== "object") return x === sv;
    if (x === null || typeof x !== "object" || typeof x.toJSON === "function") return false;
    const tag = sv[0];
    if (tag === OBJ_TAG) return sameSubObj(x, sv[1], sv);
    if (tag === ARR_TAG) {
      if (!Array.isArray(x) || x.length !== sv.length - 1) return false;
      for (let i = 0; i < x.length; i++) { const el = x[i], av = sv[i + 1]; if (el === av) continue;
        if (av === null && (el === undefined || typeof el === "function" || typeof el === "symbol" || (typeof el === "number" && !Number.isFinite(el)))) continue;
        if (!sameVal(el, av)) return false; }
      return true;
    }
    if (!Array.isArray(x) || x.length * 2 !== sv.length) return false;
    for (let i = 0, j = 0; i < x.length; i++, j += 2) { const p = x[i]; if (!Array.isArray(p) || p.length !== 2 || p[0] !== sv[j] || p[1] !== sv[j + 1] || hasToJSON(p)) return false; }
    return true;
  }
  function sameSubObj(e, ks, arr) {
    if (!isPlainObj(e) || typeof e.toJSON === "function") return false;
    const eks = Object.keys(e), n = ks.length; let i = 0;
    for (let j = 0; j < eks.length; j++) { const k = eks[j], path = k === "points" ? packedPath(e) : 0, x = path ? null : e[k]; if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if (i >= n || ks[i] !== k) return false; const sv = arr[i + 2]; if (path ? !samePath(path, sv) : x !== sv && !sameVal(x, sv)) return false; i++; }
    return i === n;
  }
  function sameSnap(e, arr) {
    if (!isPlainObj(e) || typeof e.toJSON === "function") return false;
    const ks = arr[0], n = ks.length; let i = 0;
    for (const k in e) { if (!snapCleanProto && !hasOwn.call(e, k)) continue;
      const path = k === "points" ? packedPath(e) : 0, x = path ? null : e[k]; if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if (i >= n || ks[i] !== k) return false; const sv = arr[i + 2]; if (path ? !samePath(path, sv) : x !== sv && !sameVal(x, sv)) return false; i++; }
    return i === n;
  }
  function sameSnapVal(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const tag = a[0]; if (tag !== b[0]) return false;
    if (tag === OBJ_TAG) { const ka = a[1], kb = b[1];
      if (ka !== kb) { if (ka.length !== kb.length) return false; for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false; }
      for (let i = 2; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false; return true; }
    if (tag === ARR_TAG) { for (let i = 1; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false; return true; }
    for (let i = 1; i < a.length; i++) if (a[i] !== b[i]) return false; return true;
  }
  function sameSnaps(a, b) {
    if (a === b) return true;
    if (!isSnap(a) || !isSnap(b) || a[1] !== b[1] || a.length !== b.length) return false;
    const ka = a[0], kb = b[0];
    if (ka !== kb) { if (ka.length !== kb.length) return false; for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false; }
    for (let i = 2; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false; return true;
  }
  const sameSnapshot = (a, b) => a === b || (isSnap(a) && isSnap(b) ? sameSnaps(a, b) : isSnap(a) && typeof b === "string" ? snapToJSON(a) === b : typeof a === "string" && isSnap(b) && a === snapToJSON(b));
  const setKey = (o, k, val) => { if (k === "__proto__") Object.defineProperty(o, k, {value: val, writable: true, enumerable: true, configurable: true}); else o[k] = val; };
  function snapValToJS(sv) {
    if (sv === null || typeof sv !== "object") return sv;
    const tag = sv[0];
    if (tag === OBJ_TAG) { const ks = sv[1], o = {}; for (let i = 0; i < ks.length; i++) setKey(o, ks[i], snapValToJS(sv[i + 2])); return o; }
    if (tag === ARR_TAG) { const n = sv.length - 1, out = new Array(n); for (let i = 0; i < n; i++) out[i] = snapValToJS(sv[i + 1]); return out; }
    const n = sv.length >> 1, out = new Array(n); for (let i = 0, j = 0; i < n; i++, j += 2) out[i] = [sv[j], sv[j + 1]]; return out;
  }
  function snapToValue(sn) { const ks = sn[0], o = {}; for (let i = 0; i < ks.length; i++) setKey(o, ks[i], snapValToJS(sn[i + 2])); return o; }
  function escapeJSONStr(s) { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 34 || c === 92 || c >= 0xd800 && c <= 0xdfff) return js(s); } return '"' + s + '"'; }
  function snapValToJSON(sv) {
    if (sv === null) return "null";
    const t = typeof sv; if (t === "number") return "" + sv; if (t === "boolean") return sv ? "true" : "false"; if (t === "string") return escapeJSONStr(sv);
    const tag = sv[0]; if (tag === OBJ_TAG) return snapObjToJSON(sv[1], sv);
    if (tag === ARR_TAG) { let s = "["; for (let i = 1; i < sv.length; i++) s += (i > 1 ? "," : "") + snapValToJSON(sv[i]); return s + "]"; }
    let s = "["; for (let i = 0; i < sv.length; i += 2) s += (i ? "," : "") + "[" + sv[i] + "," + sv[i + 1] + "]"; return s + "]";
  }
  function snapObjToJSON(ks, arr) { let s = "{"; for (let i = 0; i < ks.length; i++) s += (i ? "," : "") + escapeJSONStr(ks[i]) + ":" + snapValToJSON(arr[i + 2]); return s + "}"; }
  const snapToJSON = sn => snapObjToJSON(sn[0], sn);
  function snapField(sn, key) { const ks = sn[0]; for (let i = 0; i < ks.length; i++) if (ks[i] === key) return sn[i + 2]; return undefined; }
  function samePrimJSON(x, kid) {
    if (typeof kid !== "string") return false;
    if (x === null) return kid === "null";
    const t = typeof x; if (t === "boolean") return kid === (x ? "true" : "false");
    if (t === "number") return Number.isFinite(x) ? kid === "" + x : kid === "null";
    if (t !== "string" || kid.length !== x.length + 2 || kid.charCodeAt(0) !== 34 || kid.charCodeAt(kid.length - 1) !== 34) return false;
    for (let i = 0; i < x.length; i++) { const c = x.charCodeAt(i); if (c < 32 || c === 34 || c === 92 || c >= 0xd800 && c <= 0xdfff || kid.charCodeAt(i + 1) !== c) return false; }
    return true;
  }
  const snapF64 = new Float64Array(1), snapI32 = new Int32Array(snapF64.buffer);
  class SnapSide {
    constructor(item, was, now, present) { this.item = item; this.present = present; this._was = was; this._now = now; this._wasText = undefined; this._nowText = undefined; }
    get was() { if (this._wasText !== undefined) return this._wasText; const w = this._was; return this._wasText = isSnap(w) ? snapToJSON(w) : w; }
    get now() { if (this._nowText !== undefined) return this._nowText; const n = this._now; return this._nowText = isSnap(n) ? snapToJSON(n) : n; }
    wasId() { const w = this._was; return isSnap(w) ? snapField(w, "id") : undefined; }
    readSide(slot) { const v = slot === "was" ? this._was : this._now; return isSnap(v) ? snapToValue(v) : v; }
  }
  const editValues = new WeakMap(), spliceOps = new WeakMap();
  const valuesOf = r => editValues.get(r) || r, opsOf = r => spliceOps.get(r) || r;
  const materializeOps = ops => ops.map(op => isSnap(op[2]) ? [op[0], op[1], snapToJSON(op[2]), op[3]] : op);
  class SnapEdit {
    constructor(node, ref, before, after, tableEdit) {
      this.t = "e"; this.node = node; this.ref = ref; if (tableEdit) this.tableEdit = tableEdit;
      editValues.set(this, {before, after, bText: undefined, aText: undefined});
    }
    get before() { const v = editValues.get(this); return v.bText ??= isSnap(v.before) ? snapToJSON(v.before) : v.before; }
    get after() { const v = editValues.get(this); return v.aText ??= isSnap(v.after) ? snapToJSON(v.after) : v.after; }
  }
  class SnapSplice {
    constructor(node, removed, inserted) { this.t = "s"; this.node = node; spliceOps.set(this, {removed, inserted, remOut: null, insOut: null}); }
    get removed() { const v = spliceOps.get(this); return v.remOut ??= materializeOps(v.removed); }
    set removed(next) { const v = spliceOps.get(this); if (v.remOut) { const m = new Map(); for (let i = 0; i < v.remOut.length; i++) m.set(v.remOut[i], v.removed[i]); v.removed = next.map(op => m.get(op) || op); } else v.removed = next; v.remOut = null; }
    get inserted() { const v = spliceOps.get(this); return v.insOut ??= materializeOps(v.inserted); }
    set inserted(next) { const v = spliceOps.get(this); if (v.insOut) { const m = new Map(); for (let i = 0; i < v.insOut.length; i++) m.set(v.insOut[i], v.inserted[i]); v.inserted = next.map(op => m.get(op) || op); } else v.inserted = next; v.insOut = null; }
  }
  /** @returns {{t:string,node:any,removed:any[],inserted:any[],peer?:boolean}} */
  function spliceRecord(node, removed, inserted) {
    if (removed.some(op => isSnap(op[2])) || inserted.some(op => isSnap(op[2]))) return /** @type {any} */ (new SnapSplice(node, removed, inserted));
    return {t: "s", node, removed, inserted};
  }

  // Deterministic-priority treap with lazy range-offset tags: O(log M) insert/delete/shift, O(M) sorted export.
  function createPosTree(initial) {
    let root = null, seed = 0x9e3779b9;
    const byItem = new Map();
    const push = u => { const d = u.delta; if (!d) return; if (u.left) { u.left.pos += d; u.left.delta += d; } if (u.right) { u.right.pos += d; u.right.delta += d; } u.delta = 0; };
    const pushAnc = u => { const c = []; for (let cur = u; cur; cur = cur.parent) c.push(cur); for (let i = c.length - 1; i >= 0; i--) push(c[i]); };
    function split(u, key) {
      if (!u) return [null, null]; push(u);
      if (u.pos < key) { const [rl, rr] = split(u.right, key); u.right = rl; if (rl) rl.parent = u; u.parent = null; return [u, rr]; }
      const [ll, lr] = split(u.left, key); u.left = lr; if (lr) lr.parent = u; u.parent = null; return [ll, u];
    }
    function merge(a, b) {
      if (!a) { if (b) b.parent = null; return b; } if (!b) { a.parent = null; return a; }
      if (a.prio >= b.prio) { push(a); const r = merge(a.right, b); a.right = r; if (r) r.parent = a; a.parent = null; return a; }
      push(b); const l = merge(a, b.left); b.left = l; if (l) l.parent = b; b.parent = null; return b;
    }
    const removeNode = u => { pushAnc(u); const p = u.parent, ch = merge(u.left, u.right); if (!p) { root = ch; if (ch) ch.parent = null; } else if (p.left === u) { p.left = ch; if (ch) ch.parent = p; } else { p.right = ch; if (ch) ch.parent = p; } u.left = u.right = u.parent = null; };
    function set(item, at) {
      const prev = byItem.get(item); if (prev) removeNode(prev);
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      const node = {item, pos: at, delta: 0, prio: seed >>> 0, left: null, right: null, parent: null}, [L, R] = split(root, at);
      root = merge(merge(L, node), R); byItem.set(item, node);
    }
    const deleteAt = (item, at) => { const n = byItem.get(item); if (!n) return; pushAnc(n); if (n.pos !== at) return; removeNode(n); byItem.delete(item); };
    const shift = (at, d) => { if (!root) return; const [L, R] = split(root, at); if (R) { R.pos += d; R.delta += d; } root = merge(L, R); };
    const walk = fn => { const st = []; let c = root; while (c || st.length) { while (c) { push(c); st.push(c); c = c.left; } c = st.pop(); fn?.(c); c = c.right; } };
    const toSortedMap = () => { const out = new Map(); walk(c => out.set(c.item, c.pos)); return out; };
    const flushInto = target => { walk(); for (const item of [...target.keys()]) { const n = byItem.get(item); if (!n) target.delete(item); else target.set(item, n.pos); } };
    if (initial) for (const [item, pos] of initial) set(item, pos);
    return {set, deleteAt, shift, toSortedMap, flushInto, get size() { return byItem.size; }};
  }
  const size = v => typeof v === "string" ? 40 + v.length : isSnap(v) ? 40 + Math.floor(v[1] / 2) : v && typeof v === "object" ? 64 + (v.t ? contents(v) : v.bytes || 0) : 8;
  const contents = n => { let b = 0; for (const v of (n.kids || n.vals).values()) b += size(v); return b; };
  const untracked = (n, k) => n.depth === 0 && UNTRACKED.has(k), childPath = (n, k) => n.path ? n.path + "." + k : k;
  const shape = (v, d, k) => Array.isArray(v) ? (d === 0 && k === "documents" ? "l" : d <= 2 ? "a" : "") : (d <= 1 && plain(v) ? "o" : "");
  function elements(r) {
    if (r.t === "e") return [r.ref];
    if (r.t !== "s") return [];
    const {removed, inserted} = opsOf(r); return removed.concat(inserted).map(op => op[1]);
  }
  const docInfo = d => d ? {id: d.ref.id, name: d.ref.name || "", kind: d.ref.kind || ""} : null;
  const stretchSize = st => st ? 64 + 48 * (st.base.length + st.path.length) : 0;
  const isWire = (node, item) => node.doc && node.path === "items" && item?.kind === "wire";
  const libraryListeners = new Set(), pathReplayHooks = new Map();
  let instanceSeq = 0;
  const onPathReplay = (id, fn) => { if (typeof fn === "function") pathReplayHooks.set(id, fn);
    else pathReplayHooks.delete(id); return () => { if (pathReplayHooks.get(id) === fn) pathReplayHooks.delete(id); }; };

  // ---- content hashes (53-bit exact dual FNV+Murmur) -------------------------------------------
  const pack = (a, b) => (a >>> 0) * H21 + ((b >>> 0) & (H21 - 1)), link = (a, b) => mix(a, b) % HM;
  function hstr(s, h = 0) {
    let a = H_A ^ (h % H21), b = H_B ^ Math.floor(h / H21);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, H_MA); b = Math.imul(b ^ c, H_MB); b ^= b >>> 15; }
    return pack(a ^ s.length, b);
  }
  function mix(h, x) {
    let a = Math.floor(h / H21) | 0, b = (h % H21) | 0; const xa = Math.floor(x / H21) | 0, xb = (x % H21) | 0;
    a = Math.imul(a ^ xa, H_MA) ^ Math.imul(xb + 0x165667b1, H_MX); a ^= a >>> 13;
    b = Math.imul((b ^ xb) + xa, H_MB); b ^= b >>> 15; b = Math.imul(b ^ (a >>> 7), 0x85ebca6b);
    return pack(a, b);
  }
  const sample = s => {
    if (s.length <= 4096) return hstr(s);
    let h = hstr(s.slice(-256), hstr(s.slice(0, 256), s.length));
    for (let i = 0, step = Math.floor(s.length / 64); i < 64; i++) h = hstr(s.substr(i * step, 16), h);
    return h;
  };
  const sampleList = a => {
    let h = hstr("[" + a.length);
    for (let i = 0, step = Math.max(1, Math.floor(a.length / 64)); i < a.length; i += step) h = mix(h, part(a[i]));
    return mix(h, part(a[a.length - 1]));
  };
  const part = y => (Array.isArray(y) || ArrayBuffer.isView(y)) && /** @type {ArrayLike<any>} */ (y).length > 64 ? sampleList(y) : typeof y === "string" ? sample(y) : hstr(js(y));
  const shHash = v => { let h = 7; for (let i = 0; i < v.sh.length; i += 2) h = mix(mix(h, hstr(v.sh[i])), part(v.sh[i + 1])); return h; };
  const keyShapeHashes = new WeakMap();
  let sha = 0, shb = 0;
  function hashKeyShape(ks) {
    let pair = keyShapeHashes.get(ks);
    if (!pair) {
      let a = H_A ^ ks.length, b = H_B;
      for (let i = 0; i < ks.length; i++) {
        const s = ks[i];
        for (let j = 0; j < s.length; j++) { const c = s.charCodeAt(j); a = Math.imul(a ^ c, H_MA); b = Math.imul(b ^ c, H_MB); b ^= b >>> 15; }
        a = Math.imul(a ^ 0xff, H_MA); b = Math.imul(b ^ s.length, H_MB);
      }
      keyShapeHashes.set(ks, pair = [a, b]);
    }
    sha = Math.imul(sha ^ pair[0], H_MA); shb = Math.imul(shb ^ pair[1], H_MB); shb ^= shb >>> 15;
  }
  function hashSnapVal(sv) {
    if (sv === null) { sha = Math.imul(sha ^ 17, H_MA); shb = Math.imul(shb ^ 17, H_MB); return; }
    const t = typeof sv;
    if (t === "string") {
      let a = Math.imul(sha ^ 13, H_MA), b = Math.imul(shb ^ sv.length, H_MB);
      for (let i = 0; i < sv.length; i++) { const c = sv.charCodeAt(i); a = Math.imul(a ^ c, H_MA); b = Math.imul(b ^ c, H_MB); b ^= b >>> 15; }
      sha = a ^ sv.length; shb = b; return;
    }
    if (t === "number") { snapF64[0] = sv === 0 ? 0 : sv; sha = Math.imul(sha ^ snapI32[0], H_MA) ^ Math.imul(snapI32[1], H_MX); shb = Math.imul(shb ^ snapI32[1], H_MB); shb ^= shb >>> 15; return; }
    if (t === "boolean") { const v = sv ? 23 : 29; sha = Math.imul(sha ^ v, H_MA); shb = Math.imul(shb ^ v, H_MB); return; }
    const tag = sv[0];
    if (tag === OBJ_TAG) { hashKeyShape(sv[1]); for (let i = 2; i < sv.length; i++) hashSnapVal(sv[i]); return; }
    if (tag === ARR_TAG) { sha = Math.imul(sha ^ 31, H_MA); shb = Math.imul(shb ^ (sv.length - 1), H_MB); for (let i = 1; i < sv.length; i++) hashSnapVal(sv[i]); return; }
    let a = Math.imul(sha ^ 37, H_MA), b = Math.imul(shb ^ sv.length, H_MB);
    for (let i = 0; i < sv.length; i++) { snapF64[0] = sv[i]; a = Math.imul(a ^ snapI32[0], H_MA) ^ Math.imul(snapI32[1], H_MX); b = Math.imul(b ^ snapI32[1], H_MB); b ^= b >>> 15; }
    sha = a; shb = b;
  }
  function snapHash(sn) { sha = H_A; shb = H_B; hashKeyShape(sn[0]); for (let i = 2; i < sn.length; i++) hashSnapVal(sn[i]); return pack(sha, shb); }
  const valHash = v => typeof v === "string" ? hstr(v) : isSnap(v) ? snapHash(v) : v?.table ? v.hash : v?.sh ? (v.hash ??= shHash(v)) : v?.t ? nodeHash(v) : hstr(js(v));
  const keyHashes = new Map();
  const keyHash = k => { let h = keyHashes.get(k); if (h === undefined) { if (keyHashes.size > 65536) keyHashes.clear(); keyHashes.set(k, h = hstr(k)); } return h; };
  const kidHash = (n, k, kid) => {
    if (typeof kid !== "string") return nodeHash(kid);
    const kh = n.kh ??= new Map(), c = kh.get(k); if (c && c[0] === kid) return c[1];
    const x = hstr(kid); kh.set(k, [kid, x]); return x;
  };
  // n.hs and n.hp, a list's element hashes and what each adds to n.sum, are flat doubles; -1: not known.
  const blankHashes = n => new Float64Array(n).fill(-1);
  function editHashes(arr, removed, inserted) {
    const out = blankHashes(arr.length - removed.length + inserted.length); let i = 0, j = 0, r = 0, q = 0;
    while (j < out.length) if (inserted[q]?.[0] === j) { q++; j++; } else if (removed[r]?.[0] === i) { r++; i++; }
      else { const to = i + Math.min((removed[r]?.[0] ?? arr.length) - i, (inserted[q]?.[0] ?? out.length) - j); out.set(arr.subarray(i, to), j); j += to - i; i = to; }
    return out;
  }
  const drop = (n, i) => { const hp = n.hp; if (i < hp.length && hp[i] >= 0) { n.sum = (n.sum - hp[i] + HM) % HM; hp[i] = -1; n.todo.push(i); } };
  function listHash(n) {
    const V = n.vals, N = V.length, hs = n.hs ??= blankHashes(N), of = i => hs[i] < 0 ? (hs[i] = valHash(V[i])) : hs[i];
    if (n.sum === undefined) {
      const hp = n.hp = blankHashes(N); let sum = 0;
      for (let i = 0; i < N; i++) { hp[i] = link(i ? hs[i - 1] : 19, of(i)); sum = (sum + hp[i]) % HM; }
      n.sum = sum; n.todo = [];
    } else if (n.todo.length) {
      const hp = n.hp; let sum = n.sum;
      for (const i of n.todo) if (i < N && hp[i] < 0) { hp[i] = link(i ? of(i - 1) : 19, of(i)); sum = (sum + hp[i]) % HM; }
      n.sum = sum; n.todo.length = 0;
    }
    return mix(mix(11, N), n.sum);
  }
  function nodeHash(n) {
    if (n.t === "o") {
      if (n.hr !== undefined) return n.hr;
      let h = 3, plainOnly = true;
      for (const [k, kid] of n.kids) { if (typeof kid !== "string") plainOnly = false; h = mix(mix(h, keyHash(k)), kidHash(n, k, kid)); }
      return plainOnly ? (n.hr = h) : h;
    }
    if (n.t === "l") { let h = 5; for (const v of n.vals) h = mix(h, valHash(v)); return mix(h, n.vals.length); }
    return n.hr ??= listHash(n);
  }

  // ---- table cell chunks (flat 64-row chunks with boundary-independent rolling digest) ----------
  const cellCount = c => c?.count || 0, cellChunks = c => c ? c.chunks : [];
  const chunkOf = (raw, count) => ({raw, count, bytes: raw.length});
  const chunkFromRows = rows => ({rows, count: rows.length, bytes: rows.reduce((s, r) => s + r.length + 8, 0)});
  const chunkText = c => c.raw ?? "[" + c.rows.join(",") + "]";
  const zeroDigest = {a: 0, b: 0, ap: 1, bp: 1};
  const appendDigest = (l, r) => ({a: (Math.imul(l.a, r.ap) + r.a) | 0, b: (Math.imul(l.b, r.bp) + r.b) | 0, ap: Math.imul(l.ap, r.ap), bp: Math.imul(l.bp, r.bp)});
  function chunkRows(chunk) {
    if (chunk.rows) return chunk.rows;
    const rows = [], raw = chunk.raw; let start = 1, depth = 0, quoted = false;
    for (let i = 1; i < raw.length - 1; i++) {
      const c = raw[i];
      if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
      else if (c === '"') quoted = true; else if (c === "{" || c === "[") depth++; else if (c === "}" || c === "]") depth--;
      else if (c === "," && depth === 0) { rows.push(raw.slice(start, i)); start = i + 1; }
    }
    rows.push(raw.slice(start, -1)); return chunk.rows = rows;
  }
  function digestChunk(chunk) {
    if (chunk.digest) return chunk.digest;
    const raw = chunkText(chunk); let {a, b, ap, bp} = zeroDigest;
    // Closing bracket hashes as comma so chunk boundaries stay invisible after split/delete/append.
    for (let i = 1; i < raw.length; i++) {
      const code = i === raw.length - 1 ? 44 : raw.charCodeAt(i);
      a = (Math.imul(a, H_MA) + code) | 0; b = (Math.imul(b, H_MB) + code) | 0; ap = Math.imul(ap, H_MA); bp = Math.imul(bp, H_MB);
    }
    return chunk.digest = {a, b, ap, bp};
  }
  const digestCells = cells => !cells?.chunks.length ? zeroDigest : cells.digest ??= cells.chunks.reduce((d, c) => appendDigest(d, digestChunk(c)), zeroDigest);
  const buildCells = chunks => { if (!chunks.length) return null; let count = 0, bytes = 64 + chunks.length * 8;
    for (const c of chunks) { count += c.count; bytes += c.bytes; } return {chunks, count, bytes}; };
  function setCell(cells, offset, before, after) {
    if (offset < 0) return undefined;
    if (!cells) return !before && offset === 0 && after ? buildCells([chunkFromRows([after])]) : undefined;
    const chunks = cells.chunks; let idx = 0, start = 0;
    while (idx < chunks.length) { const end = start + chunks[idx].count; if (offset < end || (offset === end && !before && idx === chunks.length - 1)) break; start = end; idx++; }
    if (idx === chunks.length) return undefined;
    const rows = chunkRows(chunks[idx]).slice(), within = offset - start;
    if (before && rows[within] !== before) return undefined;
    rows.splice(within, before ? 1 : 0, ...(after ? [after] : []));
    const next = chunks.slice();
    if (rows.length > CELL_CHUNK) { const split = rows.splice(CELL_CHUNK >> 1); next.splice(idx, 1, chunkFromRows(rows), chunkFromRows(split)); }
    else if (rows.length) next[idx] = chunkFromRows(rows); else next.splice(idx, 1);
    return buildCells(next);
  }
  const tableState = item => { const w = item?.widget, s = w?.state;
    return item?.kind === "textframe" && w?.type === "table" && s?.tableVersion === 1 && Array.isArray(s.cells) && !item.toJSON && !w.toJSON && !s.toJSON && !s.cells.toJSON ? s : null; };
  const itemFrame = item => js({...item, widget: {...item.widget, state: null}});
  const tableShell = (item, state) => js({...item, widget: {...item.widget, state: {...state, cells: null}}});
  const cellArrayJSON = value => "[" + cellChunks(value.cells).map(c => chunkText(c).slice(1, -1)).join(",") + "]";
  const tableHole = shell => { const key = '"cells":', m = key + "null", s = shell.indexOf(m);
    return s >= 0 && s === shell.lastIndexOf(m) ? [shell.slice(0, s + key.length), shell.slice(s + m.length)] : null; };
  function sameLockedTable(e, was) {
    const ts = tableState(e); if (!ts || ts.cells.length !== cellCount(was.cells) || tableShell(e, ts) !== was.shell) return false;
    let at = 0; for (const prior of cellChunks(was.cells)) { if (js(ts.cells.slice(at, at + prior.count)) !== chunkText(prior)) return false; at += prior.count; }
    return true;
  }
  function tableCellEdit(record, dir = 1) {
    const {tableEdit, cellOffset} = record; if (!tableEdit) return null;
    if (cellOffset === undefined) {
      const {before, after} = record, {before: oldC, after: newC} = tableEdit;
      if (!oldC || !newC) {
        const cell = oldC || newC, big = oldC ? before : after, small = oldC ? after : before, at = big.indexOf(cell);
        if (at < 1 || big.indexOf(cell, at + 1) >= 0) return null;
        let s = at, e = at + cell.length;
        if (big[s - 1] === ",") s--; else if (big[e] === ",") e++; else if (big[s - 1] !== "[" || big[e] !== "]") return null;
        if (small !== big.slice(0, s) + big.slice(e)) return null;
      } else {
        const at = after.indexOf(newC);
        if (!(at >= 0 && after.indexOf(newC, at + 1) < 0 && before.startsWith(oldC, at) && before.slice(0, at) === after.slice(0, at) && before.slice(at + oldC.length) === after.slice(at + newC.length))) return null;
      }
    }
    const {id, before, after} = tableEdit; return {id, before: JSON.parse(dir > 0 ? before : after), after: JSON.parse(dir > 0 ? after : before)};
  }

  // ---- structural & projection helpers ---------------------------------------------------------
  const anchorsOf = n => { let last = null, out = null; for (const k of Object.keys(n.ref)) { if (UNTRACKED.has(k)) (out ||= {})[k] = last; else if (!skip(n.ref[k])) last = k; } return out; };
  const sameAnchors = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function edit(arr, removed, inserted, pick) {
    if (removed.length === inserted.length && removed.every((op, i) => op[0] === inserted[i][0])) { for (const op of inserted) arr[op[0]] = op[pick]; return; }
    if (removed.length + inserted.length <= SPLICE_MAX) { for (let r = removed.length - 1; r >= 0; r--) arr.splice(removed[r][0], 1);
      for (const op of inserted) arr.splice(op[0], 0, op[pick]); return; }
    const kept = []; for (let i = 0, r = 0; i < arr.length; i++) { if (r < removed.length && removed[r][0] === i) r++; else kept.push(arr[i]); }
    arr.length = kept.length + inserted.length;
    for (let j = 0, a = 0, q = 0; j < arr.length; j++) arr[j] = q < inserted.length && inserted[q][0] === j ? inserted[q++][pick] : kept[a++];
  }
  // Places by object (n.at) and by id (n.atId); each map is made when it is first asked for.
  const trackAt = (n, e, i, byId) => { if (!isObj(e)) return; if (!byId) n.at.set(e, i); else if (typeof e.id === "string") { if (n.atId.has(e.id)) (n.twins ??= new Set()).add(e.id); n.atId.set(e.id, i); } };
  function place(n, h) {
    const R = n.refs, byId = typeof h === "string", map = byId ? "atId" : "at"; let at = n[map];
    if (!at) { if (!n.at && !n.atId) n.drift = 0; at = n[map] = new Map(); if (byId) n.twins = null; for (let i = R.length - 1; i >= 0; i--) trackAt(n, R[i], i, byId); }
    const i = at.get(h); if (i === undefined) return -1;
    const is = j => { const e = R[j]; return e === h || byId && isObj(e) && e.id === h; };
    if (is(i)) return i;
    for (let d = 1; d <= n.drift; d++) { if (i - d >= 0 && is(i - d)) { at.set(h, i - d); return i - d; } if (i + d < R.length && is(i + d)) { at.set(h, i + d); return i + d; } }
    at.delete(h); return -1;
  }
  const holdLock = (n, i) => { const v = n.vals[i];
    if (isSnap(v) ? snapIsLocked(v) : typeof v === "string" ? v.includes('"locked":true') : !!v?.table && v.shell.includes('"locked":true')) n.locked.add(n.refs[i]);
    else n.locked.delete(n.refs[i]); };
  const lockedOf = n => { if (!n.locked) { n.locked = new Set(); for (let i = 0; i < n.vals.length; i++) holdLock(n, i); } return n.locked; };
  function declaredStructure(n, named, v = n.ref) {
    const R = n.refs, N = R.length, M = v.length, at = [], fresh = [], removed = [], inserted = [];
    for (const h of named) { const i = place(n, h); if (i >= 0) at.push(i); else if (isObj(h)) fresh.push(h); }
    let last = -1;
    for (const i of at.sort((a, b) => a - b)) {
      if (i === last) continue; last = i; const j = i - removed.length; if (j < M && v[j] === R[i]) continue;
      if (i > removed.length && removed.at(-1)?.[0] !== i - 1 && v[j - 1] !== R[i - 1]) return null;
      removed.push([i, R[i], n.vals[i], R[i - 1]]);
    }
    const kept = N - removed.length;
    if (kept > M || kept && removed.at(-1)?.[0] !== N - 1 && v[kept - 1] !== R[N - 1]) return null;
    for (let j = kept; j < M; j++) { if (isObj(v[j]) && place(n, v[j]) >= 0) return null; inserted.push([j, v[j], null, v[j - 1]]); }
    if (fresh.length) { const tail = new Set(inserted.map(op => op[1])); for (const h of fresh) if (!tail.has(h)) return null; }
    return {removed, inserted};
  }
  function declaredOrder(n, named) {
    const R = n.refs, v = n.ref; if (v.length !== R.length) return null;
    const at = [], held = new Set(), removed = [], inserted = [], seen = new Set();
    for (const h of named) { const i = place(n, h); if (i >= 0 && !held.has(R[i])) { at.push(i); held.add(R[i]); } }
    for (const i of at.sort((a, b) => a - b)) { const e = v[i]; if (!held.has(e) || seen.has(e)) return null;
      seen.add(e); if (e !== R[i]) { removed.push([i, R[i], n.vals[i], R[i - 1]]); inserted.push([i, e, null, v[i - 1]]); } }
    return {removed, inserted};
  }
  const partValue = v => isSnap(v) ? snapField(v, "kind") === "part" : typeof v === "string" && v.includes('"kind":"part"');
  function sheetTreeValue(value) {
    if (isSnap(value)) {
      const kind = snapField(value, "kind");
      if (kind === "sheetsymbol") {
        const rep = snapField(value, "repeat"), ent = snapField(value, "entries"), repObj = Array.isArray(rep) && rep[0] === OBJ_TAG ? rep : null;
        const rf = k => { if (!repObj) return undefined; const ks = repObj[1]; for (let i = 0; i < ks.length; i++) if (ks[i] === k) return repObj[i + 2]; return undefined; };
        const hasEntries = Array.isArray(ent) && ent[0] !== OBJ_TAG && (ent[0] === ARR_TAG ? ent.length > 1 : ent.length > 0);
        return JSON.stringify([snapField(value, "id"), snapField(value, "sheet"), snapField(value, "name"), rf("name"), rf("from"), rf("to"), hasEntries]);
      }
      if (kind === "port") return JSON.stringify([snapField(value, "id"), snapField(value, "text"), snapField(value, "io")]);
      if (kind === "netlabel") {
        const sp = snapField(value, "schPaint");
        if (Array.isArray(sp) && sp[0] === OBJ_TAG) { const ks = sp[1]; for (let i = 0; i < ks.length; i++) if (ks[i] === "type" && sp[i + 2] === "port") return JSON.stringify([snapField(value, "id"), snapField(value, "text"), snapField(value, "io")]); }
      }
      return "";
    }
    if (typeof value !== "string") return "";
    if (value.includes('"kind":"sheetsymbol"')) { const s = JSON.parse(value);
      if (s.kind === "sheetsymbol") return JSON.stringify([s.id, s.sheet, s.name, s.repeat?.name, s.repeat?.from, s.repeat?.to, !!s.entries?.length]); }
    else if (value.includes('"kind":"port"') || value.includes('"type":"port"')) { const p = JSON.parse(value);
      if (p.kind === "port" || p.kind === "netlabel" && p.schPaint?.type === "port") return JSON.stringify([p.id, p.text, p.io]); }
    return "";
  }
  const emptyTuning = v => v?.t === "o" && [...v.kids].every(([k, x]) => k === "meanders" || k === "version" || k === "groups" && x?.t === "a" && !x.refs.length || k === "targets" && x === "{}");
  const meanderRecord = r => { const p = r.node.path;
    return p === "lengthTuning.meanders" || p.startsWith("lengthTuning.meanders.") || r.t === "k" && (p === "lengthTuning" ? r.key === "meanders" : p === "" && r.key === "lengthTuning" && [r.before, r.after].every(v => v === undefined || emptyTuning(v))); };
  function updateProjection(entry, id, item, oldKinds) {
    const before = oldKinds?.has(id) ? oldKinds.get(id) : entry.byId.get(id)?.kind, after = item?.kind;
    if (before !== after) { if (before) entry.counts.set(before, entry.counts.get(before) - 1); if (after) entry.counts.set(after, (entry.counts.get(after) || 0) + 1); }
    if (item) entry.byId.set(id, item); else entry.byId.delete(id);
    const labelled = entry.labels.get(id), r = item && typeof item.ref === "string" && item.ref ? item.ref : null, nm = item && typeof item.name === "string" && item.name ? item.name : null;
    const sameLabels = !labelled ? (!r && !nm) : (r && nm ? labelled.length === 2 && labelled[0] === r && labelled[1] === nm : r || nm ? labelled.length === 1 && labelled[0] === (r || nm) : false);
    if (!sameLabels) {
      if (labelled) for (const k of labelled) { const s = entry.named.get(k); if (s && s.delete(id) && !s.size) entry.named.delete(k); }
      if (r || nm) { const now = r && nm ? [r, nm] : [r || nm]; entry.labels.set(id, now); for (const k of now) getOr(entry.named, k, () => new Set()).add(id); }
      else if (labelled) entry.labels.delete(id);
    }
    if (after === "part") { entry.parts.set(id, item); entry.components = null; } else if (entry.parts.delete(id)) entry.components = null;
    const was = entry.defs.get(id), def = after === "part" ? item.def : undefined;
    if (was !== undefined && (was !== def || entry.uses.get(was)?.get(id) !== item)) { const m = entry.uses.get(was); if (m) { m.delete(id); if (!m.size) entry.uses.delete(was); } }
    if (def === undefined) { entry.defs.delete(id); return; }
    if (was === def && entry.uses.get(def)?.get(id) === item) return;
    entry.defs.set(id, def); getOr(entry.uses, def, () => new Map()).set(id, item);
  }
  const broughtBack = (r, dir) => r.t === "r" ? [dir > 0 ? r.after : r.before]
    : r.t === "k" ? ((dir > 0 ? r.after : r.before)?.t && r.before !== r.after ? [dir > 0 ? r.after : r.before] : NOTHING)
    : r.t === "s" && r.node.t === "l" ? (dir > 0 ? opsOf(r).inserted : opsOf(r).removed).map(op => op[2]).filter(v => v?.t) : NOTHING;
  const dragging = (doc, rh) => { const h = rh || WaffleKernelHost.activeEditor(); return !!h?.drag?.()?.before && (!doc || h.doc?.() === doc); };
  const cellProofs = sc => { for (const m of sc.tableCells.values()) for (const v of m.values()) if (v) return true; return false; };

  // ---- per-project journal instance ------------------------------------------------------------
  class Journal {
    constructor(host = {}) {
      const epochBase = (instanceSeq++) * 1000000;
      this.host = host; this.P = host.pours || (() => null);
      this.recordCoppers = new WeakMap(); this.liveTables = new WeakMap(); this.tableValues = new WeakSet();
      this.wireShadow = new WeakMap(); this.wireEdits = new WeakMap(); this.wireSplices = new WeakMap(); this.outsideLeft = new WeakMap();
      this.docVersions = new WeakMap(); this.definitionVersions = new WeakMap(); this.sheetCaches = new WeakMap(); this.libSet = null;
      this.recordCursors = new WeakMap(); this.itemProjections = new WeakMap(); this.serialOf = new WeakMap();
      this.serials = this.editing = this.shadowGen = this.peerDepth = this.everyItems = this.everyOuter = 0;
      this.diskEpoch = this.jbase = this.floor = this.outer = this.libraryVersion = this.libBase = this.inPlaceBase = epochBase;
      this.projectVersion = this.parameterVersion = this.assemblyVersion = this.sheetTreeVersion = this.familyVersion = epochBase;
      this.anchoring = null; this.kept = {root: null, gen: -1, hash: 0}; this.jlog = []; this.libLog = [];
      this.vs = {scoped: 0, full: 0, structure: 0, told: 0, missed: 0, tableCells: 0, tableSnapshots: 0, library: 0, defs: 0, restored: 0};
      this.clear();
    }

    // ---- pour copper & shallow values ----------------------------------------------------------
    end() { return this.base + this.log.length; }
    jend() { return this.jbase + this.jlog.length; }
    strict() { return this.host.verify?.() ?? false; }
    shallowOf(e) { const sh = [], h = this.P()?.heldFields?.(e) || null, c = h && this.P().copperOf(e);
      let data = 0; for (const k of Object.keys(e)) { const x = h?.[k] ? c : e[k]; if (skip(x)) continue;
        sh.push(k, x); if (typeof x === "string") data += x.length; } return {sh, bytes: 16 + sh.length * 8, data}; }
    sameShallow(e, v) { const sh = v.sh, h = this.P()?.heldFields?.(e) || null, c = h && this.P().copperOf(e);
      let i = 0; for (const k of Object.keys(e)) { const x = h?.[k] ? c : e[k]; if (skip(x)) continue;
        if (sh[i] !== k || sh[i + 1] !== x) return false; i += 2; } return i === sh.length; }
    copperIn(v) { if (!v?.sh) return null; for (let i = 1; i < v.sh.length; i += 2) if (this.P()?.isCopper?.(v.sh[i])) return v.sh[i]; return null; }
    setField(o, k, x) { if (this.P()?.isCopper?.(x)) this.P().withCopper(o, x, k); else o[k] = x; }
    fromShallow(v) { const o = {}; for (let i = 0; i < v.sh.length; i += 2) this.setField(o, v.sh[i], v.sh[i + 1]); return o; }
    pourSizes(c, visit) { if (c.sh) visit(c, c.data); else this.P()?.copperRunSizes?.(c, visit); }
    poursIn(v, out) { if (v?.t) { if (v.t !== "a" || v.sh) for (const x of (v.kids || v.vals).values()) this.poursIn(x, out); } else if (v?.sh) out.push(this.copperIn(v) || v); return out; }
    held(v) { return v && v.sh ? 64 + (this.copperIn(v) ? v.data : 0) : size(v); }
    coppersOf(r, redo) { let l = this.recordCoppers.get(r); if (!l) this.recordCoppers.set(r, l = this.listCoppers(r)); return l[redo ? 1 : 0]; }
    listCoppers(r) {
      const list = r.t !== "r" && r.node.sh;
      if (r.t === "e" && !list || r.t === "s" && !list && r.node.t !== "l" || r.t === "k" && !r.before?.t && !r.after?.t) return NONE_HELD;
      const v = r.t === "s" ? null : valuesOf(r), ops = r.t === "s" ? opsOf(r) : null, out = [], came = [];
      for (const x of v ? [v.before] : ops.removed.map(op => op[2])) this.poursIn(x, out);
      for (const x of v ? [v.after] : ops.inserted.map(op => op[2])) this.poursIn(x, came);
      if (list) { const all = out.concat(came); return [all, all]; }
      const left = new Set(out), here = new Set(came); return [out.filter(c => !here.has(c)), came.filter(c => !left.has(c))];
    }

    // ---- scope & hints -------------------------------------------------------------------------
    addScope(hint) {
      const sc = this.scope ??= {docs: new Map(), library: false, tableCells: new Map(), fields: new Map(), rest: false, orders: null, libraryOrder: false};
      let said = false;
      for (const h of Array.isArray(hint) ? hint : [hint]) {
        if (!h) continue;
        if (Array.isArray(h.library)) { if (sc.library !== true) { sc.library ||= new Set();
            for (const x of h.library) if (isObj(x) || typeof x === "string") sc.library.add(x); } if (h.order) sc.libraryOrder = true;
          said = true; }
        else if (h.library) sc.library = said = true;
        if (h.fields) { said = true; const owner = h.doc ?? null; if (h.fields === true) sc.fields.set(owner, true);
          else if (sc.fields.get(owner) !== true) { const set = getOr(sc.fields, owner, () => new Set());
            for (const k of h.fields) set.add(k); } }
        if (!h.doc) continue;
        const s = getOr(sc.docs, h.doc, () => new Set()), proofs = getOr(sc.tableCells, h.doc, () => new Map());
        if (h.order) (sc.orders ??= new Set()).add(h.doc);
        for (const i of h.items || []) if (isObj(i) || typeof i === "string") { s.add(i); said = true;
          const id = typeof i === "string" ? i : i.id; if (id) proofs.set(id, !proofs.has(id) && h.tableCell?.item === i ? h.tableCell : null); }
      }
      if (!said) sc.rest = true;
    }
    hinted(hint) { if (hint && !this.dirty) { this.addScope(hint); if (this.told.length) this.addScope(this.told); } else this.dirty = true;
      this.told = []; this.open = false; this.uncompared = true; }
    /** @param {any} hint @param {Project} [project] */
    wrote(hint, project) { const live = this.root?.ref, named = h => h.items?.length || h.fields || h.library === true || h.library?.length, mine = live ? [hint].flat().filter(h => named(h) && (h.doc ? live.documents?.includes(h.doc) : project === live)) : [];
      if (mine.length) { if (this.open || !this.uncompared) { for (const h of mine) this.told.push(h); } else this.record(live, mine); } }

    // ---- shadow hashing & invalidation ---------------------------------------------------------
    rootHash() { return this.kept.root === this.root && this.kept.gen === this.shadowGen ? this.kept.hash : (this.kept.root = this.root, this.kept.gen = this.shadowGen, this.kept.hash = nodeHash(this.root)); }
    unkey(n) { n.hr = undefined; this.shadowGen++; }
    leaf(n, i) { n.hr = undefined; this.shadowGen++; if (n.locked) holdLock(n, i); if (!n.hs) return; n.hs[i] = -1; if (n.sum !== undefined) { drop(n, i); drop(n, i + 1); } }
    reshape(n, removed, inserted) {
      n.hr = undefined; this.shadowGen++;
      if (n.locked) { for (const op of removed) n.locked.delete(op[1]); for (const op of inserted) holdLock(n, op[0]); }
      if (n.at || n.atId) {
        const was = n.refs.length - inserted.length;
        for (const op of removed) if (isObj(op[1])) { n.at?.delete(op[1]); n.atId?.delete(op[1].id); }
        for (const op of inserted) { if (n.at) trackAt(n, op[1], op[0], false); if (n.atId) trackAt(n, op[1], op[0], true); }
        if (removed.length || inserted.length && inserted[0][0] < was) n.drift += removed.length + inserted.length;
        if (n.drift > 4096) n.at = n.atId = null;
      }
      if (!n.hs) return;
      if (n.sum !== undefined && n.todo.length * (removed.length + inserted.length) > 4096) n.sum = undefined;
      if (n.sum === undefined) { n.hs = editHashes(n.hs, removed, inserted); n.hp = null; return; }
      for (const op of removed) { drop(n, op[0]); drop(n, op[0] + 1); }
      const gone = new Set(removed.map(op => op[0])), todo = [];
      for (const i of n.todo) { if (gone.has(i)) continue; let x = i; for (const op of removed) { if (op[0] < i) x--;
          else break; } for (const op of inserted) { if (op[0] <= x) x++; else break; } todo.push(x); }
      n.hs = editHashes(n.hs, removed, inserted); n.hp = editHashes(n.hp, removed, inserted); n.todo = todo;
      for (const op of inserted) { todo.push(op[0]); drop(n, op[0] + 1); }
    }
    forget(n) {
      n.hr = undefined; this.shadowGen++;
      if (n.t === "o") { n.kh = undefined; for (const kid of n.kids.values()) if (typeof kid === "object") this.forget(kid); return; }
      if (n.t === "l") { for (const v of n.vals) if (v?.t) this.forget(v); return; }
      n.sum = undefined; n.hp = n.hs = null;
      for (const v of n.vals) if (v?.sh) v.hash = undefined;
    }
    prime(deadline) {
      if (!this.root) return false;
      let k = 0;
      const walk = n => {
        if (n.t === "o") { for (const kid of n.kids.values()) if (typeof kid === "object" && !walk(kid)) return false; return true; }
        if (n.t === "l") { for (const v of n.vals) if (v?.t && !walk(v)) return false; return true; }
        const V = n.vals, hs = n.hs ??= blankHashes(V.length); if (n === n.doc?.kids.get("items")) lockedOf(n);
        for (let i = 0; i < V.length; i++) if (hs[i] < 0) { hs[i] = valHash(V[i]); if (deadline && ++k % 256 === 0 && deadline.timeRemaining() < 1) return false; }
        return true;
      };
      if (!walk(this.root)) return false;
      nodeHash(this.root); return true;
    }

    // ---- tables & wire stretch -----------------------------------------------------------------
    tableValue(id, shell, frame, cells, shellDigest = {hole: tableHole(shell)}) {
      let hash; const value = {table: true, id, shell, frame, cells, shellDigest, version: {}, bytes: shell.length + frame.length + (cells?.bytes || 0),
        get hash() { if (hash === undefined) { const d = digestCells(cells); hash = mix(shellDigest.hash ??= hstr(shell), mix(cellCount(cells), pack(d.a, d.b))); } return hash; }};
      this.tableValues.add(value); return value;
    }
    captureTable(item, state, was) {
      const frame = itemFrame(item), shell = tableShell(item, state), chunks = [];
      if (was?.table && state.cells.length === cellCount(was.cells)) {
        let at = 0, same = true;
        for (const prior of cellChunks(was.cells)) { const raw = js(state.cells.slice(at, at + prior.count)), eq = raw === chunkText(prior);
          chunks.push(eq ? prior : chunkOf(raw, prior.count)); at += prior.count; same &&= eq; }
        if (same) { const value = shell === was.shell ? was : this.tableValue(item.id, shell, frame, was.cells); this.liveTables.set(item, {state, value}); return value; }
      } else for (let at = 0; at < state.cells.length; at += CELL_CHUNK) { const rows = state.cells.slice(at, at + CELL_CHUNK); chunks.push(chunkOf(js(rows), rows.length)); }
      const value = this.tableValue(item.id, shell, frame, buildCells(chunks)); this.liveTables.set(item, {state, value}); return value;
    }
    snapshotJSON(value) {
      if (!value?.table) return value; this.vs.tableSnapshots++;
      const hole = value.shellDigest.hole; if (hole) return hole[0] + cellArrayJSON(value) + hole[1];
      const item = JSON.parse(value.shell); item.widget.state.cells = JSON.parse(cellArrayJSON(value)); return js(item);
    }
    parse(v) { return isSnap(v) ? snapToValue(v) : typeof v === "string" ? JSON.parse(v) : v?.table ? JSON.parse(this.snapshotJSON(v)) : v?.sh ? this.fromShallow(v) : v && typeof v === "object" ? v.ref : v; }
    /** @returns {{t:string,node:any,ref:any,before?:any,after?:any,tableEdit?:any,cellOffset?:number,peer?:boolean}} */
    elementEdit(n, ref, before, after, tableEdit, offset) {
      if (!before?.table && !after?.table) {
        if (isSnap(before) || isSnap(after)) return /** @type {any} */ (new SnapEdit(n, ref, before, after, tableEdit));
        return {t: "e", node: n, ref, ...(tableEdit && {tableEdit}), before, after};
      }
      /** @type {{t:string,node:any,ref:any,before?:any,after?:any,tableEdit?:any,cellOffset?:number,peer?:boolean}} */
      const r = {t: "e", node: n, ref, ...(tableEdit && {tableEdit})};
      if (offset !== undefined) r.cellOffset = offset; editValues.set(r, {before, after});
      return Object.defineProperties(r, {before: {enumerable: true, get: () => this.snapshotJSON(before)}, after: {enumerable: true, get: () => this.snapshotJSON(after)}});
    }
    captureCell(n, item, was, proof) {
      if (!proof || !was?.table) return null;
      const state = tableState(item), known = this.liveTables.get(item);
      if (!state || known?.value !== was || known.state !== proof.prior || proof.next !== state || itemFrame(item) !== was.frame) return null;
      const change = this.host.tables?.()?.cellTransition(proof.prior, state); if (!change) return null;
      const {before, after, offset} = change, old = before ? js(before) : null, next = after ? js(after) : null;
      if (!before && offset !== cellCount(was.cells)) return null;
      const cells = setCell(was.cells, offset, old, next); if (cells === undefined) return null;
      const value = this.tableValue(was.id, was.shell, was.frame, cells, was.shellDigest); this.liveTables.set(item, {state, value}); this.vs.tableCells++;
      return this.elementEdit(n, item, was, value, {id: item.id, before: old, after: next}, offset);
    }
    tableCellHint(item) { const t = this.host.tables?.(), c = t?.isItem(item) && t.recentCellEdit?.(item.widget.state);
      return c ? {id: item.id, before: c.before ? js(c.before) : null, after: c.after ? js(c.after) : null} : null; }
    tableItemSnapshot(record, dir) { const vals = editValues.get(record), val = vals ? (dir > 0 ? vals.after : vals.before) : record;
      return this.tableValues.has(val) ? {id: val.id, tableJSON: () => this.snapshotJSON(val)} : null; }
    wire(item, st, restore) { if (restore) this.host.restoreWireStretch?.(item, st); if (st) this.wireShadow.set(item, st); else this.wireShadow.delete(item); return st; }
    captureElementEdit(node, item, before, after, hint) { const r = this.elementEdit(node, item, before, after, hint);
      if (isWire(node, item)) { const old = this.wireShadow.get(item), next = this.wire(item, this.host.wireStretch?.(item));
        if (old || next) this.wireEdits.set(r, [old, next]); } return r; }

    // ---- shadow build & visit ------------------------------------------------------------------
    itemsNode(doc) { const L = this.root?.kids.get("documents"), k = L?.t === "l" ? L.refs.indexOf(doc) : -1, n = k >= 0 ? L.vals[k]?.kids?.get("items") : null; return n?.t === "a" ? n : null; }
    build(v, t, depth, path, doc, old) {
      const n = {t, ref: v, depth, path, doc};
      if (t === "o") {
        if (depth === 1 && path === "") n.doc = n; n.kids = new Map();
        for (const k of Object.keys(v)) { const x = v[k]; if (skip(x) || depth === 0 && UNTRACKED.has(k)) continue;
          const s = shape(x, depth, k), was = old?.t === "o" ? old.kids.get(k) : undefined;
          n.kids.set(k, s ? this.build(x, s, s === "o" ? depth + 1 : depth, childPath(n, k), n.doc, typeof was === "object" ? was : null) : ((j => j === was ? was : j)(js(x)))); }
        return n;
      }
      n.refs = v.slice(); n.vals = new Array(v.length); n.sh = t === "a" && /(^|\.)pours$/.test(path);
      const oldAt = old && old.t === t ? new Map() : null;
      if (oldAt) for (let i = 0; i < old.refs.length; i++) if (isObj(old.refs[i])) oldAt.set(old.refs[i], old.vals[i]);
      for (let i = 0; i < v.length; i++) { const e = v[i]; n.vals[i] = this.element(n, e, oldAt?.get(e)); if (isWire(n, e)) this.wire(e, this.host.wireStretch?.(e)); }
      return n;
    }
    element(n, e, was) {
      if (n.t === "l" && plain(e)) return this.build(e, "o", 1, "", null, typeof was === "object" ? was : null);
      if (n.sh && plain(e)) return was?.sh && this.sameShallow(e, was) ? was : this.shallowOf(e);
      const state = n.doc && n.path === "items" && tableState(e); if (state) return this.captureTable(e, state, was);
      if (n.doc || n.path === "library") {
        if (isSnap(was) && sameSnap(e, was)) { if (isWire(n, e) && this.wireShadow.has(e)) this.wire(e, this.host.wireStretch?.(e)); return was; }
        const sn = captureSnap(e);
        if (sn) {
          if ((isSnap(was) && sameSnaps(sn, was)) || (typeof was === "string" && snapToJSON(sn) === was)) { if (isWire(n, e) && this.wireShadow.has(e)) this.wire(e, this.host.wireStretch?.(e)); return was; }
          return sn;
        }
      }
      let j = js(e); if (j === was) { if (isWire(n, e) && this.wireShadow.has(e)) this.wire(e, this.host.wireStretch?.(e)); return was; }
      if (n.doc && n.path === "items") { const s = WaffleKernelHost.get("saveCache")?.textOf?.(e); if (s === j) j = s; }
      return j;
    }
    named(n, k, under) {
      const f = this.only.rest || this.only.fields.get(n.doc ? n.doc.ref : null); if (!f) return false;
      if (f === true) return !under && (n.doc ? n.doc === n && k !== "items" : n === this.root && k !== "documents" && k !== "library");
      const path = childPath(n, k); if (!under) return f.has(path);
      for (const x of f) if (x.length > path.length && x.startsWith(path) && x[path.length] === ".") return true;
      return false;
    }
    visit(n, out) { return n.t === "o" ? this.visitO(n, out) : this.visitA(n, out); }
    visitO(n, out) {
      const o = n.ref; if (this.only && !this.only.rest && n.doc === n && !this.only.docs.has(o)) return;
      if (n.depth === 0) { const now = anchorsOf(n); this.anchoring = n.anchors !== undefined || now ? [n.anchors ?? null, now] : null; n.anchors = now; }
      let seen = 0, added = 0; const order = [];
      for (const k of Object.keys(o)) {
        const x = o[k]; if (skip(x) || untracked(n, k)) continue;
        order.push(k); const kid = n.kids.get(k), s = shape(x, n.depth, k); if (kid !== undefined) seen++;
        if (s && typeof kid === "object" && kid.t === s) {
          let fresh = false;
          if (kid.ref !== x) { if (s === "o") { this.gone(n, k, kid, out); this.setKid(n, k, this.build(x, s, n.depth + 1, childPath(n, k), n.doc, kid), out, kid);
              continue; } kid.ref = x; kid.moved = fresh = true; }
          if (this.only) {
            if (this.named(n, k)) { const keep = this.only; this.only = null; try { this.visit(kid, out); } finally { this.only = keep; } continue; }
            if (!(this.only.rest || fresh || s === "l" || (s === "a" ? x.length !== kid.refs.length || n.doc === n && k === "items" || n === this.root && k === "library" && this.only.library : this.named(n, k, true)))) continue;
          }
          this.visit(kid, out); continue;
        }
        if (typeof kid === "object") this.gone(n, k, kid, out);
        if (s) { added += this.setKid(n, k, this.build(x, s, s === "o" ? n.depth + 1 : n.depth, childPath(n, k), n.doc, null), out, kid); continue; }
        if (this.only && isObj(x) && kid !== undefined && !this.named(n, k)) continue;
        if (kid !== undefined && (x === null || typeof x !== "object") && samePrimJSON(x, kid)) continue;
        const j = js(x); if (j !== kid) added += this.setKid(n, k, j, out, kid);
      }
      if (seen + added !== n.kids.size) { const live = new Set(Object.keys(o).filter(k => !skip(o[k]) && !untracked(n, k)));
        for (const k of [...n.kids.keys()]) if (!live.has(k)) { const was = n.kids.get(k);
          if (typeof was === "object") this.gone(n, k, was, out); this.setKid(n, k, undefined, out, was); } }
      this.keyOrder(n, order, out);
    }
    keyOrder(n, order, out) {
      if (order.length !== n.kids.size) return;
      let i = 0, at = -1; for (const k of n.kids.keys()) { if (k !== order[i]) { at = i; break; } i++; }
      if (at < 0) return;
      const kb = [...n.kids.keys()], key = order[at], val = n.kids.get(key), kids = new Map();
      for (const k of order) kids.set(k, n.kids.get(k));
      n.kids = kids; this.unkey(n); out.push({t: "k", node: n, key, before: val, after: val, kb, ka: order, ...(n.depth === 0 && this.anchoring ? {anchors: this.anchoring} : {})});
    }
    gone(n, k, kid, out) { if (this.only && this.named(n, k)) { const keep = this.only; this.only = null;
        try { this.visit(kid, out); } finally { this.only = keep; } } else this.visit(kid, out); }
    setKid(n, k, val, out, was) {
      const kb = was === undefined || val === undefined ? [...n.kids.keys()] : null;
      if (val === undefined) n.kids.delete(k); else n.kids.set(k, val);
      this.unkey(n); out.push({t: "k", node: n, key: k, before: was, after: val, kb, ka: kb ? [...n.kids.keys()] : null, ...(n.depth === 0 && this.anchoring ? {anchors: this.anchoring} : {})});
      return was === undefined ? 1 : 0;
    }
    visitA(n, out) {
      const v = n.ref;
      if (this.only && n.doc && n.path === "items") return this.scoped(n, out);
      if (this.only && !this.only.rest && !n.doc && n.path === "library" && this.only.library instanceof Set) return this.scoped(n, out, this.only.library);
      n.moved = false; let same = v.length === n.refs.length; if (same) for (let i = 0; i < v.length; i++) if (v[i] !== n.refs[i]) { same = false; break; }
      if (!same) this.structure(n, out);
      const R = n.refs, V = n.vals;
      if (n.t === "l") { for (let i = 0; i < R.length; i++) { if (typeof V[i] === "object") this.visitO(V[i], out);
          else if (isObj(R[i])) { const j = js(R[i]); if (j !== V[i]) { out.push(this.elementEdit(n, R[i], V[i], j));
          V[i] = j; this.leaf(n, i); } } } return; }
      if (this.only && !n.doc && n.path === "library") { if (!this.only.library) return; this.vs.library++; this.vs.defs += R.length; }
      for (let i = 0; i < R.length; i++) {
        const e = R[i]; if (!isObj(e)) continue;
        const cur = V[i];
        if (n.sh && cur?.sh) { if (!this.sameShallow(e, cur)) { const sh = this.shallowOf(e);
            out.push({t: "e", node: n, ref: e, before: cur, after: sh}); V[i] = sh; this.leaf(n, i); } continue; }
        if (isSnap(cur) && sameSnap(e, cur)) { if (isWire(n, e) && this.wireShadow.has(e)) this.wire(e, this.host.wireStretch?.(e)); continue; }
        const j = this.element(n, e, cur); if (j !== cur) { out.push(this.captureElementEdit(n, e, cur, j)); V[i] = j; this.leaf(n, i); }
      }
    }
    scoped(n, out, named) {
      const s = named || this.only.docs.get(n.doc.ref) || NONE, v = n.ref, cells = n.doc ? this.only.tableCells.get(n.doc.ref) : null, ordered = named ? this.only.libraryOrder : !!this.only.orders?.has(n.doc.ref);
      let moved = n.moved || v.length !== n.refs.length; n.moved = false;
      if (this.only.rest) { if (!moved) for (let i = 0; i < v.length; i++) if (v[i] !== n.refs[i]) { moved = true; break; } if (moved) this.structure(n, out); }
      else { if (!moved) for (const h of s) { const i = place(n, h); if (i < 0 || v[i] !== n.refs[i]) { moved = true;
          break; } } if (moved) { this.vs.structure++; this.structure(n, out, s, ordered); } }
      if (!s.size) return;
      const R = n.refs, V = n.vals, at = new Set(); for (const h of s) { const i = place(n, h); if (i >= 0) at.add(i); }
      if (named) this.vs.defs += at.size;
      for (const i of [...at].sort((a, b) => a - b)) { const e = R[i], before = V[i], rec = cells ? this.captureCell(n, e, before, cells.get(e.id)) : null, after = rec ? valuesOf(rec).after : this.element(n, e, before);
        if (after !== before) { out.push(rec ?? this.captureElementEdit(n, e, before, after, this.tableCellHint(e)));
          V[i] = after; this.leaf(n, i); } }
    }
    structure(n, out, named, ordered) {
      const R = n.refs, v = n.ref, N = R.length, M = v.length, told = named && (declaredStructure(n, named) || ordered && declaredOrder(n, named));
      if (told) { this.vs.told++; if (told.removed.length || told.inserted.length) this.splice(n, out, told.removed, told.inserted); return; }
      let p = 0, s = 0, removed = [], inserted = [], ok = true;
      while (p < N && p < M && v[p] === R[p]) p++;
      while (s < N - p && s < M - p && v[M - 1 - s] === R[N - 1 - s]) s++;
      if (p + s < N && p + s < M) {
        const at = new Map(); for (let i = p; i < N - s && ok; i++) { const e = R[i]; if (!isObj(e) || at.has(e)) ok = false; else at.set(e, i); }
        if (ok) {
          let last = -1;
          for (let j = p; j < M - s; j++) { const e = v[j], i = isObj(e) ? at.get(e) : undefined;
            if (i === undefined) inserted.push([j, e, null, v[j - 1]]); else if (i < last) { ok = false;
              break; } else { last = i; at.delete(e); } }
          if (ok) { for (const i of at.values()) removed.push([i, R[i], n.vals[i], R[i - 1]]); removed.sort((a, b) => a[0] - b[0]); }
        }
        if (!ok) { removed = []; inserted = []; }
      }
      if (!ok || p + s >= N || p + s >= M) { for (let i = p; i < N - s; i++) removed.push([i, R[i], n.vals[i], R[i - 1]]);
        for (let j = p; j < M - s; j++) inserted.push([j, v[j], null, v[j - 1]]); }
      this.splice(n, out, removed, inserted);
    }
    splice(n, out, removed, inserted) {
      if (n.t === "l") for (const op of removed) if (typeof op[2] === "object") this.visit(op[2], out);
      for (const op of inserted) { op[2] = n.t === "l" && removed.find(r => r[1] === op[1])?.[2] || this.element(n, op[1], n.t === "l" && removed.find(r => r[1]?.id === op[1]?.id)?.[2]);
        const st = isWire(n, op[1]) && this.wire(op[1], this.host.wireStretch?.(op[1])); if (st) this.wireSplices.set(op, st); }
      for (const op of removed) { const st = isWire(n, op[1]) && this.wireShadow.get(op[1]); if (st) this.wireSplices.set(op, st); }
      edit(n.refs, removed, inserted, 1); edit(n.vals, removed, inserted, 2); this.reshape(n, removed, inserted); out.push(spliceRecord(n, removed, inserted));
    }
    placed(n, list, rem, ins) {
      if (!n.shared) return [rem, ins];
      let map = rem.length + ins.length > SPLICE_MAX ? new Map(list.map((e, i) => [e, i])) : null;
      const find = e => map ? map.get(e) ?? -1 : list.indexOf(e), byPlace = (a, b) => a[0] - b[0];
      const move = (op, i, left) => { const to = [i, op[1], op[2], left], w = this.wireSplices.get(op); if (w) this.wireSplices.set(to, w); return to; };
      rem = rem.map(op => { const i = find(op[1]); if (i < 0) throw Error("undo: an object is missing from its list"); return move(op, i, list[i - 1]); }).sort(byPlace);
      const kept = new Int32Array(list.length + 1), runs = [];
      for (let i = 0, r = 0; i < list.length; i++) { const goes = rem[r]?.[0] === i; if (goes) r++; kept[i + 1] = kept[i] + (goes ? 0 : 1); }
      for (const op of ins) {
        if (runs.length && op[3] === runs.at(-1)[1].at(-1)[1]) { runs.at(-1)[1].push(op); continue; }
        let left = op[3], idx = left === undefined ? -1 : find(left);
        if (left !== undefined && idx < 0) { const seen = new Set(); let hops = 0; while (left !== undefined && idx < 0) { if (seen.has(left)) { left = undefined;
            break; } seen.add(left); left = this.outsideLeft.get(left); if (++hops === 8 && !map) map = new Map(list.map((e, i) => [e, i]));
            idx = left === undefined ? -1 : find(left); } }
        runs.push([left === undefined ? 0 : kept[idx + 1], [op]]);
      }
      let came = 0; return [rem, runs.sort(byPlace).flatMap(([at, ops]) => ops.map(op => move(op, at + came++, op[3])))];
    }

    // ---- sync, commit, weigh -------------------------------------------------------------------
    sync(project, held) {
      if (project) this.pending = project;
      if (!this.dirty && !this.scope && !this.owed && this.root && this.root.ref === (this.pending || this.root.ref)) return;
      snapCleanProto = checkCleanProto(); paths = this.host.paths?.() ?? null;
      const p = this.pending || this.root?.ref, sc = this.dirty ? null : this.scope, check = this.owed && !this.dirty, clean = p && p === this.cleanFolder && !this.dirty && !this.scope;
      this.dirty = this.owed = false; this.scope = null; this.host.recording?.(); if (!p) return;
      if (!this.root) { this.cleanFolder = null; this.root = this.build(p, "o", 0, "", null, null); this.uncompared = false; if (!clean) this.gap(); this.host.captured?.(true); return; }
      const out = [];
      if (this.root.ref !== p) { const next = this.build(p, "o", 0, "", null, this.root); out.push({t: "r", before: this.root, after: next});
        this.root = next; this.uncompared = false; this.host.captured?.(false); }
      else if (!sc && !check) { this.vs.full++; this.visitO(this.root, out); }
      else { if (sc) { this.vs.scoped++; this.only = sc; try { this.visitO(this.root, out); } finally { this.only = null; } } if (check) this.vs.restored++;
        if (check || this.strict() && !held) this.unreported(out, sc ? "an edit changed objects it did not report" : "after an undo or redo, the project held a change no record made"); }
      this.commit(out);
    }
    syncTold(project) { if (this.told.length) { this.addScope(this.told); this.told = []; } this.sync(project); }
    compareAll() { this.syncTold(); if (!this.uncompared || !this.root) return false; const out = [];
      this.uncompared = false; this.vs.full++; this.unreported(out, "the project held a change no edit named");
      if (!out.length) return false; this.commit(out); return true; }
    unreported(out, what) {
      const extra = []; this.visitO(this.root, extra); if (!extra.length) return;
      this.vs.missed += extra.length; if (!this.strict()) { for (const r of extra) out.push(r); return; }
      const where = extra.slice(0, 4).map(r => (r.node?.doc?.ref?.name ?? "") + ":" + (r.node?.path ?? "") + (r.t === "k" ? "." + r.key : r.ref?.id ? "#" + r.ref.id : "")).join(", ");
      for (const r of extra) out.push(r);
      if (this.strict() === "throw") { this.commit(out); throw Error("undo: " + what + " (" + extra.length + "): " + where); }
      G.console?.warn?.("undo: " + what + ": " + where);
    }
    peerPatch(project, fn) { this.sync(project); this.peerDepth++; try { return fn(); } finally { try { this.sync(project); } finally { this.peerDepth--; } } }
    commit(out) {
      if (!out.length) return; if (this.peerDepth) for (const r of out) r.peer = true;
      const prevLib = this.libraryVersion; this.host.weigh?.(out);
      for (const r of out) { this.journal(r, 1); this.replayNotify(r); } this.trimItems();
      for (const r of out) this.log.push(r);
      this.host.recorded?.(out); out.length = 0;
      if (prevLib !== this.libraryVersion) for (const f of libraryListeners) try { f(); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate listener failure)
    }
    weigh(r) {
      if (r.w) return r.w; let w = 48; this.coppersOf(r);
      if (r.t === "e") {
        const {before, after} = valuesOf(r), st = this.wireEdits.get(r);
        w += r.cellOffset !== undefined ? 160 + 8 * (after.cells?.chunks.length || 0) + 8 * CELL_CHUNK : this.held(before) + this.held(after);
        if (r.tableEdit) w += size(r.tableEdit.before) + size(r.tableEdit.after); if (st) w += stretchSize(st[0]) + stretchSize(st[1]);
      } else if (r.t === "k") w += r.before === r.after ? 16 * (r.kb.length + r.ka.length) : size(r.before) + size(r.after);
      else if (r.t === "s") {
        const {removed, inserted} = opsOf(r), left = r.node.t === "l" && new Set(removed.map(op => op[2])), moved = left && new Set(inserted.map(op => op[2]).filter(v => left.has(v)));
        for (const list of [removed, inserted]) for (const op of list) w += 24 + (moved && moved.has(op[2]) ? 0 : this.held(op[2])) + stretchSize(this.wireSplices.get(op));
      } else w += size(r.before);
      return r.w = w;
    }
    touch(project, hint, restored = false) { if (project) this.pending = project; if (this.settled && restored) { if (hint) { this.hinted(hint);
        this.uncompared = false; } if (this.strict()) this.owed = true; } else this.hinted(hint);
      this.settled = false; if (this.dirty || this.scope || this.owed) this.host.waiting?.(); }
    record(project, hint, held) { this.settled = false; this.hinted(hint); this.sync(project, held); }
    recordLater(project, hint, held) { if (this.later) this.settleLater();
      if (!this.root || this.root.ref !== project || this.dirty || this.strict()) { this.record(project, hint, held);
        return; } this.settled = false; this.pending = project; this.hinted(hint);
      if (this.dirty || !this.scope || this.scope.rest || this.scope.library || this.scope.fields.size || cellProofs(this.scope)) { this.sync();
        return; } this.later = true; }

    // ---- live patching & change journal --------------------------------------------------------
    patch(o, text) {
      const v = this.parse(text); if (Array.isArray(o)) { o.length = v.length; for (let i = 0; i < v.length; i++) o[i] = v[i]; return; }
      const h = text.sh ? this.P()?.heldFields?.(v) || null : null, c = h && this.P().copperOf(v), keys = Object.keys(v), put = k => text.sh ? this.setField(o, k, h?.[k] ? c : v[k]) : o[k] = v[k];
      for (const k of Object.keys(o)) if (!(k in v)) delete o[k]; for (const k of keys) put(k);
      if (text.table) this.liveTables.set(o, {state: o.widget.state, value: text}); else this.liveTables.delete(o);
      const now = Object.keys(o); if (now.length === keys.length && now.every((k, i) => k === keys[i])) return;
      for (const k of now) delete o[k]; for (const k of keys) put(k);
    }
    orderKeys(n, ks, recorded) {
      const o = n.ref; if (!ks) return;
      const anchors = recorded || n.depth === 0 && anchorsOf(n) ? {...anchorsOf(n), ...recorded} : null, cur = Object.keys(o).filter(k => !skip(o[k]) && !untracked(n, k));
      if (!(cur.length === ks.length && cur.every((k, i) => k === ks[i])) || anchors && !sameAnchors(anchorsOf(n), anchors)) {
        const vals = {}, was = Object.keys(o); for (const k of was) vals[k] = o[k]; const order = ks.filter(k => k in vals);
        if (anchors) for (const [k, after] of Object.entries(anchors)) if (k in vals) order.splice(after === null ? 0 : order.indexOf(after) + 1, 0, k);
        for (const k of was) delete o[k]; for (const k of order) o[k] = vals[k]; for (const k of was) if (!(k in o)) o[k] = vals[k];
      }
      const kids = new Map(); for (const k of ks) if (n.kids.has(k)) kids.set(k, n.kids.get(k)); for (const [k, v] of n.kids) if (!kids.has(k)) kids.set(k, v);
      n.kids = kids; this.unkey(n);
    }
    indexOf(n, ref) { const i = n.refs.length < 512 || !isObj(ref) ? -1 : place(n, ref); return i >= 0 ? i : n.refs.indexOf(ref); }
    gap(libraryChanged = true) { this.sheetCaches = new WeakMap(); this.jbase = this.floor = this.jend() + 1;
      this.jlog = []; this.outer++; this.sheetTreeVersion++; this.parameterVersion++; if (libraryChanged) { this.libraryVersion++;
        this.libLog = []; this.libBase = this.inPlaceBase = this.libraryVersion; this.definitionVersions = new WeakMap(); this.libSet = null; } }
    definitionVersion(def) { if (!this.root || this.editing || this.dirty || this.scope) return null;
      const lib = this.root.kids.get("library"); if (lib?.t !== "a") return null;
      if (this.libSet?.node !== lib || this.libSet.ver !== this.libraryVersion) this.libSet = {node: lib, ver: this.libraryVersion, set: new Set(lib.refs)};
      return this.libSet.set.has(def) ? (this.definitionVersions.get(def) ?? this.libBase) : null; }
    definitionIds(r) {
      const ids = [], add = (ref, vals) => { const id = ref?.id; if (id != null) ids.push(id);
        for (const v of vals) {
          if (isSnap(v)) { const o = snapField(v, "id"); if (o != null && o !== id) ids.push(o); continue; }
          if (typeof v !== "string" || id != null && v.includes('"id":' + JSON.stringify(id))) continue;
          const o = JSON.parse(v)?.id; if (o != null) ids.push(o);
        } };
      if (r.t === "e") { const {before, after} = valuesOf(r); add(r.ref, [before, after]); }
      else { const {removed, inserted} = opsOf(r); for (const list of [removed, inserted]) for (const op of list) add(op[1], [op[2]]); }
      return ids;
    }
    definitionsChanged(since) { if (since == null || since < this.inPlaceBase || since > this.libraryVersion) return null;
      const out = new Map(); for (let k = since - this.libBase; k < this.libLog.length; k++) { const e = this.libLog[k];
        if (!out.has(e.def)) out.set(e.def, isSnap(e.was) ? snapToJSON(e.was) : e.was); } return out; }
    libraryChanges(from, to = this.libraryVersion) { if (!Number.isInteger(from) || !Number.isInteger(to) || from < this.libBase || to > this.libraryVersion || from > to) return null;
      const out = new Set(); for (let k = from - this.libBase; k < to - this.libBase; k++) for (const id of this.libLog[k].ids) out.add(id);
      return out; }
    jot(doc, ref, was, present, next, at) {
      if (isObj(ref)) { this.jlog.push([doc, ref, was?.table ? {table: true, id: was.id} : was, present, next?.table ? {table: true, id: next.id} : next, at]);
        if (ref.kind === "part" || partValue(was) || partValue(next)) this.assemblyVersion++;
        if (doc.kind === "schematic" && sheetTreeValue(was) !== sheetTreeValue(next)) this.sheetTreeVersion++; }
    }
    // The item journal keeps its newest entries. An older position then reads as unknown; floor and outer stand, as nothing else changed.
    trimItems() { const cut = this.jlog.length - 16384; if (cut > 16384) { this.jlog = this.jlog.slice(cut); this.jbase += cut; } }
    bumpDocument(doc, key, top) { const v = getOr(this.docVersions, doc, () => ({items: 0, outer: 0, pours: 0, meanders: 0, sourceFill: 0, keys: null}));
      v[key]++; if (key === "items") this.everyItems++; else if (key === "outer") this.everyOuter++;
      if (top != null) (v.keys ??= Object.create(null))[top] = (v.keys[top] || 0) + 1; }
    journal(r, dir) {
      const n = r.node;
      if (r.t !== "r" && !n.doc) {
        const top = n.path ? n.path.split(".", 1)[0] : r.t === "k" ? r.key : "";
        if (n.path === "componentFamilies" || r.t === "k" && !n.path && r.key === "componentFamilies") { this.familyVersion++; return; }
        if (n.path === "parameters" || r.t === "k" && !n.path && r.key === "parameters" || HISTORY.has(top)) { this.outer++; this.parameterVersion++; return; }
        if (r.t === "k" && !n.path && r.key === "units" || top === "rules") { this.outer++; this.projectVersion++; return; }
      }
      if (r.t === "r" || r.t === "s" && n.t === "l" || r.t === "k" && (!n.doc || n.doc === n && r.key === "items")) return this.gap();
      const d = n.doc?.ref;
      if (!d || n.path !== "items" || r.t === "k") {
        const pour = n.sh || r.t === "k" && (n.path === "pcbDrawing" ? !!this.host.isDerived?.(r.key) : n.path === "" && r.key === "sourcePourSignature");
        if (!pour) this.outer++;
        if (d) {
          this.bumpDocument(d, pour ? "pours" : "outer", pour ? null : n.path === "" ? r.key : n.path.split(".", 1)[0]);
          if (!pour && meanderRecord(r)) this.bumpDocument(d, "meanders");
          if (!pour && r.t === "k" && n.path === "pcbDrawing" && r.key === "sourceFill") this.bumpDocument(d, "sourceFill");
        } else if (n.path === "library") {
          this.libraryVersion++; const ids = this.definitionIds(r);
          if (r.t === "e") { this.definitionVersions.set(r.ref, this.libraryVersion);
            const {before, after} = valuesOf(r), was = dir < 0 ? after : before; this.libLog.push({ids, def: r.ref, was: typeof was === "string" || isSnap(was) ? was : undefined}); }
          else { for (const op of (dir > 0 ? opsOf(r).inserted : opsOf(r).removed)) if (isObj(op[1])) this.definitionVersions.set(op[1], this.libraryVersion);
            this.libLog.push({ids}); this.inPlaceBase = this.libraryVersion; }
          if (this.libLog.length > 8192) { const cut = this.libLog.length >> 1; this.libLog = this.libLog.slice(cut);
            this.libBase += cut; if (this.inPlaceBase < this.libBase) this.inPlaceBase = this.libBase; }
        } else this.projectVersion++;
        return;
      }
      this.bumpDocument(d, "items");
      if (r.t === "e") { const {before, after} = valuesOf(r); return this.jot(d, r.ref, dir > 0 ? before : after, true, dir > 0 ? after : before); }
      const {removed, inserted} = opsOf(r), [rem, ins] = dir > 0 ? [removed, inserted] : [inserted, removed];
      for (let k = rem.length - 1; k >= 0; k--) this.jot(d, rem[k][1], rem[k][2], false, undefined, rem[k][0]);
      for (const op of ins) this.jot(d, op[1], undefined, true, op[2], op[0]);
    }

    // ---- version & journal readers -------------------------------------------------------------
    recordedVersion() { return this.jend() + "/" + this.outer + "/" + this.familyVersion; }
    duringEdit(fn) { this.editing++; try { return fn(); } finally { this.editing--; } }
    canReadVersions(project) { return !!this.root && this.root.ref === project && !this.editing && !this.dirty && !this.scope; }
    versionsOf(doc) { const v = this.docVersions.get(doc);
      return {seq: this.jend(), floor: this.floor, items: v?.items ?? 0, outer: v?.outer ?? 0, pours: v?.pours ?? 0, meanders: v?.meanders ?? 0, sourceFill: v?.sourceFill ?? 0, others: (this.everyItems - (v?.items ?? 0)) + "," + (this.everyOuter - (v?.outer ?? 0)), project: this.projectVersion, parameters: this.parameterVersion, library: this.libraryVersion, assembly: this.assemblyVersion}; }
    documentVersions(doc, project = this.root?.ref) { return this.canReadVersions(project) && project.documents?.includes(doc) ? this.versionsOf(doc) : null; }
    documentKeyVersions(doc, project = this.root?.ref) { return this.canReadVersions(project) && project.documents?.includes(doc) ? {...this.docVersions.get(doc)?.keys} : null; }
    projectDocumentVersions(project) { return this.canReadVersions(project) ? project.documents.map(doc => this.versionsOf(doc)) : null; }
    verifiedDocumentVersion(doc) { return !this.root && !this.editing && !this.dirty && !this.scope && this.cleanFolder && (!this.pending || this.pending === this.cleanFolder) && this.cleanFolder.documents?.includes(doc) ? this.floor : null; }
    verifiedDocumentVersions(doc, project) { return project === this.cleanFolder && this.verifiedDocumentVersion(doc) != null ? this.versionsOf(doc) : null; }
    hierarchyVersion(project) { return this.dirty || this.scope || this.editing || this.root?.ref !== project ? null : this.sheetTreeVersion; }
    sheetEntry(project, doc, defs, revisionHost) {
      if (!project || !doc || doc.kind !== "schematic" || dragging(doc, revisionHost) || this.editing) return null;
      const v = this.documentVersions(doc, project), rev = !v && revisionHost?.project?.() === project && revisionHost.defs?.() === defs && project.documents.includes(doc) ? revisionHost.revision?.() : null;
      if (!v && rev == null) return null;
      const cache = getOr(this.sheetCaches, project, () => ({sheets: new WeakMap()})), objects = WaffleKernelHost.get("schObjects"), harness = WaffleKernelHost.get("harness"), old = cache.sheets.get(doc);
      const geometry = old && old.items === doc.items && old.count === doc.items.length && old.source === doc.sourceName && old.objects === objects && old.harness === harness;
      if (!v) { if (geometry && !old.v && old.rev === rev && old.defs === defs) return old;
        const e = {items: doc.items, count: doc.items.length, source: doc.sourceName, objects, harness, rev, defs, projectCache: cache};
        cache.sheets.set(doc, e); return e; }
      if (cache.floor !== v.floor || cache.library !== v.library || cache.list !== project.library) { cache.index = new Map(project.library.map(def => [def.id, def]));
        cache.floor = v.floor; cache.library = v.library; cache.list = project.library; }
      if (geometry && old.v && old.v.floor === v.floor && old.v.items === v.items && old.v.outer === v.outer && old.deps.every(([id, def, ver]) => cache.index.get(id) === def && (!defs || defs.get(id) === def) && this.definitionVersion(def) === ver)) return old;
      const ids = new Set(), deps = []; for (const item of doc.items) if (item.kind === "part") ids.add(item.def);
      for (const id of ids) { const def = cache.index.get(id); if (defs && defs.get(id) !== def) return null; deps.push([id, def, this.definitionVersion(def)]); }
      const e = {items: doc.items, count: doc.items.length, source: doc.sourceName, objects, harness, deps, v, projectCache: cache}; cache.sheets.set(doc, e); return e;
    }
    _range(since) { return !this.dirty && !this.scope && this.root && since != null && since >= this.jbase && since <= this.jend() ? since - this.jbase : -1; }
    changed(doc, since, limit) { if (this.dirty || this.scope) this.sync(); return this.recordedChanges(doc, since, limit); }
    _scanSides(doc, since, limit = 8192, trackIds = false) {
      if (this.dirty || this.scope) return {seq: null, first: null};
      const seq = this.jend(), from = this._range(since); if (from < 0) return {seq, first: null};
      const first = new Map(), ids = trackIds ? new Set() : null;
      for (let k = from; k < this.jlog.length; k++) {
        const [d, ref, was, present, next] = this.jlog[k]; if (d !== doc) continue;
        let e = first.get(ref);
        if (e) { e.present = present; e.now = present ? next : undefined; if (trackIds) { first.delete(ref); first.set(ref, e); } }
        else { if (first.size >= limit) return {seq, first: null}; first.set(ref, e = {item: ref, was, now: present ? next : undefined, present}); }
        if (trackIds) {
          ids.add(ref.id);
          if (isSnap(was)) { const oldId = snapField(was, "id"); if (oldId !== undefined && oldId !== ref.id) ids.add(oldId); }
          else if (was?.table) ids.add(was.id);
          else if (typeof was === "string" && !was.startsWith('{"id":' + JSON.stringify(ref.id) + ",")) { const prev = JSON.parse(was);
            if (!isObj(prev)) return {seq, first: null}; ids.add(prev.id); }
        }
      }
      return {seq, first, ids};
    }
    recordedSides(doc, since, limit = 8192) {
      const {seq, first} = this._scanSides(doc, since, limit); if (!first) return {seq, sides: null};
      const sides = [];
      for (const e of first.values()) { if (e.was === undefined && !e.present) continue;
        sides.push(isSnap(e.was) || isSnap(e.now) ? new SnapSide(e.item, e.was, e.now, e.present) : e); }
      return {seq, sides};
    }
    recordedChanges(doc, since, limit = 8192) { const {seq, first, ids} = this._scanSides(doc, since, limit, true);
      if (!first) return {seq, ids: null, items: null}; const items = new Map(); for (const [ref, e] of first) if (e.present) items.set(ref.id, ref);
      return {seq, ids, items}; }
    onlyRecordedItemUpdates(doc, since, matches) { const from = this._range(since); if (from < 0) return false;
      let found = false; for (let k = from; k < this.jlog.length; k++) { const [d, item, was, present] = this.jlog[k];
        if (d !== doc) continue; if (!present || !(typeof was === "string" || isSnap(was)) || !matches(isSnap(was) ? snapToValue(was) : JSON.parse(was), item)) return false;
        found = true; } return found; }
    orderedItemChanges(doc, since, hasOld) {
      if (this.editing) return null; const change = this.recordedChanges(doc, since); if (!change.ids) return null;
      const added = new Set(), append = [];
      for (let k = since - this.jbase; k < this.jlog.length; k++) { const [d, item, was, present] = this.jlog[k];
        if (d === doc && (!present || was === undefined) && change.items.has(item.id)) { if (hasOld(item.id)) return null;
          added.add(item.id); } }
      for (const id of change.items.keys()) if (!hasOld(id) && !added.has(id)) return null;
      for (let k = doc.items.length - added.size; k < doc.items.length; k++) { const item = doc.items[k]; if (!item || !added.delete(item.id)) return null; append.push(item); }
      return {change, append};
    }
    placedItems(doc, since, limit = 256, tracked = null) {
      const from = this._range(since); if (from < 0) return null;
      const placed = new Map(), maps = tracked ? [placed, tracked] : [placed];
      let placedTree = null, trackedTree = null, ops = 0;
      for (let k = from; k < this.jlog.length; k++) {
        const [d, ref, was, present, , at] = this.jlog[k]; if (d !== doc || at === undefined) continue;
        if (!placedTree && ++ops > 16) { placedTree = createPosTree(placed); placed.clear(); if (tracked?.size) trackedTree = createPosTree(tracked); }
        if (placedTree) {
          if (!present) { placedTree.deleteAt(ref, at); placedTree.shift(at + 1, -1); if (trackedTree) { trackedTree.deleteAt(ref, at); trackedTree.shift(at + 1, -1); } }
          else if (was === undefined) { placedTree.shift(at, 1); if (trackedTree) trackedTree.shift(at, 1); placedTree.set(ref, at); if (placedTree.size > limit) { if (trackedTree) trackedTree.flushInto(tracked); return null; } }
        } else if (!present) { for (const m of maps) { if (m.get(ref) === at) m.delete(ref); for (const [item, i] of m) if (i > at) m.set(item, i - 1); } }
        else if (was === undefined) { for (const m of maps) for (const [item, i] of m) if (i >= at) m.set(item, i + 1); placed.set(ref, at); if (placed.size > limit) return null; }
      }
      const result = placedTree ? placedTree.toSortedMap() : new Map([...placed].sort((a, b) => a[1] - b[1]));
      if (trackedTree) trackedTree.flushInto(tracked);
      for (const [item, i] of result) if (doc.items[i] !== item) return null;
      if (tracked) for (const [item, i] of tracked) if (doc.items[i] !== item) return null;
      return result;
    }
    cursorAt(pos) { if (pos < this.base || pos > this.end()) return null; const rec = this.log[pos - this.base - 1] || this.root;
      let cur = this.recordCursors.get(rec);
      if (cur?.pos !== pos || cur.diskEpoch !== this.diskEpoch) this.recordCursors.set(rec, cur = {pos, diskEpoch: this.diskEpoch});
      return cur; }
    itemEdits(project, since, settle = false) {
      if (this.editing) return null; if (settle) this.sync(project);
      if (this.dirty || this.scope || !this.root || this.root.ref !== project) return null;
      const cursor = this.cursorAt(this.end()); if (!since || this.cursorAt(since.pos) !== since) return {cursor, updates: null};
      const records = new Map(), moves = new Map(), structure = [], updates = [], j = this;
      for (let at = since.pos - this.base; at < this.log.length; at++) {
        const r = this.log[at]; if (r.t !== "e" && r.t !== "s" || r.node.path !== "items" || !r.node.doc) return {cursor, updates: null};
        if (r.t === "s") {
          const m = getOr(moves, r.node.doc.ref, () => new Map()), {removed, inserted} = opsOf(r);
          for (const [, ref, val] of removed) { const s = m.get(ref); if (s) s.now = false; else m.set(ref, {was: true, now: false, val}); }
          for (const [, ref] of inserted) { const s = m.get(ref); if (s) s.now = true; else m.set(ref, {was: false, now: true}); }
          continue;
        }
        const prev = records.get(r.ref), {before, after} = valuesOf(r);
        if (prev) { prev.after = after; prev.record = null; } else records.set(r.ref, {doc: r.node.doc.ref.id, before, after, record: r});
      }
      for (const [doc, m] of moves) {
        const added = [], removed = [];
        for (const [ref, s] of m) {
          records.delete(ref); if (!isObj(ref) || typeof ref.id !== "string") return {cursor, updates: null};
          if (s.was) { const id = isSnap(s.val) ? snapField(s.val, "id") : typeof s.val === "string" ? s.val.includes('"id":' + JSON.stringify(ref.id)) && ref.id : s.val?.table ? s.val.id : null;
            if (id !== ref.id) return {cursor, updates: null}; if (!s.now) removed.push(id); }
          if (s.now) added.push(ref);
        }
        if (added.length || removed.length) structure.push({doc: doc.id, items: doc.items, added, removed});
      }
      for (const r of records.values()) {
        const te = r.record && tableCellEdit(r.record);
        if (te?.before && te.after) { updates.push({doc: r.doc, tableEdit: {...te, beforeVersion: r.before?.version, afterVersion: r.after?.version, get beforeJSON() { return j.snapshotJSON(r.before); }, get afterJSON() { return j.snapshotJSON(r.after); }}, get before() { return j.parse(r.before); }, get after() { return j.parse(r.after); }});
          continue; }
        const before = this.parse(r.before), after = this.parse(r.after); if (before.id !== after.id) return {cursor, updates: null};
        updates.push({doc: r.doc, before, after});
      }
      return {cursor, updates, structure};
    }

    // ---- item projections, locks, places -------------------------------------------------------
    placeOf(doc, item) { const n = this.itemsNode(doc); if (!n || n.ref !== doc.items || !(isObj(item) || typeof item === "string")) return -1;
      const i = place(n, item); if (i < 0 || n.twins?.has(item)) return -1;
      const e = doc.items[i]; return e === item || typeof item === "string" && isObj(e) && e.id === item ? i : -1; }
    declaredItems(doc, named) {
      const n = this.itemsNode(doc), told = n && Array.isArray(doc.items) ? declaredStructure(n, named, doc.items) : null; if (!told) return null;
      const gone = new Set(told.removed.map(r => r[1])), seen = new Set(), items = [];
      for (const h of named) { const i = place(n, h), e = i >= 0 ? n.refs[i] : null; if (e && !seen.has(e)) { seen.add(e); items.push([e, !gone.has(e), false]); } }
      for (const r of told.inserted) if (isObj(r[1])) items.push([r[1], true, true]);
      return {items};
    }
    lockedChanges() {
      const L = this.root?.kids.get("documents"), out = []; if (L?.t !== "l") return out;
      snapCleanProto = checkCleanProto(); paths = this.host.paths?.() ?? null;
      const liveList = this.root.ref?.documents || [], liveSet = new Set(liveList); let liveById = null;
      for (const d of L.vals) {
        const n = d?.kids?.get("items"), doc = d?.ref; if (n?.t !== "a") continue;
        const locked = lockedOf(n); if (!locked.size) continue;
        const liveDoc = liveSet.has(doc) ? doc : (doc?.id != null ? (liveById ??= new Map(liveList.filter(x => x?.id != null).map(x => [x.id, x]))).get(doc.id) : null);
        if (!liveDoc) continue;
        const items = liveDoc.items || []; let here = null, byId = null;
        for (const e of locked) {
          const idx = place(n, e), was = n.vals[idx], present = items[idx] === e || (here ??= new Set(items)).has(e);
          if (present && (isSnap(was) ? sameSnap(e, was) : was.table ? sameLockedTable(e, was) : js(e) === was)) continue;
          const before = this.parse(was); if (!present && !byId) { byId = new Map(); for (const it of items) if (it?.id != null) byId.set(it.id, it); }
          out.push({before, after: present ? e : (before?.id != null ? byId.get(before.id) ?? null : null)});
        }
      }
      return out;
    }
    documentItems(doc, project, version = this.documentVersions(doc, project)) {
      if (!version) return null;
      let entry = this.itemProjections.get(doc);
      if (!entry || entry.project !== project || entry.version.floor !== version.floor || entry.version.seq > version.seq) entry = null;
      if (entry?.version.items !== version.items) {
        const since = entry?.version.seq, change = entry && !this.editing && this.recordedChanges(doc, since), placed = change?.ids && this.placedItems(doc, since);
        let ordered = !!placed, end = doc.items.length;
        if (ordered) {
          while (end > 0 && placed.has(doc.items[end - 1])) end--;
          for (const [item, at] of placed) if (item.kind === "part" && at < end) { ordered = false; break; }
          if (ordered) for (const item of change.items.values()) if (item.kind === "part" && entry.byId.has(item.id) && !entry.parts.has(item.id)) { ordered = false; break; }
          if (ordered) {
            const seen = new Set();
            for (const item of change.items.values()) {
              const r = item.ref, nm = item.name;
              if (typeof r === "string" && r) { const ids = entry.named.get(r); if (seen.has(r) || ids && (ids.size > 1 || ids.size === 1 && !ids.has(item.id))) { ordered = false; break; } seen.add(r); }
              if (typeof nm === "string" && nm && nm !== r) { const ids = entry.named.get(nm); if (seen.has(nm) || ids && (ids.size > 1 || ids.size === 1 && !ids.has(item.id))) { ordered = false; break; } seen.add(nm); }
            }
          }
        }
        if (ordered) { const oldKinds = this.oldKinds(doc, since, entry); for (const id of change.ids) updateProjection(entry, id, change.items.get(id), oldKinds);
          for (let k = end; k < doc.items.length; k++) { const item = doc.items[k];
            if (item.kind === "part" && entry.parts.delete(item.id)) updateProjection(entry, item.id, item); } }
        else if (!entry || !change?.ids || !this.placedItemChanges(entry, doc, change)) { entry = {project, source: doc.items, byId: new Map(), counts: new Map(), parts: new Map(), components: null, named: new Map(), labels: new Map(), defs: new Map(), uses: new Map()};
          for (const item of doc.items) updateProjection(entry, item.id, item); this.itemProjections.set(doc, entry); }
      }
      entry.version = version; entry.source = doc.items; entry.components ??= [...entry.parts.values()]; return entry;
    }
    // The kind that an object of the projection had at `since`, by id, where an edit changed it.
    oldKinds(doc, since, entry) {
      const out = new Map(); for (const {item, was} of this._scanSides(doc, since, Infinity).first.values()) if (was !== undefined) {
        const {id, kind} = isSnap(was) ? {id: snapField(was, "id"), kind: snapField(was, "kind")} : was.table ? {id: was.id, kind: "textframe"} : JSON.parse(was);
        if (kind !== item.kind && entry.byId.get(id) === item) out.set(id, kind); }
      return out;
    }
    placedItemChanges(entry, doc, change) {
      const oldKinds = this.oldKinds(doc, entry.version.seq, entry); for (const id of change.ids) updateProjection(entry, id, change.items.get(id), oldKinds);
      let parts = false, n;
      const inOrder = list => { if (n === undefined) n = this.itemsNode(doc); if (!n) return null;
        const placed = []; for (const item of list) { const i = place(n, item); if (i < 0 || doc.items[i] !== item) return null;
          placed.push([i, item]); } return placed.sort((a, b) => a[0] - b[0]).map(x => x[1]); };
      for (const item of change.items.values()) {
        if (item.kind === "part") parts = true;
        for (const k of entry.labels.get(item.id) || []) { const ids = entry.named.get(k);
          if (!ids || ids.size < 2) continue; const sorted = inOrder([...ids].map(id => entry.byId.get(id)));
          if (!sorted) return false; entry.named.set(k, new Set(sorted.map(i => i.id))); }
      }
      if (!parts) return true;
      const sorted = inOrder(entry.parts.values()); if (!sorted) return false;
      entry.parts = new Map(sorted.map(part => [part.id, part])); entry.components = null; return true;
    }
    partsOf(project, ids, left, some = false) {
      if (!this.root || this.root.ref !== project || this.dirty || this.scope || !Array.isArray(project.documents)) return null;
      const want = ids instanceof Set ? ids : new Set(ids), from = left ? new Set([...want, ...left]) : want, out = [];
      for (const doc of project.documents) {
        if (!doc || !Array.isArray(doc.items)) continue;
        const e = this.documentItems(doc, project, this.versionsOf(doc)); if (!e) return null;
        let found = null, n; const at = item => { if (n === undefined) n = this.itemsNode(doc);
          const i = n ? place(n, item) : -1; return i >= 0 && doc.items[i] === item ? i : doc.items.indexOf(item); };
        for (const id of from) { const m = e.uses.get(id);
          if (m) for (const item of m.values()) if (item.kind === "part" && want.has(item.def)) { if (some) { if (at(item) >= 0) return [[doc, item]];
            continue; } (found ??= new Set()).add(item); } }
        if (found) for (const x of [...found].map(item => [at(item), item]).filter(x => x[0] >= 0).sort((a, b) => a[0] - b[0])) out.push([doc, x[1]]);
      }
      return out;
    }
    recordedItems(project, doc) { return this.root?.ref === project && !this.dirty && !this.scope && project.documents?.includes(doc) && Array.isArray(doc.items) ? this.documentItems(doc, project, this.versionsOf(doc)) : null; }
    trackOverview(doc, project, previous, inputs, reuse) { const v = this.documentVersions(doc, project);
      if (!v) return null; const key = [doc, project, v.floor, v.outer, v.project, v.parameters, ...inputs];
      return {key, seq: v.seq, keep: !!reuse && previous?.key?.length === key.length && key.every((val, i) => previous.key[i] === val)}; }

    // ---- replay, reconcile, describe, read -----------------------------------------------------
    play(r, dir) {
      if (r.t === "s" && r.node.shared) {
        const ops = opsOf(r), [rem, ins] = this.placed(r.node, r.node.refs, ...(dir > 0 ? [ops.removed, ops.inserted] : [ops.inserted, ops.removed]));
        if (dir > 0) { ops.removed = rem; ops.inserted = ins; } else { ops.inserted = rem; ops.removed = ins; }
        if (ops !== r) ops.remOut = ops.insOut = null;
      }
      this.journal(r, dir); for (const n of broughtBack(r, dir)) this.seat(n);
      if (r.t === "e") {
        const n = r.node, i = this.indexOf(n, r.ref), {before, after} = valuesOf(r), to = dir > 0 ? after : before, from = dir > 0 ? before : after;
        if (i < 0) throw Error("undo: an object is missing from its list");
        const known = this.liveTables.get(r.ref), tables = this.host.tables?.();
        if (r.cellOffset !== undefined && tables && from === n.vals[i] && known?.value === from && known.state === r.ref.widget.state) {
          const ed = r.tableEdit, old = dir > 0 ? ed.before : ed.after, next = dir > 0 ? ed.after : ed.before, state = tables.replayCell(known.state, r.cellOffset, old, next && JSON.parse(next));
          r.ref.widget = {...r.ref.widget, state}; this.liveTables.set(r.ref, {state, value: to});
        } else this.patch(r.ref, to);
        if (isWire(n, r.ref)) this.wire(r.ref, this.wireEdits.get(r)?.[dir > 0 ? 1 : 0], true);
        n.vals[i] = to; this.leaf(n, i); return;
      }
      if (r.t === "s") {
        const n = r.node, ops = opsOf(r), [rem, ins] = dir > 0 ? [ops.removed, ops.inserted] : [ops.inserted, ops.removed];
        for (const op of ins) {
          if (n.t === "a" && isObj(op[1]) && (op[2]?.table || (isSnap(op[2]) ? !sameSnap(op[1], op[2]) : typeof op[2] === "string" ? JSON.stringify(op[1]) !== op[2] : op[2]?.sh && !this.sameShallow(op[1], op[2])))) this.patch(op[1], op[2]);
          if (isWire(n, op[1])) this.wire(op[1], this.wireSplices.get(op), true);
        }
        edit(n.ref, rem, ins, 1); edit(n.refs, rem, ins, 1); edit(n.vals, rem, ins, 2); this.reshape(n, rem, ins); return;
      }
      if (r.t === "k") {
        const n = r.node, o = n.ref, to = dir > 0 ? r.after : r.before;
        if (r.before !== r.after) { if (to === undefined) { delete o[r.key]; n.kids.delete(r.key); } else if (typeof to === "string") { o[r.key] = JSON.parse(to);
            n.kids.set(r.key, to); } else { o[r.key] = to.ref; n.kids.set(r.key, to); } }
        this.unkey(n); this.orderKeys(n, dir > 0 ? r.ka : r.kb, r.anchors?.[dir > 0 ? 1 : 0]); if (r.anchors && n.depth === 0) n.anchors = r.anchors[dir > 0 ? 1 : 0]; return;
      }
      this.root = dir > 0 ? r.after : r.before;
    }
    replayNotify(r) { if (r.t === "r" || !r.node.doc || !pathReplayHooks.size) return; const n = r.node, key = r.t === "k" ? r.key : null; for (const fn of [...pathReplayHooks.values()]) try { fn(n.doc.ref, n.path, key); } catch (e) { G.console?.error?.(e); } /* silent: best-effort-cleanup */ }
    run(recs, dir, held = true) {
      for (const r of dir > 0 ? recs : recs.slice().reverse()) { this.play(r, dir); this.replayNotify(r); }
      this.trimItems();
      if (held) { const came = new Set(); for (const r of recs) for (const n of broughtBack(r, dir)) came.add(n); for (const n of came) if (this.inPlace(n)) this.seat(n, true); }
    }
    seat(n, deep) {
      if (n.t !== "o") { const R = n.refs, V = n.vals; if (n.ref.length !== R.length || R.some((e, i) => n.ref[i] !== e)) n.ref = R.slice();
        if (deep) for (let i = 0; i < R.length; i++) { if (V[i]?.t) this.seat(V[i], true);
          else if (isObj(R[i]) && this.element(n, R[i], V[i]) !== V[i]) this.patch(R[i], V[i]); } return; }
      if (n.path && Object.isFrozen(n.ref)) n.ref = {...n.ref}; const o = n.ref;
      if (deep) for (const k of Object.keys(o)) if (!n.kids.has(k) && !skip(o[k]) && !untracked(n, k)) delete o[k];
      for (const [k, kid] of n.kids) { if (typeof kid === "object") { this.seat(kid, deep);
          if (o[k] !== kid.ref) o[k] = kid.ref; } else if (deep && (skip(o[k]) || js(o[k]) !== kid)) o[k] = JSON.parse(kid); }
      if (deep) this.orderKeys(n, [...n.kids.keys()], n.anchors);
    }
    inPlace(n) {
      if (n === this.root) return true; let at = this.root;
      if (n.doc) { const docs = this.root.kids.get("documents"), i = docs?.t === "l" ? docs.refs.indexOf(n.doc.ref) : -1; if (i < 0 || docs.vals[i] !== n.doc) return false; at = n.doc; }
      if (at === n) return true; for (const k of n.path.split(".")) { at = at?.t === "o" ? at.kids.get(k) : undefined; if (at === n) return true; } return false;
    }
    invert(r) {
      if (r.t === "e") { const {before, after} = valuesOf(r), ed = r.tableEdit, rev = this.elementEdit(r.node, r.ref, after, before, ed && {id: ed.id, before: ed.after, after: ed.before}, r.cellOffset), st = this.wireEdits.get(r);
        if (st) this.wireEdits.set(rev, [st[1], st[0]]); if (r.peer) rev.peer = true; return rev; }
      if (r.t === "s") { const ops = opsOf(r), rev = spliceRecord(r.node, ops.inserted, ops.removed); if (r.peer) rev.peer = true; return rev; }
      return {...r, before: r.after, after: r.before, kb: r.ka, ka: r.kb};
    }
    /** @param {Project} project @param {() => void} fn @param {{doc?: WaffleDocument, library?: boolean | Array<object | string>, structureChanged?: boolean, fields?: true | string[], held?: any}} [options] @param {boolean} [cold] */
    reconcile(project, fn, {doc, library = false, structureChanged = false, fields, held} = {}, cold = false) {
      const documentsOnly = structureChanged && !doc && !library && !fields;
      if (!this.root && !this.dirty && !this.scope && cold && (!this.pending || this.pending === project)) { this.pending = project;
        this.duringEdit(fn); this.gap(!documentsOnly); this.diskEpoch++; return null; }
      this.sync(project, held); if (!held) this.compareAll(); fn(); if (this.root?.ref !== project) return null;
      const out = [], visitNamed = (n, hint) => { this.addScope(hint); this.only = this.scope; this.scope = null; try { this.visit(n, out); } finally { this.only = null; } };
      if (library) { const list = this.root.kids.get("library"); if (list?.t === "a") { if (list.ref !== project.library) list.moved = true;
          list.ref = project.library; if (!Array.isArray(library)) this.visitA(list, out);
          else visitNamed(list, {library}); } }
      if (fields) visitNamed(this.root, {fields});
      const documents = this.root.kids.get("documents");
      if (structureChanged && documents?.t === "l") { documents.ref = project.documents; this.structure(documents, out); }
      if (doc && documents?.t === "l") { const n = documents.vals[documents.refs.indexOf(doc)]; if (n?.t === "o") this.visitO(n, out); }
      if (this.strict() && !held) this.unreported(out, "an outside change wrote what it did not name");
      if (!out.length) return null;
      for (const r of out) { if (r.t === "s" && elements(r).every(e => e?.id != null)) { r.node.shared = true;
          for (const op of opsOf(r).removed) this.outsideLeft.set(op[1], op[3]); } if (documentsOnly && r.t === "s" && r.node === documents) this.gap(false);
        else this.journal(r, 1); this.replayNotify(r); }
      this.trimItems(); this.diskEpoch++; return out;
    }
    describe(recs, summary = false) {
      const arrays = new Map(), out = [], keyed = new Map(), at = (n, ref) => getOr(getOr(arrays, n, () => new Map()), ref, () => ({}));
      for (const r of recs) {
        if (r.t === "r") { out.push({doc: null, path: "", keys: ["documents"], replaced: true}); continue; }
        if (r.t === "k") { const c = getOr(keyed, r.node, () => { const o = {doc: docInfo(r.node.doc), path: r.node.path, keys: []}; out.push(o); return o; });
          if (!c.keys.includes(r.key)) c.keys.push(r.key); continue; }
        if (r.t === "e") { const e = at(r.node, r.ref), {before, after} = valuesOf(r);
          if (!("before" in e)) e.before = before; e.after = after; e.onlyCells = e.onlyCells !== false && r.cellOffset !== undefined;
          e.cellSteps = (e.cellSteps || 0) + 1; continue; }
        const {removed, inserted} = opsOf(r);
        for (const op of removed) { const e = at(r.node, op[1]); if (!("before" in e)) e.before = op[2]; e.after = undefined; e.onlyCells = false; }
        for (const op of inserted) { const e = at(r.node, op[1]); if (!("before" in e)) e.before = undefined; e.after = op[2]; e.onlyCells = false; }
      }
      for (const [n, m] of arrays) {
        if (n.t === "l") { for (const e of m.values()) { if (e.before === undefined && typeof e.after === "object") out.push({doc: docInfo(e.after), path: "", docAdded: true});
            else if (e.after === undefined && typeof e.before === "object") out.push({doc: docInfo(e.before), path: "", docRemoved: true}); } continue; }
        const added = [], removed = [], modified = [];
        for (const e of m.values()) {
          if (sameSnapshot(e.before, e.after) || e.onlyCells && e.cellSteps > 1 && e.before.hash === e.after.hash && cellArrayJSON(e.before) === cellArrayJSON(e.after)) continue;
          if (e.before === undefined) added.push(this.parse(e.after)); else if (e.after === undefined) removed.push(this.parse(e.before));
          else if (summary && e.onlyCells) { const b = JSON.parse(e.before.frame), a = JSON.parse(e.after.frame);
            b.widget.state = {tableVersion: 1}; a.widget.state = {tableVersion: 1, cellsChanged: true};
            modified.push([b, a]); }
          else modified.push([this.parse(e.before), this.parse(e.after)]);
        }
        if (added.length || removed.length || modified.length) out.push({doc: docInfo(n.doc), path: n.path, added, removed, modified});
      }
      return out;
    }
    // Replays {back, forward} into node overrides; unspliced arrays stay O(edited) until a splice hits them.
    replayToOverrides(path, {libraryOnly = false, stopOnReplace = false, docsOnly = false} = {}) {
      let head = this.root; const overrides = new Map(), peers = [];
      const replay = (r, dir) => {
        if (libraryOnly && r.t !== "r" && (r.node.doc || !(r.node.path === "library" || r.node.path === "" && r.key === "library"))) return true;
        if (docsOnly && r.t !== "r" && !r.node.doc && r.node.t !== "l") return true;
        if (r.peer) peers.push(r); if (r.t === "r") { if (stopOnReplace) return false; head = dir < 0 ? r.before : r.after; return true; }
        const n = r.node, values = valuesOf(r), to = dir < 0 ? values.before : values.after; let view = overrides.get(n);
        if (r.t === "k") {
          if (!view) overrides.set(n, view = {kids: new Map(n.kids), reordered: false});
          if (r.before === r.after) view.reordered = true; if (to === undefined) view.kids.delete(r.key); else view.kids.set(r.key, to);
          const keys = dir < 0 ? r.kb : r.ka; if (keys) view.kids = new Map([...keys.filter(k => view.kids.has(k)), ...view.kids.keys()].map(k => [k, view.kids.get(k)]));
        } else if (r.t === "s") {
          if (!view) overrides.set(n, view = {refs: n.refs.slice(), vals: n.vals.slice(), index: null});
          else if (view.edits) { view.refs = n.refs.slice(); view.vals = n.vals.slice(); const idx = new Map(view.refs.map((x, i) => [x, i]));
            for (const [ref, e] of view.edits) { const i = idx.get(ref); if (i !== undefined) view.vals[i] = e.to; } view.edits = view.index = null; }
          const ops = opsOf(r), [rem, ins] = this.placed(n, view.refs, ...(dir < 0 ? [ops.inserted, ops.removed] : [ops.removed, ops.inserted]));
          edit(view.refs, rem, ins, 1); edit(view.vals, rem, ins, 2); view.index = null;
        } else {
          const from = dir < 0 ? values.after : values.before;
          if (!view) overrides.set(n, view = n.t === "l" ? {refs: n.refs.slice(), vals: n.vals.slice(), index: null} : {edits: new Map()});
          if (view.edits) { const e = view.edits.get(r.ref); if (e) e.to = to; else view.edits.set(r.ref, {from, to}); }
          else { view.index ||= new Map(view.refs.map((x, i) => [x, i])); const i = view.index.get(r.ref); if (i !== undefined) view.vals[i] = to; }
        }
        return true;
      };
      for (const r of path.back) if (!replay(r, -1)) return null;
      for (const r of path.forward) if (!replay(r, 1)) return null;
      return {head, overrides, peers};
    }
    changedDocuments(path) {
      const res = this.replayToOverrides(path, {stopOnReplace: true, docsOnly: true}); if (!res) return null;
      const docs = new Set(), same = (a, b) => sameSnapshot(a, b) || isObj(a) && isObj(b) && !a.t && !b.t && !isSnap(a) && !isSnap(b) && valHash(a) === valHash(b);
      for (const [n, view] of res.overrides) {
        if (n.t === "l") { if (view.refs) { const cur = new Set(n.refs), target = new Set(view.refs);
            for (const d of cur) if (!target.has(d)) docs.add(d?.id); for (const d of target) if (!cur.has(d)) docs.add(d?.id); } continue; }
        if (!n.doc || docs.has(n.doc.ref.id)) continue;
        const docId = n.doc.ref.id;
        if (n.t === "o") { if (view.reordered || view.kids.size !== n.kids.size) { docs.add(docId);
            continue; } for (const [k, v] of view.kids) if (n.kids.get(k) !== v) { docs.add(docId);
            break; } }
        else if (view.edits) { for (const e of view.edits.values()) if (!sameSnapshot(e.from, e.to)) { docs.add(docId); break; } }
        else { let diff = view.vals.length !== n.vals.length; for (let i = 0; !diff && i < view.vals.length; i++) if (!same(view.vals[i], n.vals[i])) diff = true; if (diff) docs.add(docId); }
      }
      return docs;
    }
    elementText(doc, item, at) { const n = this.itemsNode(doc); if (!n) return undefined;
      const i = at !== undefined && n.refs[at] === item ? at : n.at ? place(n, item) : -1, v = i >= 0 ? n.vals[i] : undefined;
      return typeof v === "string" ? v : isSnap(v) ? snapToJSON(v) : undefined; }
    read(path, libraryOnly) {
      if (!this.root) return null;
      const {head, overrides, peers} = this.replayToOverrides(path, {libraryOnly}), memo = new Map();
      const value = n => {
        if (isSnap(n)) return snapToValue(n);
        if (!n?.t) return this.parse(n); if (memo.has(n)) return memo.get(n);
        const v = overrides.get(n) || n, here = this.inPlace(n); let out;
        if (n.t === "a") {
          if (v === n && here) return n.ref;
          if (v.edits) out = n.vals.map((entry, i) => { const e = v.edits.get(n.refs[i]), cur = e ? e.to : entry; return here && sameSnapshot(cur, entry) ? n.refs[i] : value(cur); });
          else { const liveIndex = new Map(here ? n.refs.map((r, i) => [r, i]) : []); out = v.vals.map((entry, i) => sameSnapshot(entry, n.vals[liveIndex.get(v.refs[i])]) ? v.refs[i] : value(entry)); }
        } else if (n.t === "l") { const docs = v.vals.map(value); out = v === n && docs.every((d, i) => d === n.refs[i]) ? n.ref : docs; }
        else { out = v === n && (here || n.depth === 0) ? n.ref : {};
          for (const [key, kid] of v.kids) { const child = here && typeof kid === "string" && n.kids.get(key) === kid ? n.ref[key] : value(kid);
            if (out === n.ref && child !== n.ref[key]) out = {...n.ref};
            if (out !== n.ref) Object.defineProperty(out, key, {value: child, writable: true, enumerable: true, configurable: true}); } }
        memo.set(n, out); return out;
      };
      const top = overrides.get(head)?.kids || head.kids, documents = top.get("documents");
      return {project: () => value(head), library: () => value(top.get("library")), doc(id) { const node = (overrides.get(documents) || documents)?.vals.find(n => (overrides.get(n)?.kids || n.kids)?.get("id") === JSON.stringify(id));
          return node ? value(node) : null; }, peers};
    }
    find(id) { for (const d of this.root?.ref?.documents || []) for (const i of d.items || []) if (i && i.id === id) return i; return null; }
    boardHash(doc) {
      if (this.dirty || this.scope || !this.root) return null;
      const L = this.root.kids.get("documents"); if (L?.t !== "l" || !L.refs.includes(doc)) return null;
      let h = 17; for (const [k, kid] of this.root.kids) if (k !== "documents") h = mix(mix(h, keyHash(k)), kidHash(this.root, k, kid));
      for (let i = 0; i < L.vals.length; i++) { const d = L.vals[i], mine = L.refs[i] === doc;
        if (d?.t !== "o") return null; for (const [k, kid] of d.kids) if (mine || k !== "items") h = mix(mix(h, keyHash(k)), kidHash(d, k, kid));
        h = mix(h, mine ? 29 : 23); }
      return h;
    }
    shadowSerial() { if (!this.root) return 0; let id = this.serialOf.get(this.root); if (!id) this.serialOf.set(this.root, id = ++this.serials); return id; }
    settleLater() { if (this.later) { this.later = false; this.sync(); } }
    pause(p) { if (this.later) { this.later = false; this.dirty = true; } if (p && (this.root?.ref === p || this.pending === p)) this.sync(p); this.activate(); }
    activate() { this.owed = this.later = false; this.only = null; }
    clear(verifiedProject = null) { this.kept.root = this.root = this.scope = this.only = this.pending = this.libSet = null;
      this.log = []; this.base = 0; this.dirty = this.settled = this.owed = this.later = this.open = this.uncompared = false;
      this.told = []; this.cleanFolder = verifiedProject; }
    reset(verifiedProject) { for (const k in this.vs) this.vs[k] = 0; this.clear(verifiedProject); this.gap(); }
    dispose() { this.clear(); this.jlog = []; this.libLog = []; this.sheetCaches = new WeakMap(); }
  }

  const SETTLES = new Set("wrote dragging unrecorded root outer outerOf libraryVersion isCleanFolder".split(" "));
  const API_METHODS = "touch record wrote tableItemSnapshot changed recordedChanges recordedSides placedItems declaredItems lockedChanges documentKeyVersions itemEdits onlyRecordedItemUpdates orderedItemChanges documentItems recordedItems placeOf partsOf trackOverview documentVersions projectDocumentVersions verifiedDocumentVersion verifiedDocumentVersions sheetEntry duringEdit hierarchyVersion definitionVersion definitionsChanged elementText peerPatch find boardHash libraryChanges".split(" ");
  const OWNER_METHODS = "run invert weigh coppersOf pourSizes describe read changedDocuments cursorAt shadowSerial rootHash prime sync syncTold settleLater hinted addScope compareAll reconcile pause activate reset dispose".split(" ");
  function create(host = {}) {
    const j = new Journal(host);
    const api = {
      stats: () => ({...j.vs}), sync: p => j.sync(p), tableCellEdit, dragging, outerOf: WaffleFixedJournal.outerOf,
      isCleanFolder: p => !j.root && !j.pending && j.cleanFolder === p, root: () => j.root?.ref ?? j.pending,
      familyVersion: () => j.familyVersion, outer: () => j.outer, libraryVersion: () => j.libraryVersion,
      reconciledVersion: () => j.diskEpoch, unrecorded: () => j.dirty || !!j.scope && !j.later,
      recordedVersion: () => j.recordedVersion(), settledVersion: p => j.canReadVersions(p) ? j.recordedVersion() : null,
      hash: fresh => { j.sync(); if (fresh && j.root) j.forget(j.root); return j.root ? nodeHash(j.root) : null; }
    };
    for (const k of API_METHODS) api[k] = j[k].bind(j);
    for (const k of Object.keys(api)) { const f = api[k]; if (typeof f === "function" && !SETTLES.has(k)) api[k] = (a, b, c, d, e) => { if (j.later) j.settleLater(); return f(a, b, c, d, e); }; }
    api.recordLater = j.recordLater.bind(j); api.settleLater = j.settleLater.bind(j);
    const owner = {
      api: Object.freeze(api), elements, start: () => j.base, end: () => j.end(), position: () => j.jend(),
      recordAt: pos => j.log[pos - j.base], records: (from = j.base, to = j.end()) => j.log.slice(from - j.base, to - j.base),
      cut: from => j.log.splice(from - j.base), dropFirst: n => { j.log.splice(0, n); j.base += n; },
      prepend: recs => { if (!recs.length) return; j.base -= recs.length; j.log = recs.concat(j.log); }, extend: recs => { for (const r of recs) j.log.push(r); },
      entries: (from, to) => from < j.jbase ? null : j.jlog.slice(from - j.jbase, to - j.jbase),
      node: () => j.root, libraryRefs: () => j.root?.kids.get("library")?.refs || [],
      markLibraryShared() { const l = j.root?.kids.get("library"); if (l) l.shared = true; },
      capture: (p, like) => j.build(p, "o", 0, "", null, like), shadowBytes: () => j.root ? contents(j.root) : 0,
      shadowGen: () => j.shadowGen, syncWaiting() { if (j.dirty || j.scope || j.owed) j.sync(); },
      noted: () => j.dirty || !!j.scope, opened() { j.open = true; }, restored() { j.settled = true; j.open = false; },
      diskEpoch: () => j.diskEpoch, libraryVersion: () => j.libraryVersion
    };
    for (const k of OWNER_METHODS) owner[k] = j[k].bind(j);
    return Object.freeze(owner);
  }

  const none = () => {};
  let active = WaffleFixedJournal({...create().api, touch: none, record: none, recordLater: none, sync: none, peerPatch: (_p, fn) => fn?.()});
  const facade = {create, use(journal) { active = journal;
      globalThis.WaffleJournal = facade; }, currentInstance: () => active, onLibraryChange(f) { libraryListeners.add(f);
      return () => libraryListeners.delete(f); }, onPathReplay};
  for (const k of Object.keys(active)) facade[k] = (...args) => active[k](...args);
  const frozen = Object.freeze(facade);
  WaffleKernelHost.provide("journal", frozen);
  return frozen;
})();
