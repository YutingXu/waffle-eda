"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleFixedJournal && typeof require === "function") require("./fixed-journal.js");
// WaffleJournal: what changed in the open project, for everyone who keeps something worked out from it. It answers which
// version of a kind of content a project has (documentVersions), what changed since one (recordedChanges, recordedSides,
// itemEdits) and where an object stands in its list. It knows nothing of undo: undo-store.js makes the journals, one for
// each open project, and keeps the steps their records make.
//
// The shadow. The store mirrors the live project as a tree of nodes: the project and objects
// down to depth 2 (a document, its pcbDrawing) are containers; arrays in them (items, outline,
// pours, library) hold one JSON string per element, aligned with the element objects; the
// documents array holds a container per document. sync() compares the live project with the
// shadow (identity for structure, one native JSON.stringify per element for content: the model
// is mutated in place all over the codebase, so nothing cheaper is safe), appends the
// differences to a log as records and updates the shadow. Records:
//   e  an element of an array changed in place          {node, ref, before, after}
//   s  elements removed / inserted (identity diff)      {node, removed, inserted: [[index, ref, val, left]]}
//      (left: the element it stood behind, undefined for the first)
//   k  a container key set, changed or deleted          {node, key, before, after, kb, ka}
//      (before === after: the keys put in another order, kb before and ka after)
//   r  the project object itself was replaced (Open)    {before, after}
// sync() runs when the editor is idle after a change (touch()), and synchronously only when a
// new step starts while a change is still unrecorded; it costs no more than one stringify of
// the project and is never on the path of an edit that follows idle time.
//
// Shared writers. What a function that several commands call changes beyond its caller's own objects, it says itself,
// where it writes it: wrote(hint, project). That joins the hint of the edit under way; from a listener that follows an
// edit it is recorded at once, behind that edit. A copy, a preview's stand-in or another project is not the
// journal's: nothing is noted.
// Undo, Redo, a branch switch, an outside change and a release start from a shadow that equals the live project: the
// first of them after an edit compares the whole project (compareAll), and what no hint named joins the last step.
//
// Declared edits. An edit says what it changed with a hint to touch()/record()/unchanged(), one
// object or a list of them:
//   {doc, items}        items of doc changed in place, added or removed (objects, or ids)
//   {doc, fields}       fields of doc changed, by path from the document ("outline", "pcbDrawing",
//                       "pcbDrawing.pours"); without doc, fields of the project ("signals", "rules").
//                       fields: true stands for every field of the document but its items, or every
//                       field of the project but its documents and library (an edit of settings that
//                       does not say which)
//   {library: true}     library entries changed
//   {library: [def, …]} these definitions (objects, or ids) changed in place, were added or removed
//   order: true         with {doc, items} or {library: [def, …]}: the list's order changed among the
//                       objects named (each now holds a place one of the others held), as well
// sync() then visits what the edit declared and nothing else, so recording it costs what it changed
// and not what the project holds. On the way to the declared parts it still sees, at no cost per
// object, a list that was replaced or changed length, a container that was replaced, a key that came
// or went and a plain value that changed, on the project and on each declared document. A change the
// edit made and did not declare (an object changed in place, a list element put in place of another)
// is not recorded until the next full comparison.
// A hint that names nothing ([] or {doc, items: []}) says only that no item's content changed: every
// list's structure and everything outside the items is then compared, which costs what the project
// holds outside its items. A touch without a hint makes the next sync a full comparison of the whole
// project, item content included. With globalThis.ATRIUM_UNDO_VERIFY (or the preference
// history.verifyHints) every declared sync is followed by a full one; what it finds is recorded and
// reported (stats().missed; "throw" throws), which is how the suites check the declarations. An undo
// or redo is then followed by a full comparison too (stats().restored), which must find nothing.
// recordLater(project, hint, held) is record() for an edit that names objects and nothing else: the hint is
// noted at once, and the sync is made by the next call of this API (or settleLater(), which the
// editor calls in its frame), so a reader always finds the edit recorded and the edit's own task
// does not visit the project.
//
// Content hashes. Every array element of the shadow has a hash, computed lazily when its value
// changes; a list's hash is a sum over its elements that follows the order (listHash); containers
// hash their keys and children. Once warm (idle slices after the shadow is built), each mark
// stores the project's root hash, and an undo or redo checks the root it restores against the
// state's at a cost of what changed (stats().verified, .mismatch). Pour copper (shared by reference)
// is fingerprinted from its length and a sample, not every character.
globalThis.WaffleJournal = (() => {
  const SPLICE_MAX = 16;
  const G = globalThis;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
  const skip = v => v === undefined || typeof v === "function" || typeof v === "symbol";
  const isObj = v => v !== null && typeof v === "object";
  const js = v => { const s = JSON.stringify(v); return s === undefined ? "null" : s; };
  // Structural snapshots for plain array elements (no toJSON): [keys, meta, v0, v1, ...].
  //   keys  interned key-order array from keyTrie (shared across items with identical shapes)
  //   meta  bytes * 2 + (locked ? 1 : 0)
  // Nested values: primitives (NaN/±Infinity -> null, -0 -> 0), bare flat double arrays for
  // [[x, y], ...] point lists, [ARR_TAG, ...] for other arrays, [OBJ_TAG, keys, ...] for objects.
  // Compares live objects in place without JSON.stringify; converts to JSON or JS only on demand.
  const hasOwn = Object.prototype.hasOwnProperty, protoOf = Object.getPrototypeOf;
  const ARR_TAG = Symbol("a"), OBJ_TAG = Symbol("o");
  const keyTrie = {m: new Map(), keys: []};
  let keyTrieSize = 0, snapBytes = 0, snapLocked = false, snapCleanProto = true;
  const snapTmp = [], snapKTmp = [], recentByLen = [];
  const isSnap = v => Array.isArray(v);
  const snapIsLocked = v => (v[1] & 1) === 1;
  const hasToJSON = /** @param {any} o */ o => o.toJSON !== undefined && typeof o.toJSON === "function";
  const isPlainObj = v => { if (v === null || typeof v !== "object") return false; const p = protoOf(v); return p === Object.prototype || p === null; };
  function checkCleanProto() { for (const _ in Object.prototype) return false; return true; }
  function internKeys(base, count) {
    let node = keyTrie;
    for (let i = 0; i < count; i++) {
      const k = snapKTmp[base + i];
      let next = node.m.get(k);
      if (!next) {
        if (keyTrieSize < 4096) { next = {m: new Map(), keys: node.keys.concat(k)}; node.m.set(k, next); keyTrieSize++; }
        else return snapKTmp.slice(base, base + count);
      }
      node = next;
    }
    return node.keys;
  }
  function matchRecentKeys(base, count) {
    if (count < 32) {
      const ks = recentByLen[count];
      if (ks) {
        let ok = true;
        for (let i = 0; i < count; i++) if (ks[i] !== snapKTmp[base + i]) { ok = false; break; }
        if (ok) return ks;
      }
      const found = internKeys(base, count);
      recentByLen[count] = found;
      return found;
    }
    return internKeys(base, count);
  }
  function capArr(x, depth) {
    if (depth > 64) return undefined;
    const n = x.length;
    if (n > 0) {
      const p0 = x[0];
      if (Array.isArray(p0) && p0.length === 2 && typeof p0[0] === "number" && typeof p0[1] === "number" &&
          Number.isFinite(p0[0]) && Number.isFinite(p0[1]) && !hasToJSON(p0)) {
        const pt = new Array(n * 2);
        pt[0] = p0[0] === 0 ? 0 : p0[0]; pt[1] = p0[1] === 0 ? 0 : p0[1];
        let ok = true;
        for (let i = 1, j = 2; i < n; i++, j += 2) {
          const p = x[i];
          if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "number" || typeof p[1] !== "number" ||
              !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || hasToJSON(p)) { ok = false; break; }
          pt[j] = p[0] === 0 ? 0 : p[0]; pt[j + 1] = p[1] === 0 ? 0 : p[1];
        }
        if (ok) { snapBytes += n * 18 + 2; return pt; }
      }
    }
    const a = new Array(n + 1);
    a[0] = ARR_TAG; snapBytes += 2;
    for (let i = 0; i < n; i++) {
      const el = x[i];
      if (el === undefined || typeof el === "function" || typeof el === "symbol") { a[i + 1] = null; snapBytes += 5; continue; }
      const cv = capVal(el, depth + 1);
      if (cv === undefined) return undefined;
      a[i + 1] = cv;
    }
    return a;
  }
  function capVal(x, depth) {
    const t = typeof x;
    if (t === "string") { snapBytes += x.length + 2; return x; }
    if (t === "number") { snapBytes += 8; return Number.isFinite(x) ? (x === 0 ? 0 : x) : null; }
    if (t === "boolean" || x === null) { snapBytes += 5; return x; }
    if (t !== "object" || x.toJSON !== undefined && typeof x.toJSON === "function") return undefined;
    if (Array.isArray(x)) return capArr(x, depth);
    if (!isPlainObj(x)) return undefined;
    return capSubObj(x, depth + 1);
  }
  function capSubObj(e, depth) {
    if (depth > 64) return undefined;
    const base = snapTmp.length, eks = Object.keys(e);
    snapBytes += 2;
    for (let j = 0; j < eks.length; j++) {
      const k = eks[j], x = e[k], t = typeof x;
      if (t === "string") { snapBytes += k.length + x.length + 6; snapTmp.push(x); snapKTmp.push(k); continue; }
      if (t === "number") { snapBytes += k.length + 12; snapTmp.push(Number.isFinite(x) ? (x === 0 ? 0 : x) : null); snapKTmp.push(k); continue; }
      if (x === undefined || t === "function" || t === "symbol") continue;
      if (t === "boolean" || x === null) { if (k === "locked" && x === true) snapLocked = true; snapBytes += k.length + 9; snapTmp.push(x); snapKTmp.push(k); continue; }
      snapBytes += k.length + 4;
      const cv = capVal(x, depth);
      if (cv === undefined) { snapTmp.length = base; snapKTmp.length = base; return undefined; }
      snapTmp.push(cv); snapKTmp.push(k);
    }
    const count = snapTmp.length - base, ks = matchRecentKeys(base, count), out = new Array(count + 2);
    out[0] = OBJ_TAG; out[1] = ks;
    for (let i = 0; i < count; i++) out[i + 2] = snapTmp[base + i];
    snapTmp.length = base; snapKTmp.length = base;
    return out;
  }
  function captureSnap(e) {
    if (!isPlainObj(e) || e.toJSON !== undefined && typeof e.toJSON === "function") return null;
    snapBytes = 2; snapLocked = false;
    const base = snapTmp.length;
    try {
      for (const k in e) {
        if (!snapCleanProto && !hasOwn.call(e, k)) continue;
        const x = e[k], t = typeof x;
        if (t === "string") { snapBytes += k.length + x.length + 6; snapTmp.push(x); snapKTmp.push(k); continue; }
        if (t === "number") { snapBytes += k.length + 12; snapTmp.push(Number.isFinite(x) ? (x === 0 ? 0 : x) : null); snapKTmp.push(k); continue; }
        if (x === undefined || t === "function" || t === "symbol") continue;
        if (t === "boolean" || x === null) { if (k === "locked" && x === true) snapLocked = true; snapBytes += k.length + 9; snapTmp.push(x); snapKTmp.push(k); continue; }
        snapBytes += k.length + 4;
        const cv = capVal(x, 1);
        if (cv === undefined) return null;
        snapTmp.push(cv); snapKTmp.push(k);
      }
      const count = snapTmp.length - base, ks = matchRecentKeys(base, count), out = new Array(count + 2);
      out[0] = ks; out[1] = snapBytes * 2 + (snapLocked ? 1 : 0);
      for (let i = 0; i < count; i++) out[i + 2] = snapTmp[base + i];
      return out;
    } finally {
      snapTmp.length = base; snapKTmp.length = base;
    }
  }
  function sameVal(x, sv) {
    if (sv === null) return x === null || (typeof x === "number" && !Number.isFinite(x));
    if (typeof sv !== "object") return x === sv;
    if (x === null || typeof x !== "object" || typeof x.toJSON === "function") return false;
    const tag = sv[0];
    if (tag === OBJ_TAG) return sameSubObj(x, sv[1], sv);
    if (tag === ARR_TAG) {
      if (!Array.isArray(x)) return false;
      const n = sv.length - 1;
      if (x.length !== n) return false;
      for (let i = 0; i < n; i++) {
        const el = x[i], av = sv[i + 1];
        if (el === av) continue;
        if (av === null && (el === undefined || typeof el === "function" || typeof el === "symbol" || (typeof el === "number" && !Number.isFinite(el)))) continue;
        if (!sameVal(el, av)) return false;
      }
      return true;
    }
    if (!Array.isArray(x)) return false;
    const n = x.length;
    if (n * 2 !== sv.length) return false;
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      const p = x[i];
      if (!Array.isArray(p) || p.length !== 2 || p[0] !== sv[j] || p[1] !== sv[j + 1] || hasToJSON(p)) return false;
    }
    return true;
  }
  function sameSubObj(e, ks, arr) {
    if (!isPlainObj(e) || typeof e.toJSON === "function") return false;
    const eks = Object.keys(e);
    let i = 0;
    const n = ks.length;
    for (let j = 0; j < eks.length; j++) {
      const k = eks[j], x = e[k];
      if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if (i >= n || ks[i] !== k) return false;
      const sv = arr[i + 2];
      if (x !== sv && !sameVal(x, sv)) return false;
      i++;
    }
    return i === n;
  }
  function sameSnap(e, arr) {
    if (!isPlainObj(e) || typeof e.toJSON === "function") return false;
    const ks = arr[0];
    let i = 0;
    const n = ks.length;
    for (const k in e) {
      if (!snapCleanProto && !hasOwn.call(e, k)) continue;
      const x = e[k];
      if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if (i >= n || ks[i] !== k) return false;
      const sv = arr[i + 2];
      if (x !== sv && !sameVal(x, sv)) return false;
      i++;
    }
    return i === n;
  }
  function sameSnapVal(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    const tag = a[0];
    if (tag !== b[0]) return false;
    if (tag === OBJ_TAG) {
      const ka = a[1], kb = b[1];
      if (ka !== kb) { if (ka.length !== kb.length) return false; for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false; }
      for (let i = 2; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false;
      return true;
    }
    if (tag === ARR_TAG) {
      for (let i = 1; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false;
      return true;
    }
    for (let i = 1; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function sameSnaps(a, b) {
    if (a === b) return true;
    if (!isSnap(a) || !isSnap(b) || a[1] !== b[1] || a.length !== b.length) return false;
    const ka = a[0], kb = b[0];
    if (ka !== kb) { if (ka.length !== kb.length) return false; for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false; }
    for (let i = 2; i < a.length; i++) if (!sameSnapVal(a[i], b[i])) return false;
    return true;
  }
  const sameSnapshot = (a, b) => a === b || (isSnap(a) && isSnap(b) ? sameSnaps(a, b) : isSnap(a) && typeof b === "string" ? snapToJSON(a) === b : typeof a === "string" && isSnap(b) && a === snapToJSON(b));
  function setKey(o, k, val) {
    if (k === "__proto__") Object.defineProperty(o, k, {value: val, writable: true, enumerable: true, configurable: true});
    else o[k] = val;
  }
  function snapValToJS(sv) {
    if (sv === null || typeof sv !== "object") return sv;
    const tag = sv[0];
    if (tag === OBJ_TAG) { const ks = sv[1], o = {}; for (let i = 0; i < ks.length; i++) setKey(o, ks[i], snapValToJS(sv[i + 2])); return o; }
    if (tag === ARR_TAG) { const n = sv.length - 1, out = new Array(n); for (let i = 0; i < n; i++) out[i] = snapValToJS(sv[i + 1]); return out; }
    const n = sv.length >> 1, out = new Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 2) out[i] = [sv[j], sv[j + 1]];
    return out;
  }
  function snapToValue(sn) {
    const ks = sn[0], o = {};
    for (let i = 0; i < ks.length; i++) setKey(o, ks[i], snapValToJS(sn[i + 2]));
    return o;
  }
  function escapeJSONStr(s) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 32 || c === 34 || c === 92 || c >= 0xd800 && c <= 0xdfff) return js(s);
    }
    return '"' + s + '"';
  }
  function snapValToJSON(sv) {
    if (sv === null) return "null";
    const t = typeof sv;
    if (t === "number") return "" + sv;
    if (t === "boolean") return sv ? "true" : "false";
    if (t === "string") return escapeJSONStr(sv);
    const tag = sv[0];
    if (tag === OBJ_TAG) return snapObjToJSON(sv[1], sv);
    if (tag === ARR_TAG) { let s = "["; for (let i = 1; i < sv.length; i++) s += (i > 1 ? "," : "") + snapValToJSON(sv[i]); return s + "]"; }
    let s = "[";
    for (let i = 0; i < sv.length; i += 2) s += (i ? "," : "") + "[" + sv[i] + "," + sv[i + 1] + "]";
    return s + "]";
  }
  function snapObjToJSON(ks, arr) {
    let s = "{";
    for (let i = 0; i < ks.length; i++) s += (i ? "," : "") + escapeJSONStr(ks[i]) + ":" + snapValToJSON(arr[i + 2]);
    return s + "}";
  }
  const snapToJSON = sn => snapObjToJSON(sn[0], sn);
  function snapField(sn, key) {
    const ks = sn[0];
    for (let i = 0; i < ks.length; i++) if (ks[i] === key) return sn[i + 2];
    return undefined;
  }
  function samePrimJSON(x, kid) {
    if (typeof kid !== "string") return false;
    if (x === null) return kid === "null";
    const t = typeof x;
    if (t === "boolean") return kid === (x ? "true" : "false");
    if (t === "number") return Number.isFinite(x) ? kid === "" + x : kid === "null";
    if (t === "string") {
      if (kid.length !== x.length + 2 || kid.charCodeAt(0) !== 34 || kid.charCodeAt(kid.length - 1) !== 34) return false;
      for (let i = 0; i < x.length; i++) {
        const c = x.charCodeAt(i);
        if (c < 32 || c === 34 || c === 92 || c >= 0xd800 && c <= 0xdfff || kid.charCodeAt(i + 1) !== c) return false;
      }
      return true;
    }
    return false;
  }
  const snapF64 = new Float64Array(1), snapI32 = new Int32Array(snapF64.buffer);
  class SnapSide {
    constructor(item, was, now, present) {
      this.item = item; this.present = present;
      this._was = was; this._now = now;
      this._wasText = undefined; this._nowText = undefined;
    }
    get was() {
      if (this._wasText !== undefined) return this._wasText;
      const w = this._was;
      return this._wasText = isSnap(w) ? snapToJSON(w) : w;
    }
    get now() {
      if (this._nowText !== undefined) return this._nowText;
      const n = this._now;
      return this._nowText = isSnap(n) ? snapToJSON(n) : n;
    }
    wasId() { const w = this._was; return isSnap(w) ? snapField(w, "id") : undefined; }
    readSide(slot) { const v = slot === "was" ? this._was : this._now; return isSnap(v) ? snapToValue(v) : v; }
  }
  // What a value of the shadow takes. A container (a node) is measured from what it holds now.
  const size = v => typeof v === "string" ? 40 + v.length : isSnap(v) ? 40 + Math.floor(v[1] / 2) : v && typeof v === "object" ? 64 + (v.t ? contents(v) : v.bytes || 0) : 8;
  const contents = n => { let b = 0; for (const v of (n.kids || n.vals).values()) b += size(v); return b; };
  const libraryListeners = new Set();
  const pathReplayHooks = new Map();
  function onPathReplay(id, fn) {
    if (typeof fn === "function") pathReplayHooks.set(id, fn);
    else pathReplayHooks.delete(id);
    return () => { if (pathReplayHooks.get(id) === fn) pathReplayHooks.delete(id); };
  }
  let instanceSeq = 0;
  // The change journal of one project. host, what its owner is told (each optional):
  //   verify()         whether every declared sync is checked by a full one ("throw": a difference throws)
  //   pours()          the pour engine (WafflePCBPours), when loaded, for shared copper runs
  //   waiting()        a change waits to be recorded (touch): call syncWaiting() when idle
  //   recording()      it is being recorded now
  //   captured(first)  a shadow of the whole project was made; first: there was none
  //   weigh(records)   new records, before the versions move
  //   recorded(records) and once they stand in the log
  function create(host = {}) {
  const epochBase = (instanceSeq++) * 1000000;
  // Poured regions (pcbDrawing.pours) are replaced, not edited, by the pour engine and hold large
  // encoded copper: the shadow keeps their fields by reference ({sh: [key, value, ...]}), which
  // shares the strings with the live region instead of copying them into JSON. Against the budget, the
  // data (data) of the old regions records keep counts once each.
  // A region the pour engine holds as runs shares its copper (copperOf: runs shared by every version of
  // the island) in place of its data text, which is never joined here. The budget counts the distinct
  // runs every retained record holds (Undo, Redo, alternate branches), each once, whether or not the
  // live board still holds them (copperHeld; the engine names the runs and their sizes, copperRunSizes);
  // a record itself counts only its fields.
  const P = host.pours || (() => null);
  // The fields the engine says e's copper holds (heldFields, asked once per object; null for any
  // other object) read as that copper; every other field as it is.
  const heldOf = e => P()?.heldFields?.(e) || null;
  function shallowOf(e) {
    const sh = []; let data = 0;
    const h = heldOf(e), c = h && P().copperOf(e);
    for (const k of Object.keys(e)) { const x = h?.[k] ? c : e[k]; if (skip(x)) continue; sh.push(k, x); if (typeof x === "string") data += x.length; }
    return {sh, bytes: 16 + sh.length * 8, data};
  }
  function sameShallow(e, v) {
    const sh = v.sh; let i = 0;
    const h = heldOf(e), c = h && P().copperOf(e);
    for (const k of Object.keys(e)) { const x = h?.[k] ? c : e[k]; if (skip(x)) continue; if (sh[i] !== k || sh[i + 1] !== x) return false; i += 2; }
    return i === sh.length;
  }
  const copperIn = v => { if (!v?.sh) return null; for (let i = 1; i < v.sh.length; i += 2) if (P()?.isCopper?.(v.sh[i])) return v.sh[i]; return null; };
  // A field back on an object: a shared copper through the pour engine (the region holds it again).
  const setField = (o, k, x) => { if (P()?.isCopper?.(x)) P().withCopper(o, x, k); else o[k] = x; };
  const fromShallow = v => { const o = {}; for (let i = 0; i < v.sh.length; i += 2) setField(o, v.sh[i], v.sh[i + 1]); return o; };
  // What the regions a value holds keep from being freed, those of a document or a drawing included: a region's shared
  // copper, or a region held as text itself.
  const pourSizes = (c, visit) => { if (c.sh) visit(c, c.data); else P()?.copperRunSizes?.(c, visit); };
  function poursIn(v, out) {
    if (v?.t) { if (v.t !== "a" || v.sh) for (const x of (v.kids || v.vals).values()) poursIn(x, out); }
    else if (v?.sh) out.push(copperIn(v) || v);
    return out;
  }
  const held = v => v && v.sh ? 64 + (copperIn(v) ? v.data : 0) : size(v);
  // The coppers a record holds (its before and after values, or the elements it removes and inserts). A container that
  // leaves or comes (a document, a drawing) holds what its other side does not: the log keeps what left, a Redo state or
  // a branch what comes with it (redo). The rest is the project's, or another record's.
  const recordCoppers = new WeakMap(), NO_COPPER = Object.freeze([]), NONE_HELD = Object.freeze([NO_COPPER, NO_COPPER]);
  function coppersOf(r, redo) {
    let l = recordCoppers.get(r);
    if (!l) recordCoppers.set(r, l = listCoppers(r));
    return l[redo ? 1 : 0];
  }
  function listCoppers(r) {
    const list = r.t !== "r" && r.node.sh;
    if (r.t === "e" && !list || r.t === "s" && !list && r.node.t !== "l" || r.t === "k" && !r.before?.t && !r.after?.t) return NONE_HELD;
    const v = r.t === "s" ? null : valuesOf(r), ops = r.t === "s" ? opsOf(r) : null, out = [], came = [];
    for (const x of v ? [v.before] : ops.removed.map(op => op[2])) poursIn(x, out);
    for (const x of v ? [v.after] : ops.inserted.map(op => op[2])) poursIn(x, came);
    if (list) { const all = out.concat(came); return [all, all]; }
    const left = new Set(out), here = new Set(came);
    return [out.filter(c => !here.has(c)), came.filter(c => !left.has(c))];
  }
  let diskEpoch = epochBase;
  let root = null;            // the shadow of the live project
  let log = [], base = 0;     // records; base is the absolute position of log[0]
  let dirty = false, settled = false, owed = false, pending = null;
  const end = () => base + log.length;
  // scope: what pending hints say changed ({docs: Map<doc, Set<item>>, library, fields: Map<doc or
  // null for the project, Set<path>>}); only: the scope of the sync in progress. vs: verification counters.
  // told: what shared writers said they changed (wrote), until it is recorded (syncTold, hinted). open: a mark was taken and
  // what follows it is not recorded yet. uncompared: an edit was recorded since the whole project was last compared.
  let scope = null, only = null, editing = 0, told = [], open = false, uncompared = false;
  // library: declared syncs that compared every definition; defs: definitions a declared sync compared.
  const vs = {scoped: 0, full: 0, structure: 0, told: 0, missed: 0, tableCells:0, tableSnapshots:0, library: 0, defs: 0, restored: 0};
  const strict = () => host.verify?.() ?? false;
  function addScope(hint) {
    scope ??= {docs: new Map(), library: false, tableCells:new Map(), fields: new Map(), rest: false, orders: null, libraryOrder: false};
    let said = false;
    for (const h of Array.isArray(hint) ? hint : [hint]) {
      if (!h) continue;
      // {library: true}: the library as a whole; {library: [definition or id, …]}: those definitions,
      // changed in place, added or removed.
      if (Array.isArray(h.library)) {
        if (scope.library !== true) { if (!scope.library) scope.library = new Set(); for (const x of h.library) if (isObj(x) || typeof x === "string") scope.library.add(x); }
        if (h.order) scope.libraryOrder = true;
        said = true;
      } else if (h.library) scope.library = said = true;
      if (h.fields) said = true;
      if (h.fields) {
        const owner = h.doc ?? null;
        let f = scope.fields.get(owner);
        if (h.fields === true) scope.fields.set(owner, true);
        else if (f !== true) { if (!f) scope.fields.set(owner, f = new Set()); for (const k of h.fields) f.add(k); }
      }
      if (!h.doc) continue;
      let s = scope.docs.get(h.doc);
      if (!s) scope.docs.set(h.doc, s = new Set());
      if (h.order) (scope.orders ??= new Set()).add(h.doc);
      let proofs=scope.tableCells.get(h.doc);
      if(!proofs)scope.tableCells.set(h.doc,proofs=new Map());
      for(const i of h.items||[])if(isObj(i)||typeof i==="string"){
        s.add(i); said = true;
        const id=typeof i==="string"?i:i.id;
        if(id)proofs.set(id,!proofs.has(id) && h.tableCell?.item===i ? h.tableCell : null);
      }
    }
    // A hint that names no item, no field and no library has not said what changed.
    if (!said) scope.rest = true;
  }
  // A hint is usable while nothing unhinted is pending.
  function hinted(hint) {
    if (hint && !dirty) { addScope(hint); if (told.length) addScope(told); } else dirty = true;
    told = []; open = false; uncompared = true;
  }
  /**
   * What a writer shared by several commands changed, said where it is written (see the top). A hint without names
   * says nothing.
   * @param {any} hint  one or a list, as record() takes them
   * @param {Project} [project] the project written to; a hint without a document is the live one's only when this is
   */
  function wrote(hint, project) {
    const live = root?.ref, named = h => h.items?.length || h.fields || h.library === true || h.library?.length;
    const mine = live ? [hint].flat().filter(h => named(h) && (h.doc ? live.documents?.includes(h.doc) : project === live)) : [];
    if (!mine.length) return;
    if (open || !uncompared) told.push(...mine); else record(live, mine);
  }

  // ---- content hashes ---------------------------------------------------------------------------------
  const H21 = 2097152, H_A = 0x811c9dc5, H_B = 0x9747b28c, H_MA = 16777619, H_MB = 0x5bd1e995, H_MX = 0x27d4eb2d;
  const pack = (a, b) => (a >>> 0) * H21 + ((b >>> 0) & (H21 - 1));
  function hstr(s, h = 0) {
    let a = H_A ^ (h % H21), b = H_B ^ Math.floor(h / H21);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, H_MA); b = Math.imul(b ^ c, H_MB); b ^= b >>> 15; }
    return pack(a ^ s.length, b);
  }
  function mix(h, x) {
    let a = Math.floor(h / H21) | 0, b = (h % H21) | 0;
    const xa = Math.floor(x / H21) | 0, xb = (x % H21) | 0;
    a = Math.imul(a ^ xa, 16777619) ^ Math.imul(xb + 0x165667b1, H_MX); a ^= a >>> 13;
    b = Math.imul((b ^ xb) + xa, H_MB); b ^= b >>> 15; b = Math.imul(b ^ (a >>> 7), 0x85ebca6b);
    return pack(a, b);
  }
  // Long strings in a shallow (poured) value: length, ends and a stride sample.
  function sample(s) {
    if (s.length <= 4096) return hstr(s);
    let h = hstr(s.slice(0, 256), s.length);
    h = hstr(s.slice(-256), h);
    const step = Math.floor(s.length / 64);
    for (let i = 0; i < 64; i++) h = hstr(s.substr(i * step, 16), h);
    return h;
  }
  // A long list in a shallow value (ring and arc arrays): its length and a stride sample of elements.
  function sampleList(a) {
    let h = hstr("[" + a.length);
    const step = Math.max(1, Math.floor(a.length / 64));
    for (let i = 0; i < a.length; i += step) h = mix(h, part(a[i]));
    return mix(h, part(a[a.length - 1]));
  }
  const part = y => (Array.isArray(y) || ArrayBuffer.isView(y)) && /** @type {ArrayLike<any>} */ (y).length > 64 ? sampleList(y) : typeof y === "string" ? sample(y) : hstr(js(y));
  function shHash(v) {
    let h = 7;
    for (let i = 0; i < v.sh.length; i += 2) {
      const x = v.sh[i + 1];
      h = mix(mix(h, hstr(v.sh[i])), part(x));
    }
    return h;
  }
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
      pair = [a, b];
      keyShapeHashes.set(ks, pair);
    }
    sha = Math.imul(sha ^ pair[0], H_MA);
    shb = Math.imul(shb ^ pair[1], H_MB); shb ^= shb >>> 15;
  }
  function hashSnapVal(sv) {
    if (sv === null) { sha = Math.imul(sha ^ 17, H_MA); shb = Math.imul(shb ^ 17, H_MB); return; }
    const t = typeof sv;
    if (t === "string") {
      let a = Math.imul(sha ^ 13, H_MA), b = Math.imul(shb ^ sv.length, H_MB);
      for (let i = 0; i < sv.length; i++) { const c = sv.charCodeAt(i); a = Math.imul(a ^ c, H_MA); b = Math.imul(b ^ c, H_MB); b ^= b >>> 15; }
      sha = a ^ sv.length; shb = b;
      return;
    }
    if (t === "number") {
      snapF64[0] = sv === 0 ? 0 : sv;
      sha = Math.imul(sha ^ snapI32[0], H_MA) ^ Math.imul(snapI32[1], H_MX);
      shb = Math.imul(shb ^ snapI32[1], H_MB); shb ^= shb >>> 15;
      return;
    }
    if (t === "boolean") { const v = sv ? 23 : 29; sha = Math.imul(sha ^ v, H_MA); shb = Math.imul(shb ^ v, H_MB); return; }
    const tag = sv[0];
    if (tag === OBJ_TAG) {
      hashKeyShape(sv[1]);
      for (let i = 2; i < sv.length; i++) hashSnapVal(sv[i]);
      return;
    }
    if (tag === ARR_TAG) {
      sha = Math.imul(sha ^ 31, H_MA); shb = Math.imul(shb ^ (sv.length - 1), H_MB);
      for (let i = 1; i < sv.length; i++) hashSnapVal(sv[i]);
      return;
    }
    let a = Math.imul(sha ^ 37, H_MA), b = Math.imul(shb ^ sv.length, H_MB);
    for (let i = 0; i < sv.length; i++) {
      snapF64[0] = sv[i];
      a = Math.imul(a ^ snapI32[0], H_MA) ^ Math.imul(snapI32[1], H_MX);
      b = Math.imul(b ^ snapI32[1], H_MB); b ^= b >>> 15;
    }
    sha = a; shb = b;
  }
  function snapHash(sn) {
    sha = H_A; shb = H_B;
    hashKeyShape(sn[0]);
    for (let i = 2; i < sn.length; i++) hashSnapVal(sn[i]);
    return pack(sha, shb);
  }
  const valHash = v => typeof v === "string" ? hstr(v) : isSnap(v) ? snapHash(v) : v?.table ? v.hash : v?.sh ? (v.hash ??= shHash(v)) : v?.t ? nodeHash(v) : hstr(js(v));
  const keyHashes = new Map();
  function keyHash(k) {
    let h = keyHashes.get(k);
    if (h === undefined) { if (keyHashes.size > 65536) keyHashes.clear(); keyHashes.set(k, h = hstr(k)); }
    return h;
  }
  // A list's hash is the sum of one value per element, made from that element's hash and the hash
  // of the one before it. It depends on the order, and an element that changes, comes or goes
  // costs a few values and not a pass over the list.
  //   n.hs    element hashes (undefined: not known)
  //   n.hp    each position's value in the sum (undefined: not in it; then the position is in n.todo)
  //   n.sum   the sum, undefined until the list is first hashed
  const HM = 4503599627370496, link = (a, b) => mix(a, b) % HM;   // 2^52: sums stay exact
  function listHash(n) {
    const V = n.vals, N = V.length, hs = n.hs ??= new Array(N), of = i => hs[i] ??= valHash(V[i]);
    if (n.sum === undefined) {
      const hp = n.hp = new Array(N);
      let sum = 0;
      for (let i = 0; i < N; i++) { hp[i] = link(i ? hs[i - 1] : 19, of(i)); sum = (sum + hp[i]) % HM; }
      n.sum = sum; n.todo = [];
    } else if (n.todo.length) {
      const hp = n.hp;
      let sum = n.sum;
      for (const i of n.todo) if (i < N && hp[i] === undefined) { hp[i] = link(i ? of(i - 1) : 19, of(i)); sum = (sum + hp[i]) % HM; }
      n.sum = sum; n.todo.length = 0;
    }
    return mix(mix(11, N), n.sum);
  }
  // Takes a position's value out of the sum until its hashes are known again.
  function drop(n, i) {
    const hp = n.hp;
    if (i < hp.length && hp[i] !== undefined) { n.sum = (n.sum - hp[i] + HM) % HM; hp[i] = undefined; n.todo.push(i); }
  }
  function nodeHash(n) {
    if (n.t === "o") {
      if (n.hr !== undefined) return n.hr;
      let h = 3, plainOnly = true;
      n.kh ??= new Map();
      for (const [k, kid] of n.kids) {
        let x;
        if (typeof kid === "string") { const c = n.kh.get(k); if (c && c[0] === kid) x = c[1]; else { x = hstr(kid); n.kh.set(k, [kid, x]); } }
        else { x = nodeHash(kid); plainOnly = false; }
        h = mix(mix(h, keyHash(k)), x);
      }
      // A container of plain values keeps its hash until one of its keys changes (unkey).
      if (plainOnly) n.hr = h;
      return h;
    }
    if (n.t === "l") { let h = 5; for (const v of n.vals) h = mix(h, valHash(v)); return mix(h, n.vals.length); }
    return n.hr ??= listHash(n);
  }
  // Every change to the shadow passes one of unkey, leaf, reshape and forget, which move shadowGen on. The
  // root's hash is kept with the generation it was taken at (rootHash): a mark taken when nothing changed
  // since (the editor asks for the hash in the frame after an edit, prepareMark) reads it without a walk.
  let shadowGen = 0;
  const kept = {root: null, gen: -1, hash: 0};
  function rootHash() {
    if (kept.root === root && kept.gen === shadowGen) return kept.hash;
    const h = nodeHash(root);
    kept.root = root; kept.gen = shadowGen; kept.hash = h;
    return h;
  }
  // A container's key was set, changed, removed or reordered.
  const unkey = n => { n.hr = undefined; shadowGen++; };
  // An element's value changed: its own value in the sum and the next one's (which reads its hash).
  function leaf(n, i) {
    n.hr = undefined; shadowGen++;
    if (n.locked) holdLock(n, i);
    if (!n.hs) return;
    n.hs[i] = undefined;
    if (n.sum !== undefined) { drop(n, i); drop(n, i + 1); }
  }
  function reshape(n, removed, inserted) {
    n.hr = undefined; shadowGen++;
    if (n.locked) { for (const op of removed) n.locked.delete(op[1]); for (const op of inserted) holdLock(n, op[0]); }
    // The position map (place) follows the change: an object after it is then off by at most
    // the number of elements that came or went, which place() looks across.
    if (n.at) {
      const at = n.at, was = n.refs.length - inserted.length;
      for (const op of removed) if (isObj(op[1])) { at.delete(op[1]); if (typeof op[1].id === "string") at.delete(op[1].id); }
      for (const op of inserted) if (isObj(op[1])) { at.set(op[1], op[0]); if (typeof op[1].id === "string") { if (at.has(op[1].id)) (n.twins ??= new Set()).add(op[1].id); at.set(op[1].id, op[0]); } }
      if (removed.length || inserted.length && inserted[0][0] < was) n.drift += removed.length + inserted.length;
      if (n.drift > 4096) n.at = null;
    }
    if (!n.hs) return;
    if (n.sum !== undefined && n.todo.length * (removed.length + inserted.length) > 4096) n.sum = undefined;   // cheaper to add up again
    if (n.sum === undefined) { edit(n.hs, removed, inserted, 4); n.hp = null; return; }
    // In the old order: each element that goes leaves the sum, and so does the one after it.
    for (const op of removed) { drop(n, op[0]); drop(n, op[0] + 1); }
    // Positions still to add, moved to the new order.
    const gone = new Set(removed.map(op => op[0])), todo = [];
    for (const i of n.todo) {
      if (gone.has(i)) continue;
      let x = i;
      for (const op of removed) { if (op[0] < i) x--; else break; }
      for (const op of inserted) { if (op[0] <= x) x++; else break; }
      todo.push(x);
    }
    edit(n.hs, removed, inserted, 4); edit(n.hp, removed, inserted, 4);
    // In the new order: each element that came is to add, and the one after it is to add again.
    for (const op of inserted) { todo.push(op[0]); n.todo = todo; drop(n, op[0] + 1); }
    n.todo = todo;
  }
  function forget(n) {
    n.hr = undefined; shadowGen++;
    if (n.t === "o") { n.kh = undefined; for (const kid of n.kids.values()) if (typeof kid === "object") forget(kid); return; }
    if (n.t === "l") { for (const v of n.vals) if (v?.t) forget(v); return; }
    n.sum = undefined; n.hp = null; if (n.hs) n.hs = new Array(n.vals.length);
    for (const v of n.vals) if (v?.sh) v.hash = undefined;
  }
  function* lists(n) {
    if (n.t === "o") { for (const kid of n.kids.values()) if (typeof kid === "object") yield* lists(kid); return; }
    if (n.t === "l") { for (const v of n.vals) if (v?.t) yield* lists(v); return; }
    yield n;
  }
  function prime(deadline) {
    if (!root) return false;
    const r = root;
    let k = 0;
    for (const n of lists(r)) {
      const V = n.vals, hs = n.hs ??= new Array(V.length);
      if (n === n.doc?.kids.get("items")) lockedOf(n);
      for (let i = 0; i < V.length; i++) if (hs[i] === undefined) { hs[i] = valHash(V[i]); if (deadline && ++k % 256 === 0 && deadline.timeRemaining() < 1) return false; }
    }
    nodeHash(r);
    return true;
  }
  // ---- shadow --------------------------------------------------------------------------------------
  // Container depth: the project 0, a document 1, a document's object fields 2.
  // Project fields outside the history: the frozen revisions' chunks (revision-store.js) are immutable and named by their
  // content, so the store only grows; undo and redo move the revisions that name them, never a copy of the chunks. The
  // revisions a window cannot read (revisionsUnavailable) are what it found on disk, not an edit.
  const UNTRACKED = new Set(["revisionStore", "revisionsUnavailable", "revisionAssets"]);
  const untracked = (n, k) => n.depth === 0 && UNTRACKED.has(k);
  // The untracked fields' places in the project's key order: each after the tracked key it follows (null: first).
  function anchorsOf(n) {
    let last = null, out = null;
    for (const k of Object.keys(n.ref)) {
      if (UNTRACKED.has(k)) (out ||= {})[k] = last;
      else if (!skip(n.ref[k])) last = k;
    }
    return out;
  }
  const sameAnchors = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let anchoring = null; // [before, after] for the key records of the project node in this visit
  function shape(v, depth, key) {
    if (Array.isArray(v)) return depth === 0 && key === "documents" ? "l" : depth <= 2 ? "a" : "";
    return depth <= 1 && plain(v) ? "o" : "";
  }
  const childPath = (n, k) => n.path ? n.path + "." + k : k;

  // The table shadow is an immutable, ordered tree of serialized cells. A cell
  // edit copies its path only. The sequence hash is independent of tree shape,
  // so a structural capture and a series of certified edits hash identically.
  const liveTables=new WeakMap(), editValues=new WeakMap(), spliceOps=new WeakMap(), tableValues=new WeakSet();
  const CELL_CHUNK=64, cellCount=node=>node?.count||0, cellHeight=node=>node?.height||0;
  const chunkOf=(raw,count)=>({raw,count,bytes:raw.length});
  function chunkRows(chunk) {
    if(chunk.rows)return chunk.rows;
    // Split only at array-level separators. Substrings retain the authored
    // bytes and share storage with their original chunk.
    const rows=[],raw=chunk.raw;
    let start=1,depth=0,quoted=false;
    for(let i=1;i<raw.length-1;i++){
      const c=raw[i];
      if(quoted){if(c==="\\")i++;else if(c==='"')quoted=false;}
      else if(c==='"')quoted=true;
      else if(c==="{" || c==="[")depth++;
      else if(c==="}" || c==="]")depth--;
      else if(c==="," && depth===0){rows.push(raw.slice(start,i));start=i+1;}
    }
    rows.push(raw.slice(start,-1));return chunk.rows=rows;
  }
  function chunkFromRows(rows) {
    return {rows,count:rows.length,bytes:rows.reduce((sum,row)=>sum+row.length+8,0)};
  }
  const chunkText=chunk=>chunk.raw ?? "["+chunk.rows.join(",")+"]";
  function cellNode(chunk,left,right) {
    return {chunk,left,right,count:chunk.count+cellCount(left)+cellCount(right),height:1+Math.max(cellHeight(left),cellHeight(right)),
      bytes:96+chunk.bytes+(left?.bytes||0)+(right?.bytes||0)};
  }
  const zeroDigest={a:0,b:0,ap:1,bp:1};
  const appendDigest=(left,right)=>({
    a:(Math.imul(left.a,right.ap)+right.a)|0,b:(Math.imul(left.b,right.bp)+right.b)|0,
    ap:Math.imul(left.ap,right.ap),bp:Math.imul(left.bp,right.bp)
  });
  function digestChunk(chunk) {
    if(chunk.digest)return chunk.digest;
    const raw=chunkText(chunk);
    let {a,b,ap,bp}=zeroDigest;
    // Treat the closing bracket as a comma so chunk boundaries are invisible
    // to the sequence digest, including after split, clear, and reinsertion.
    for(let i=1;i<raw.length;i++){
      const code=i===raw.length-1?44:raw.charCodeAt(i);
      a=(Math.imul(a,16777619)+code)|0;b=(Math.imul(b,0x5bd1e995)+code)|0;
      ap=Math.imul(ap,16777619);bp=Math.imul(bp,0x5bd1e995);
    }
    return chunk.digest={a,b,ap,bp};
  }
  function digestCells(node) {
    if(!node)return zeroDigest;
    return node.digest??=appendDigest(appendDigest(digestCells(node.left),digestChunk(node.chunk)),digestCells(node.right));
  }
  function turnLeft(n) {
    const p=n.right;
    return cellNode(p.chunk,cellNode(n.chunk,n.left,p.left),p.right);
  }
  function turnRight(n) {
    const p=n.left;
    return cellNode(p.chunk,p.left,cellNode(n.chunk,p.right,n.right));
  }
  function balanceCells(chunk,left,right) {
    const height=cellHeight(left)-cellHeight(right);
    if(height>1){
      if(cellHeight(left.right)>cellHeight(left.left))left=turnLeft(left);
      return turnRight(cellNode(chunk,left,right));
    }
    if(height< -1){
      if(cellHeight(right.left)>cellHeight(right.right))right=turnRight(right);
      return turnLeft(cellNode(chunk,left,right));
    }
    return cellNode(chunk,left,right);
  }
  function prependChunk(node,chunk) {
    return node ? balanceCells(node.chunk,prependChunk(node.left,chunk),node.right):cellNode(chunk,null,null);
  }
  function removeFirstChunk(node) {
    if(!node.left)return node.right;
    return balanceCells(node.chunk,removeFirstChunk(node.left),node.right);
  }
  function setCell(node,offset,before,after) {
    if(!node)return !before && offset===0 && after?cellNode(chunkFromRows([after]),null,null):undefined;
    const start=cellCount(node.left),end=start+node.chunk.count;
    if(offset<start){
      const left=setCell(node.left,offset,before,after);
      return left===undefined?undefined:balanceCells(node.chunk,left,node.right);
    }
    if(offset>end || offset===end && before){
      const right=setCell(node.right,offset-end,before,after);
      return right===undefined?undefined:balanceCells(node.chunk,node.left,right);
    }
    const rows=chunkRows(node.chunk).slice(),within=offset-start;
    if(before && rows[within]!==before)return undefined;
    rows.splice(within,before?1:0,...(after?[after]:[]));
    if(rows.length>CELL_CHUNK){
      const split=rows.splice(CELL_CHUNK>>1);
      return balanceCells(chunkFromRows(rows),node.left,prependChunk(node.right,chunkFromRows(split)));
    }
    if(rows.length)return cellNode(chunkFromRows(rows),node.left,node.right);
    if(!node.left || !node.right)return node.left||node.right;
    let next=node.right;
    while(next.left)next=next.left;
    return balanceCells(next.chunk,node.left,removeFirstChunk(node.right));
  }
  function buildCells(chunks,from=0,to=chunks.length) {
    if(from===to)return null;
    const mid=(from+to)>>1;
    return cellNode(chunks[mid],buildCells(chunks,from,mid),buildCells(chunks,mid+1,to));
  }
  function* cellChunks(node) {
    const stack=[];
    while(node || stack.length){
      while(node){stack.push(node);node=node.left;}
      node=stack.pop();yield node.chunk;node=node.right;
    }
  }
  function tableState(item) {
    const w=item?.widget,s=w?.state;
    return item?.kind==="textframe" && w?.type==="table" && s?.tableVersion===1 && Array.isArray(s.cells) &&
      !item.toJSON && !w.toJSON && !s.toJSON && !s.cells.toJSON ? s : null;
  }
  const itemFrame=item=>js({...item,widget:{...item.widget,state:null}});
  function tableHole(shell) {
    const key='"cells":', marker=key+"null",start=shell.indexOf(marker);
    return start>=0 && start===shell.lastIndexOf(marker)?[shell.slice(0,start+key.length),shell.slice(start+marker.length)]:null;
  }
  function tableValue(id,shell,frame,cells,shellDigest={hole:tableHole(shell)}) {
    let hash;
    const value={table:true,id,shell,frame,cells,shellDigest,version:{},bytes:shell.length+frame.length+(cells?.bytes||0),
      get hash(){
        if(hash===undefined){
          const d=digestCells(cells);
          hash=mix(shellDigest.hash??=hstr(shell),mix(cellCount(cells),pack(d.a,d.b)));
        }
        return hash;
      }};
    tableValues.add(value);return value;
  }
  function captureTable(item,state,was) {
    const frame=itemFrame(item),shell=js({...item,widget:{...item.widget,state:{...state,cells:null}}});
    const chunks=[];
    if(was?.table && state.cells.length===cellCount(was.cells)){
      let at=0,same=true;
      for(const prior of cellChunks(was.cells)){
        const raw=js(state.cells.slice(at,at+prior.count)),equal=raw===chunkText(prior);
        chunks.push(equal?prior:chunkOf(raw,prior.count));at+=prior.count;same&&=equal;
      }
      if(same){
        const value=shell===was.shell?was:tableValue(item.id,shell,frame,was.cells);
        liveTables.set(item,{state,value});return value;
      }
    }else for(let at=0;at<state.cells.length;at+=CELL_CHUNK){
      const rows=state.cells.slice(at,at+CELL_CHUNK);
      chunks.push(chunkOf(js(rows),rows.length));
    }
    const value=tableValue(item.id,shell,frame,buildCells(chunks));
    liveTables.set(item,{state,value});return value;
  }
  const cellArrayJSON=value=>"["+Array.from(cellChunks(value.cells),chunk=>chunkText(chunk).slice(1,-1)).join(",")+"]";
  function tableObject(value) {
    return JSON.parse(snapshotJSON(value));
  }
  function snapshotJSON(value) {
    if(!value?.table)return value;
    vs.tableSnapshots++;
    const hole=value.shellDigest.hole;
    if(hole)return hole[0]+cellArrayJSON(value)+hole[1];
    const item=JSON.parse(value.shell);
    item.widget.state.cells=JSON.parse(cellArrayJSON(value));
    return js(item);
  }
  class SnapEdit {
    constructor(node, ref, before, after, tableEdit) {
      this.t = "e"; this.node = node; this.ref = ref;
      if (tableEdit) this.tableEdit = tableEdit;
      editValues.set(this, {before, after, bText: undefined, aText: undefined});
    }
    get before() { const v = editValues.get(this); return v.bText ??= isSnap(v.before) ? snapToJSON(v.before) : v.before; }
    get after() { const v = editValues.get(this); return v.aText ??= isSnap(v.after) ? snapToJSON(v.after) : v.after; }
  }
  /** @returns {{t:string,node:any,ref:any,before?:any,after?:any,tableEdit?:any,cellOffset?:number,peer?:boolean}} */
  function elementEdit(n,ref,before,after,tableEdit,offset) {
    if (!before?.table && !after?.table) {
      if (isSnap(before) || isSnap(after)) return /** @type {any} */ (new SnapEdit(n, ref, before, after, tableEdit));
      return {t:"e",node:n,ref,...(tableEdit&&{tableEdit}),before,after};
    }
    /** @type {{t:string,node:any,ref:any,before?:any,after?:any,tableEdit?:any,cellOffset?:number,peer?:boolean}} */
    const r={t:"e",node:n,ref,...(tableEdit&&{tableEdit})};
    if(offset!==undefined)r.cellOffset=offset;
    editValues.set(r,{before,after});
    return Object.defineProperties(r,{
      before:{enumerable:true,get:()=>snapshotJSON(before)},after:{enumerable:true,get:()=>snapshotJSON(after)}
    });
  }
  const valuesOf=r=>editValues.get(r)||r;
  const opsOf = r => spliceOps.get(r) || r;
  const materializeOps = ops => ops.map(op => isSnap(op[2]) ? [op[0], op[1], snapToJSON(op[2]), op[3]] : op);
  class SnapSplice {
    constructor(node, removed, inserted) {
      this.t = "s"; this.node = node;
      spliceOps.set(this, {removed, inserted, remOut: null, insOut: null});
    }
    get removed() { const v = spliceOps.get(this); return v.remOut ??= materializeOps(v.removed); }
    set removed(next) {
      const v = spliceOps.get(this);
      if (v.remOut) { const m = new Map(); for (let i = 0; i < v.remOut.length; i++) m.set(v.remOut[i], v.removed[i]); v.removed = next.map(op => m.get(op) || op); }
      else v.removed = next;
      v.remOut = null;
    }
    get inserted() { const v = spliceOps.get(this); return v.insOut ??= materializeOps(v.inserted); }
    set inserted(next) {
      const v = spliceOps.get(this);
      if (v.insOut) { const m = new Map(); for (let i = 0; i < v.insOut.length; i++) m.set(v.insOut[i], v.inserted[i]); v.inserted = next.map(op => m.get(op) || op); }
      else v.inserted = next;
      v.insOut = null;
    }
  }
  /** @returns {{t:string,node:any,removed:any[],inserted:any[],peer?:boolean}} */
  function spliceRecord(node, removed, inserted) {
    if (removed.some(op => isSnap(op[2])) || inserted.some(op => isSnap(op[2]))) return /** @type {any} */ (new SnapSplice(node, removed, inserted));
    return {t: "s", node, removed, inserted};
  }
  function captureCell(n,item,was,proof) {
    if(!proof || !was?.table)return null;
    const state=tableState(item),known=liveTables.get(item);
    if(!state || known?.value!==was || known.state!==proof.prior || proof.next!==state || itemFrame(item)!==was.frame)return null;
    const change=host.tables?.()?.cellTransition(proof.prior,state);
    if(!change)return null;
    const {before,after,offset}=change,old=before?js(before):null,next=after?js(after):null;
    if(!before && offset!==cellCount(was.cells))return null;
    const cells=setCell(was.cells,offset,old,next);
    if(cells===undefined)return null;
    const value=tableValue(was.id,was.shell,was.frame,cells,was.shellDigest);
    liveTables.set(item,{state,value});vs.tableCells++;
    return elementEdit(n,item,was,value,{id:item.id,before:old,after:next},offset);
  }
  // Transient schematic routes follow their existing undo records. Serialized item
  // values and their hashes still describe only the authored document.
  const wireShadow = new WeakMap(), wireEdits = new WeakMap(), wireSplices = new WeakMap();
  const isWire = (node, item) => node.doc && node.path === "items" && item?.kind === "wire";
  function captureWire(item) {
    const state = host.wireStretch?.(item);
    if (state) wireShadow.set(item, state); else wireShadow.delete(item);
    return state;
  }
  function playWire(item, state) {
    host.restoreWireStretch?.(item, state);
    if (state) wireShadow.set(item, state); else wireShadow.delete(item);
  }
  function captureElementEdit(node, item, before, after, hint) {
    const record = elementEdit(node, item, before, after, hint);
    if (isWire(node, item)) {
      const old = wireShadow.get(item), next = captureWire(item);
      if (old || next) wireEdits.set(record, [old, next]);
    }
    return record;
  }
  const stretchSize = state => state ? 64 + 48 * (state.base.length + state.path.length) : 0;
  // old: a node this one replaces, whose equal strings are reused (shared, not copied).
  function build(v, t, depth, path, doc, old) {
    const n = {t, ref: v, depth, path, doc};
    if (t === "o") {
      if (depth === 1 && path === "") n.doc = n;
      n.kids = new Map();
      for (const k of Object.keys(v)) {
        const x = v[k];
        if (skip(x) || depth === 0 && UNTRACKED.has(k)) continue;
        const s = shape(x, depth, k), was = old?.t === "o" ? old.kids.get(k) : undefined;
        if (s) { const c = build(x, s, s === "o" ? depth + 1 : depth, childPath(n, k), n.doc, typeof was === "object" ? was : null); n.kids.set(k, c); }
        else { let j = js(x); if (j === was) j = was; n.kids.set(k, j); }
      }
      return n;
    }
    n.refs = v.slice(); n.vals = new Array(v.length); n.sh = t === "a" && /(^|\.)pours$/.test(path);
    if (t === "a") n.hs = new Array(v.length);
    const oldAt = old && old.t === t ? new Map() : null;
    if (oldAt) for (let i = 0; i < old.refs.length; i++) if (isObj(old.refs[i])) oldAt.set(old.refs[i], old.vals[i]);
    for (let i = 0; i < v.length; i++) {
      const e = v[i], val = element(n, e, oldAt?.get(e)); n.vals[i] = val;
      if (isWire(n, e)) captureWire(e);
    }
    return n;
  }
  function element(n, e, was) {
    if (n.t === "l" && plain(e)) return build(e, "o", 1, "", null, typeof was === "object" ? was : null);
    if (n.sh && plain(e)) return was?.sh && sameShallow(e, was) ? was : shallowOf(e);
    const state=n.doc && n.path==="items" && tableState(e);
    if(state)return captureTable(e,state,was);
    if (n.doc || n.path === "library") {
      if (isSnap(was) && sameSnap(e, was)) { if (isWire(n, e) && wireShadow.has(e)) captureWire(e); return was; }
      const sn = captureSnap(e);
      if (sn) {
        if ((isSnap(was) && sameSnaps(sn, was)) || (typeof was === "string" && snapToJSON(sn) === was)) { if (isWire(n, e) && wireShadow.has(e)) captureWire(e); return was; }
        return sn;
      }
    }
    let j = js(e);
    if (j === was) { if (isWire(n, e) && wireShadow.has(e)) captureWire(e); return was; }
    // The recovery draft's cache may already hold this item's text (it read the board first): the shadow
    // keeps that string instead of an equal copy.
    if (n.doc && n.path === "items") { const s = WaffleKernelHost.get("saveCache")?.textOf?.(e); if (s === j) j = s; }
    return j;
  }

  // ---- sync: live project -> records ------------------------------------------------------------------
  // In a declared sync (only), is this field of a container named by the edit, or does a named field lie under it?
  function named(n, k, under) {
    const f = only.rest || only.fields.get(n.doc ? n.doc.ref : null);
    if (!f) return false;
    // Every field of the owner: all but a document's items, and the project's documents and library.
    if (f === true) return !under && (n.doc ? n.doc === n && k !== "items" : n === root && k !== "documents" && k !== "library");
    const path = childPath(n, k);
    if (!under) return f.has(path);
    for (const x of f) if (x.length > path.length && x.startsWith(path) && x[path.length] === ".") return true;
    return false;
  }
  // A declared sync visits what the edit declared and nothing else: the items it names in the
  // documents it names, the library when it says so, and the fields it names. On the way there it
  // also sees, at no cost per object, a list that was replaced or changed length, a container that
  // was replaced, a key that came or went and a plain value that changed.
  function visitO(n, out) {
    const o = n.ref;
    if (only && !only.rest && n.doc === n && !only.docs.has(o)) return;   // a document the edit does not name
    if (n.depth === 0) { const now = anchorsOf(n); anchoring = n.anchors !== undefined || now ? [n.anchors ?? null, now] : null; n.anchors = now; }
    let seen = 0, added = 0;
    const order = [];
    for (const k of Object.keys(o)) {
      const x = o[k];
      if (skip(x) || untracked(n, k)) continue;
      order.push(k);
      const kid = n.kids.get(k), s = shape(x, n.depth, k);
      if (kid !== undefined) seen++;
      if (s && typeof kid === "object" && kid.t === s) {
        let fresh = false;
        if (kid.ref !== x) {
          if (s === "o") { gone(n, k, kid, out); setKid(n, k, build(x, s, n.depth + 1, childPath(n, k), n.doc, kid), out, kid); continue; }
          kid.ref = x; kid.moved = fresh = true;   // a new array object: compared element by element below
        }
        if (only) {
          if (named(n, k)) { const keep = only; only = null; try { visit(kid, out); } finally { only = keep; } continue; }
          const reached = only.rest || fresh || s === "l" || (s === "a" ? x.length !== kid.refs.length || n.doc === n && k === "items" || n === root && k === "library" && only.library : named(n, k, true));
          if (!reached) continue;
        }
        visit(kid, out);
        continue;
      }
      if (typeof kid === "object") gone(n, k, kid, out);
      if (s) { added += setKid(n, k, build(x, s, s === "o" ? n.depth + 1 : n.depth, childPath(n, k), n.doc, null), out, kid); continue; }
      if (only && x !== null && typeof x === "object" && kid !== undefined && !named(n, k)) continue;
      if (kid !== undefined && (x === null || typeof x !== "object") && samePrimJSON(x, kid)) continue;
      const j = js(x);
      if (j !== kid) added += setKid(n, k, j, out, kid);
    }
    if (seen + added !== n.kids.size) {
      const live = new Set(Object.keys(o).filter(k => !skip(o[k]) && !untracked(n, k)));
      for (const k of [...n.kids.keys()]) if (!live.has(k)) { const was = n.kids.get(k); if (typeof was === "object") gone(n, k, was, out); setKid(n, k, undefined, out, was); }
    }
    keyOrder(n, order, out);
  }
  // The container's keys in another order with none coming or going (an edit that took keys out and put
  // them back): recorded as a key record that changes no value (before and after the same) with both
  // orders, so undo and redo put the keys back in order. It costs the container's keys, which the visit
  // reads anyway, and not what the container holds.
  function keyOrder(n, order, out) {
    if (order.length !== n.kids.size) return;
    let i = 0, at = -1;
    for (const k of n.kids.keys()) { if (k !== order[i]) { at = i; break; } i++; }
    if (at < 0) return;
    const kb = [...n.kids.keys()], key = order[at], val = n.kids.get(key), kids = new Map();
    for (const k of order) kids.set(k, n.kids.get(k));
    n.kids = kids; unkey(n);
    out.push({t: "k", node: n, key, before: val, after: val, kb, ka: order, ...(n.depth === 0 && anchoring ? {anchors: anchoring} : {})});
  }
  // A container (or list) that leaves its place: undo puts the same object back, so what the edit did
  // to it before letting it go is recorded first (in the scope the edit declared; all of it when the
  // edit named the key), and undo then reverts that too.
  function gone(n, k, kid, out) {
    if (only && named(n, k)) { const keep = only; only = null; try { visit(kid, out); } finally { only = keep; } }
    else visit(kid, out);
  }
  // A container key set, replaced or deleted. When a key appears or goes, both key orders are
  // kept (the shadow's order mirrors the live object's) so undo and redo restore it exactly.
  function setKid(n, k, val, out, was) {
    const kb = was === undefined || val === undefined ? [...n.kids.keys()] : null;
    if (val === undefined) n.kids.delete(k); else n.kids.set(k, val);
    unkey(n);
    out.push({t: "k", node: n, key: k, before: was, after: val, kb, ka: kb ? [...n.kids.keys()] : null, ...(n.depth === 0 && anchoring ? {anchors: anchoring} : {})});
    return was === undefined ? 1 : 0;
  }
  function visitA(n, out) {
    const v = n.ref;
    if (only && n.doc && n.path === "items") return scoped(n, out);
    if (only && !only.rest && !n.doc && n.path === "library" && only.library instanceof Set) return scoped(n, out, only.library);
    n.moved = false;
    let same = v.length === n.refs.length;
    if (same) for (let i = 0; i < v.length; i++) if (v[i] !== n.refs[i]) { same = false; break; }
    if (!same) structure(n, out);
    const R = n.refs, V = n.vals;
    if (n.t === "l") { for (let i = 0; i < R.length; i++) if (typeof V[i] === "object") visitO(V[i], out); else contentAt(n, i, out); return; }
    if (only && !n.doc && n.path === "library") { if (!only.library) return; vs.library++; vs.defs += R.length; }
    for (let i = 0; i < R.length; i++) {
      const e = R[i];
      if (e === null || typeof e !== "object") continue;
      const cur = V[i];
      if (n.sh && cur?.sh) { if (!sameShallow(e, cur)) { const v = shallowOf(e); out.push({t: "e", node: n, ref: e, before: cur, after: v}); V[i] = v; leaf(n, i); } continue; }
      if (isSnap(cur) && sameSnap(e, cur)) { if (isWire(n, e) && wireShadow.has(e)) captureWire(e); continue; }
      const j = element(n, e, cur);
      if (j !== cur) { out.push(captureElementEdit(n, e, cur, j)); V[i] = j; leaf(n, i); }
    }
  }
  // Where the shadow has an object (or the object with an id): its index in n.refs, or -1.
  function place(n, h) {
    let at = n.at;
    const R = n.refs;
    if (!at) {
      at = n.at = new Map(); n.drift = 0; n.twins = null;
      for (let i = R.length - 1; i >= 0; i--) if (isObj(R[i])) {
        at.set(R[i], i);
        if (typeof R[i].id === "string") { if (at.has(R[i].id)) (n.twins ??= new Set()).add(R[i].id); at.set(R[i].id, i); }
      }
    }
    const i = at.get(h);
    if (i === undefined) return -1;
    const is = j => { const e = R[j]; return e === h || typeof h === "string" && isObj(e) && e.id === h; };
    if (is(i)) return i;
    for (let d = 1; d <= n.drift; d++) {
      if (i - d >= 0 && is(i - d)) { at.set(h, i - d); return i - d; }
      if (i + d < R.length && is(i + d)) { at.set(h, i + d); return i + d; }
    }
    at.delete(h);
    return -1;
  }
  // Where a document's list holds an object (or the object with an id), by the places the journal keeps:
  // its index in doc.items, or -1 when the journal cannot say (a list it does not hold, an id two objects
  // bear or have borne since the places were read, an object it has not recorded or that the list now
  // holds elsewhere). It costs
  // the objects that came or went since the places were last read.
  function placeOf(doc, item) {
    const docs = root?.kids.get("documents"), k = docs?.t === "l" ? docs.refs.indexOf(doc) : -1, n = k >= 0 ? docs.vals[k]?.kids?.get("items") : null;
    if (n?.t !== "a" || n.ref !== doc.items || !(isObj(item) || typeof item === "string")) return -1;
    const i = place(n, item);
    if (i < 0 || n.twins?.has(isObj(item) ? item.id : item)) return -1;
    const e = doc.items[i];
    return e === item || typeof item === "string" && isObj(e) && e.id === item ? i : -1;
  }
  // The objects of a list that the shadow holds locked (Waffle.locks): found once, in the warm-up or by the
  // first edit, then followed by leaf() and reshape().
  // (A lock written inside another field only makes an object looked at.)
  function holdLock(n, i) {
    const v = n.vals[i], held = isSnap(v) ? snapIsLocked(v) : typeof v === "string" ? v.includes('"locked":true') : !!v?.table && v.shell.includes('"locked":true');
    if (held) n.locked.add(n.refs[i]); else n.locked.delete(n.refs[i]);
  }
  function lockedOf(n) {
    if (!n.locked) { n.locked = new Set(); for (let i = 0; i < n.vals.length; i++) holdLock(n, i); }
    return n.locked;
  }
  function sameLockedTable(e, was) {
    const ts = tableState(e);
    if (!ts || ts.cells.length !== cellCount(was.cells)) return false;
    if (js({...e, widget: {...e.widget, state: {...ts, cells: null}}}) !== was.shell) return false;
    let at = 0;
    for (const prior of cellChunks(was.cells)) {
      if (js(ts.cells.slice(at, at + prior.count)) !== chunkText(prior)) return false;
      at += prior.count;
    }
    return true;
  }
  // What an edit, asked before it is recorded, did to locked objects: [{before, after}], after null for one that left
  // its document. Walks every locked object in live documents (matching documents by id if replaced by a copy; a whole
  // document deleted is the document's removal, matching Waffle.locks.changes). Nothing is locked: it reads nothing.
  function lockedChanges() {
    const L = root?.kids.get("documents"), out = [];
    if (L?.t !== "l") return out;
    const liveList = root.ref?.documents || [], liveSet = new Set(liveList);
    let liveById = null;
    for (const d of L.vals) {
      const n = d?.kids?.get("items"), doc = d?.ref;
      if (n?.t !== "a") continue;
      const locked = lockedOf(n);
      if (!locked.size) continue;
      const liveDoc = liveSet.has(doc) ? doc : (doc?.id != null ? (liveById ??= new Map(liveList.filter(x => x?.id != null).map(x => [x.id, x]))).get(doc.id) : null);
      if (!liveDoc) continue;
      const items = liveDoc.items || [];
      let here = null, byId = null;
      for (const e of locked) {
        const idx = place(n, e);
        const was = n.vals[idx];
        const present = items[idx] === e || (here ??= new Set(items)).has(e);
        if (present && (isSnap(was) ? sameSnap(e, was) : was.table ? sameLockedTable(e, was) : js(e) === was)) continue;
        const before = parse(was);
        if (!present && !byId) {
          byId = new Map();
          for (const it of items) if (it?.id != null) byId.set(it.id, it);
        }
        out.push({before, after: present ? e : (before?.id != null ? byId.get(before.id) ?? null : null)});
      }
    }
    return out;
  }
  const NONE = new Set();
  // A declared sync of a document's items: the content of the items the edit names, in list order.
  // The list's structure is compared only when it was replaced, changed length, or does not hold
  // a named item where the shadow has it (an item the edit added, removed or put in place of another).
  // named: the elements named (the library's definitions); by default the items the edit names in n's document.
  function scoped(n, out, named) {
    const s = named || only.docs.get(n.doc.ref) || NONE, v = n.ref, cells = n.doc ? only.tableCells.get(n.doc.ref) : null;
    const ordered = named ? only.libraryOrder : !!only.orders?.has(n.doc.ref);
    let moved = n.moved || v.length !== n.refs.length;
    n.moved = false;
    if (only.rest) {
      // The edit did not say what it changed: the list is compared element by element, by identity.
      if (!moved) for (let i = 0; i < v.length; i++) if (v[i] !== n.refs[i]) { moved = true; break; }
      if (moved) structure(n, out);
    } else {
      if (!moved) for (const h of s) { const i = place(n, h); if (i < 0 || v[i] !== n.refs[i]) { moved = true; break; } }
      if (moved) { vs.structure++; structure(n, out, s, ordered); }
    }
    if (!s.size) return;
    const R = n.refs, V = n.vals, at = new Set();
    for (const changed of s) {
      const index = place(n, changed);
      if (index >= 0) at.add(index);
    }
    if (named) vs.defs += at.size;
    for (const i of [...at].sort((a,b) => a-b)) {
      const e=R[i],before=V[i],record=cells?captureCell(n,e,before,cells.get(e.id)):null;
      const after=record?valuesOf(record).after:element(n,e,before);
      if(after!==before){
        out.push(record??captureElementEdit(n,e,before,after,tableCellHint(e)));
        V[i]=after;leaf(n,i);
      }
    }
  }
  function tableCellHint(item) {
    const tables = host.tables?.();
    if (!tables?.isItem(item)) return null;
    const change = tables.recentCellEdit?.(item.widget.state);
    return change ? {id:item.id, before:change.before?js(change.before):null, after:change.after?js(change.after):null} : null;
  }
  function exactTableCellEdit(record) {
    const {tableEdit,cellOffset}=record;
    if (!tableEdit) return false;
    if(cellOffset!==undefined)return true;
    const {before,after}=record;
    // Verify that the serialized owner differs only at the reported sparse cell.
    const {before:oldCell,after:newCell}=tableEdit;
    if(!oldCell || !newCell){
      const cell=oldCell||newCell, larger=oldCell?before:after, smaller=oldCell?after:before;
      const at=larger.indexOf(cell);
      if(at<1 || larger.indexOf(cell,at+1)>=0)return false;
      let start=at,end=at+cell.length;
      if(larger[start-1]===",")start--;
      else if(larger[end]===",")end++;
      else if(larger[start-1]!=="[" || larger[end]!=="]")return false;
      return smaller===larger.slice(0,start)+larger.slice(end);
    }
    const at = after.indexOf(newCell);
    return at >= 0 && after.indexOf(newCell, at + 1) < 0 && before.startsWith(oldCell, at) &&
      before.slice(0, at) === after.slice(0, at) && before.slice(at + oldCell.length) === after.slice(at + newCell.length);
  }
  function tableCellEdit(record, dir = 1) {
    if (!exactTableCellEdit(record)) return null;
    const {id, before, after} = record.tableEdit;
    return {id, before:JSON.parse(dir > 0 ? before : after), after:JSON.parse(dir > 0 ? after : before)};
  }
  function tableItemSnapshot(record,dir) {
    const values=editValues.get(record);
    const value=values?(dir>0?values.after:values.before):record;
    return tableValues.has(value)?{id:value.id,tableJSON:()=>snapshotJSON(value)}:null;
  }
  function contentAt(n, i, out) {
    const e = n.refs[i];
    if (!isObj(e)) return;
    const j = js(e);
    if (j !== n.vals[i]) { out.push(elementEdit(n,e,n.vals[i],j)); n.vals[i] = j; leaf(n, i); }
  }
  // Identity diff of an array against its shadow: removals and insertions, in order.
  // What a declared edit did to a list's structure, read from the items it names: named items
  // that left, and items appended at the end. null when the list does not bear that out (an item
  // put in the middle, a reorder, an item that left without being named): structure() then compares
  // the whole list.
  function declaredStructure(n, named, v = n.ref) {
    const R = n.refs, N = R.length, M = v.length, at = [], fresh = [];
    for (const h of named) { const i = place(n, h); if (i >= 0) at.push(i); else if (isObj(h)) fresh.push(h); }
    at.sort((a, b) => a - b);
    const removed = [], inserted = [];
    let last = -1;
    for (const i of at) {
      if (i === last) continue;
      last = i;
      const j = i - removed.length;
      if (j < M && v[j] === R[i]) continue;
      // The items around one that left are where the list without it has them.
      if (i > removed.length && (removed.at(-1)?.[0] !== i - 1) && v[j - 1] !== R[i - 1]) return null;
      removed.push([i, R[i], n.vals[i], R[i - 1]]);
    }
    const kept = N - removed.length;
    if (kept > M) return null;
    if (kept && removed.at(-1)?.[0] !== N - 1 && v[kept - 1] !== R[N - 1]) return null;
    for (let j = kept; j < M; j++) {
      if (isObj(v[j]) && place(n, v[j]) >= 0) return null;
      inserted.push([j, v[j], null, v[j - 1]]);
    }
    // A named object the shadow does not hold is one the edit added. One that is not among those found
    // at the end took the place of an object the edit did not name: the list is compared in full.
    if (fresh.length) {
      const tail = new Set();
      for (const op of inserted) tail.add(op[1]);
      for (const h of fresh) if (!tail.has(h)) return null;
    }
    return {removed, inserted};
  }
  // What an edit did to a document's list, asked before the edit is recorded, from the items it names
  // (settle in board-edit.js reads it to know which named objects have left the board). [[object, here,
  // fresh]]: every named object the list had or gained, whether it is there now, and whether the edit
  // added it. null: the journal cannot say from the names alone.
  function declaredItems(doc, named) {
    const L = root?.kids.get("documents"), d = L?.t === "l" ? L.vals[L.refs.indexOf(doc)] : null, n = d?.kids?.get("items");
    if (!n || n.t !== "a" || !Array.isArray(doc.items)) return null;
    const told = declaredStructure(n, named, doc.items);
    if (!told) return null;
    const gone = new Set(told.removed.map(r => r[1])), seen = new Set(), items = [];
    for (const h of named) {
      const i = place(n, h), e = i >= 0 ? n.refs[i] : null;
      if (e && !seen.has(e)) { seen.add(e); items.push([e, !gone.has(e), false]); }
    }
    for (const r of told.inserted) if (isObj(r[1])) items.push([r[1], true, true]);
    return {items};
  }
  // A declared reorder: the named objects hold the places they held among them, in another order, and the
  // list's length is the same. The places that changed are recorded as left and taken again (one record
  // of the positions that changed). null when the list does not bear that out.
  function declaredOrder(n, named) {
    const R = n.refs, v = n.ref;
    if (v.length !== R.length) return null;
    const at = [], held = new Set();
    for (const h of named) { const i = place(n, h); if (i >= 0 && !held.has(R[i])) { at.push(i); held.add(R[i]); } }
    at.sort((a, b) => a - b);
    const removed = [], inserted = [], seen = new Set();
    for (const i of at) {
      const e = v[i];
      // An object the edit did not name took the place of one it named, or one came twice.
      if (!held.has(e) || seen.has(e)) return null;
      seen.add(e);
      if (e !== R[i]) { removed.push([i, R[i], n.vals[i], R[i - 1]]); inserted.push([i, e, null, v[i - 1]]); }
    }
    return {removed, inserted};
  }
  // ordered: the edit said the named objects were put in another order (order: true).
  function structure(n, out, named, ordered) {
    const R = n.refs, v = n.ref, N = R.length, M = v.length;
    const told = named && (declaredStructure(n, named) || ordered && declaredOrder(n, named));
    if (told) { vs.told++; if (told.removed.length || told.inserted.length) splice(n, out, told.removed, told.inserted); return; }
    let p = 0, s = 0;
    while (p < N && p < M && v[p] === R[p]) p++;
    while (s < N - p && s < M - p && v[M - 1 - s] === R[N - 1 - s]) s++;
    let removed = [], inserted = [], ok = true;
    if (p + s < N && p + s < M) {
      const at = new Map();
      for (let i = p; i < N - s && ok; i++) { const e = R[i]; if (!isObj(e) || at.has(e)) ok = false; else at.set(e, i); }
      if (ok) {
        let last = -1;
        for (let j = p; j < M - s; j++) {
          const e = v[j], i = isObj(e) ? at.get(e) : undefined;
          if (i === undefined) inserted.push([j, e, null, v[j - 1]]);
          else if (i < last) { ok = false; break; }
          else { last = i; at.delete(e); }
        }
        if (ok) { for (const i of at.values()) removed.push([i, R[i], n.vals[i], R[i - 1]]); removed.sort((a, b) => a[0] - b[0]); }
      }
      if (!ok) { removed = []; inserted = []; }
    }
    if (!ok || p + s >= N || p + s >= M) {
      for (let i = p; i < N - s; i++) removed.push([i, R[i], n.vals[i], R[i - 1]]);
      for (let j = p; j < M - s; j++) inserted.push([j, v[j], null, v[j - 1]]);
    }
    splice(n, out, removed, inserted);
  }
  // Records elements that left and came (removed by old index, inserted by new index, both ascending).
  function splice(n, out, removed, inserted) {
    // Containers that leave a list (documents) are put back as the same objects by undo: their own
    // changes are recorded first, as for a container that leaves a key (gone).
    if (n.t === "l") for (const op of removed) if (typeof op[2] === "object") visit(op[2], out);
    for (const op of inserted) {
      // (A document that only moved keeps its node: the records of earlier steps are on it.)
      op[2] = n.t === "l" && removed.find(r => r[1] === op[1])?.[2] || element(n, op[1], n.t === "l" && removed.find(r => r[1]?.id === op[1]?.id)?.[2]);
      const state = isWire(n, op[1]) && captureWire(op[1]);
      if (state) wireSplices.set(op, state);
    }
    for (const op of removed) {
      const state = isWire(n, op[1]) && wireShadow.get(op[1]);
      if (state) wireSplices.set(op, state);
    }
    edit(n.refs, removed, inserted, 1); edit(n.vals, removed, inserted, 2); reshape(n, removed, inserted);
    out.push(spliceRecord(n, removed, inserted));
  }
  const visit = (n, out) => n.t === "o" ? visitO(n, out) : visitA(n, out);
  // Removes then inserts (removed by old index, inserted by new index, both ascending). pick: the part of each op that
  // enters arr (4: none, the place is left undefined).
  function edit(arr, removed, inserted, pick) {
    // Elements taken out and others put in the same places (a reorder): set in place, not spliced.
    if (removed.length === inserted.length && removed.every((op, i) => op[0] === inserted[i][0])) { for (const op of inserted) arr[op[0]] = op[pick]; return; }
    if (removed.length + inserted.length <= SPLICE_MAX) {
      for (let r = removed.length - 1; r >= 0; r--) arr.splice(removed[r][0], 1);
      for (const op of inserted) arr.splice(op[0], 0, op[pick]);
      return;
    }
    const kept = [];
    for (let i = 0, r = 0; i < arr.length; i++) { if (r < removed.length && removed[r][0] === i) { r++; continue; } kept.push(arr[i]); }
    const total = kept.length + inserted.length;
    arr.length = total;
    for (let j = 0, a = 0, q = 0; j < total; j++) arr[j] = q < inserted.length && inserted[q][0] === j ? inserted[q++][pick] : kept[a++];
  }

  // Where the elements of a splice stand in a list an outside change spliced too (n.shared): one that goes is found
  // by identity, one that comes goes behind the element it stood behind, or behind the nearest one before that which
  // the outside change left. In any other list they are at the recorded places.
  const outsideLeft = new WeakMap();   // an element an outside change took out -> the element it stood behind
  function placed(n, list, rem, ins) {
    if (!n.shared) return [rem, ins];
    let map = rem.length + ins.length > SPLICE_MAX ? new Map(list.map((e, i) => [e, i])) : null;
    const find = e => map ? map.get(e) ?? -1 : list.indexOf(e), byPlace = (a, b) => a[0] - b[0];
    const move = (op, i, left) => { const to = [i, op[1], op[2], left], wire = wireSplices.get(op); if (wire) wireSplices.set(to, wire); return to; };
    rem = rem.map(op => { const i = find(op[1]); if (i < 0) throw Error("undo: an object is missing from its list"); return move(op, i, list[i - 1]); }).sort(byPlace);
    const kept = new Int32Array(list.length + 1);   // how many of the first i elements stay
    for (let i = 0, r = 0; i < list.length; i++) { const goes = rem[r]?.[0] === i; if (goes) r++; kept[i + 1] = kept[i] + (goes ? 0 : 1); }
    const runs = [];
    for (const op of ins) {
      if (runs.length && op[3] === runs.at(-1)[1].at(-1)[1]) { runs.at(-1)[1].push(op); continue; }
      let left = op[3], idx = left === undefined ? -1 : find(left);
      if (left !== undefined && idx < 0) {
        const seen = new Set();
        let hops = 0;
        while (left !== undefined && idx < 0) {
          if (seen.has(left)) { left = undefined; break; }
          seen.add(left);
          left = outsideLeft.get(left);
          if (++hops === 8 && !map) map = new Map(list.map((e, i) => [e, i]));
          idx = left === undefined ? -1 : find(left);
        }
      }
      runs.push([left === undefined ? 0 : kept[idx + 1], [op]]);
    }
    let came = 0;
    return [rem, runs.sort(byPlace).flatMap(([at, ops]) => ops.map(op => move(op, at + came++, op[3])))];
  }

  // project: the live project (the editor's), when it may differ from the shadow's. held: as in reconcile().
  function sync(project, held) {
    if (project) pending = project;
    if (!dirty && !scope && !owed && root && root.ref === (pending || root.ref)) return;
    snapCleanProto = checkCleanProto();
    const p = pending || root?.ref, sc = dirty ? null : scope, check = owed && !dirty;
    const clean = p && p === cleanFolder && !dirty && !scope;
    dirty = false; owed = false; scope = null; host.recording?.();
    if (!p) return;
    if (!root) {
      cleanFolder = null;
      root = build(p, "o", 0, "", null, null);
      uncompared = false;
      // A verified folder already started a fresh journal when the editor adopted it.
      // Capturing its unchanged state does not invalidate the cursor used by its first paint.
      if (!clean) gap();
      host.captured?.(true);
      return;
    }
    const out = [];
    if (root.ref !== p) {
      const next = build(p, "o", 0, "", null, root);
      out.push({t: "r", before: root, after: next});
      root = next; uncompared = false; host.captured?.(false);
    } else if (!sc && !check) { vs.full++; visitO(root, out); }
    else {
      if (sc) {
        vs.scoped++;
        only = sc;
        try { visitO(root, out); } finally { only = null; }
      }
      // Verification: a full comparison after the hinted one, and after an undo or redo (the replay left
      // the live project as the shadow holds it); anything it finds was not reported.
      if (check) vs.restored++;
      if (check || strict() && !held) unreported(out, sc ? "an edit changed objects it did not report" : "after an undo or redo, the project held a change no record made");
    }
    commit(out);
  }
  // Records what is waiting, what shared writers said since the last record included.
  function syncTold(project) {
    if (told.length) { addScope(told); told = []; }
    sync(project);
  }
  // Records whatever the live project holds that no hint named, so that a restore or an outside change starts from
  // what is there. At most once after an edit: repeated Undo compares nothing. True when it recorded something.
  function compareAll() {
    syncTold();
    if (!uncompared || !root) return false;
    const out = [];
    uncompared = false; vs.full++;
    unreported(out, "the project held a change no edit named");
    if (!out.length) return false;
    commit(out);
    return true;
  }
  // A full comparison that must find nothing: what it finds is recorded, counted and, with verification on, reported.
  function unreported(out, what) {
    const extra = [];
    visitO(root, extra);
    if (!extra.length) return;
    vs.missed += extra.length;
    if (!strict()) { for (const r of extra) out.push(r); return; }
    const where = extra.slice(0, 4).map(r => (r.node?.doc?.ref?.name ?? "") + ":" + (r.node?.path ?? "") + (r.t === "k" ? "." + r.key : r.ref?.id ? "#" + r.ref.id : "")).join(", ");
    out.push(...extra);
    if (strict() === "throw") { commit(out); throw Error("undo: " + what + " (" + extra.length + "): " + where); }
    G.console?.warn?.("undo: " + what + ": " + where);
  }
  let peerDepth = 0;
  // Collaboration patches enter the history mirror, but stay owned by their peer.
  function peerPatch(project, fn) {
    sync(project);
    peerDepth++;
    try { return fn(); } finally { try { sync(project); } finally { peerDepth--; } }
  }
  function commit(out) {
    if (!out.length) return;
    if (peerDepth) for (const r of out) r.peer = true;
    const previousLibrary = libraryVersion;
    host.weigh?.(out);
    for (const r of out) { journal(r, 1); replayNotify(r); }
    for (const r of out) log.push(r);
    host.recorded?.(out);
    out.length = 0;
    if (previousLibrary !== libraryVersion) for (const f of libraryListeners) {
      try { f(); } catch (e) { G.console?.error?.(e); }
    }
  }
  function weigh(r) {
    if (r.w) return r.w;
    let w = 48;
    coppersOf(r);   // (listed now: a container that came may lose copper before the next count, which waits for a frame)
    if (r.t === "e"){
      const {before,after}=valuesOf(r);
      w+= r.cellOffset!==undefined ? 160+144*cellHeight(after.cells)+8*CELL_CHUNK : held(before)+held(after);
      w+=r.tableEdit?size(r.tableEdit.before)+size(r.tableEdit.after):0;
      const stretch = wireEdits.get(r);
      if (stretch) w += stretchSize(stretch[0]) + stretchSize(stretch[1]);
    }
    else if (r.t === "k") w += r.before === r.after ? 16 * (r.kb.length + r.ka.length) : size(r.before) + size(r.after);
    else if (r.t === "s") {
      // A refill splices the new version of an island in for the old: its fields count here, its copper
      // with every other record's (copperHeld).
      // (A document that only moved keeps its node, which the project still holds: it costs its place.)
      const {removed, inserted} = opsOf(r);
      const left = r.node.t === "l" && new Set(removed.map(op => op[2])), moved = left && new Set(inserted.map(op => op[2]).filter(v => left.has(v)));
      for (const op of [...removed, ...inserted]) w += 24 + (moved && moved.has(op[2]) ? 0 : held(op[2])) + stretchSize(wireSplices.get(op));
    }
    else w += size(r.before);
    return r.w = w;
  }
  // The editor changed something: the owner records it when idle (waiting), or the next step does before it starts.
  // hint (optional): {doc, items, library?} or a list of them, what the change touched (see the top).
  // restored: the change() that follows an undo or redo. The replay left the shadow exact, so it has
  // nothing to record but what its hint names (the editor's own changes after the restore); with
  // verification on, the next sync compares the whole project and must find nothing.
  function touch(project, hint, restored = false) {
    if (project) pending = project;
    if (settled && restored) { if (hint) { hinted(hint); uncompared = false; } if (strict()) owed = true; }
    else hinted(hint);
    settled = false;
    if (dirty || scope || owed) host.waiting?.();
  }
  // A visible PCB commit uses its exact journal for the next paint. held: as in reconcile().
  function record(project, hint, held) {
    settled = false;
    hinted(hint);
    sync(project, held);
  }

  // ---- applying records to the live project ------------------------------------------------------------
  // Patch an object or array in place to the value of a JSON text (identity kept; key order kept).
  function patch(o, text) {
    const v = isSnap(text) ? snapToValue(text) : typeof text === "string" ? JSON.parse(text) : text.table ? tableObject(text) : fromShallow(text);
    if (Array.isArray(o)) { o.length = v.length; for (let i = 0; i < v.length; i++) o[i] = v[i]; return; }
    const h = text.sh ? heldOf(v) : null, c = h && P().copperOf(v);
    const keys = Object.keys(v), put = k => text.sh ? setField(o, k, h?.[k] ? c : v[k]) : o[k] = v[k];
    for (const k of Object.keys(o)) if (!(k in v)) delete o[k];
    for (const k of keys) put(k);
    if(text.table)liveTables.set(o,{state:o.widget.state,value:text});else liveTables.delete(o);
    const now = Object.keys(o);
    if (now.length === keys.length && now.every((k, i) => k === keys[i])) return;
    for (const k of now) delete o[k];
    for (const k of keys) put(k);
  }
  // Restores a container's key order (and the shadow's, which mirrors it).
  // anchors: where the untracked fields stood at that moment ({key: the tracked key before it, or null}).
  function orderKeys(n, ks, recorded) {
    const o = n.ref;
    if (!ks) return;
    // A field that came after the moment was recorded keeps its current place.
    const anchors = recorded || n.depth === 0 && anchorsOf(n) ? {...anchorsOf(n), ...recorded} : null;
    const cur = Object.keys(o).filter(k => !skip(o[k]) && !untracked(n, k));
    if (!(cur.length === ks.length && cur.every((k, i) => k === ks[i])) || anchors && !sameAnchors(anchorsOf(n), anchors)) {
      const vals = {}, was = Object.keys(o); for (const k of was) vals[k] = o[k];
      const order = ks.filter(k => k in vals);
      if (anchors) for (const [k, after] of Object.entries(anchors)) if (k in vals) order.splice(after === null ? 0 : order.indexOf(after) + 1, 0, k);
      for (const k of was) delete o[k];
      for (const k of order) o[k] = vals[k];
      for (const k of was) if (!(k in o)) o[k] = vals[k];
    }
    const kids = new Map();
    for (const k of ks) if (n.kids.has(k)) kids.set(k, n.kids.get(k));
    for (const [k, v] of n.kids) if (!kids.has(k)) kids.set(k, v);
    n.kids = kids; unkey(n);
  }
  // Element positions: a scan for a few lookups, a map once a list is looked up repeatedly. A long list of
  // objects is looked up in the places the shadow keeps for it (place()), not scanned: an undo of one edit
  // then costs that edit. (An element the places do not find is looked for by a scan.)
  let index = new Map();
  function indexOf(n, ref) {
    if (n.t === "a" && n.refs.length >= 512 && isObj(ref)) { const i = place(n, ref); return i >= 0 ? i : n.refs.indexOf(ref); }
    let m = index.get(n);
    if (!(m instanceof Map)) {
      const c = (m || 0) + 1;
      if (c < 4 || n.refs.length < 512) { index.set(n, c); return n.refs.indexOf(ref); }
      m = new Map(); n.refs.forEach((r, j) => { if (isObj(r)) m.set(r, j); }); index.set(n, m);
    }
    const i = m.get(ref);
    return i === undefined ? -1 : i;
  }
  // ---- change journal: the document items each applied record touched (online DRC reads it) -------------
  // Entries [doc, item, its value before or undefined, present after]. Positions only grow; floor is
  // the first one from which the journal is complete (raised by a project or document-list change, a
  // fresh shadow, a reset, an overflow, or a record that replaces a document's items list).
  // outer counts the applied records outside documents' items and poured regions (library, rules,
  // layer names, outline, other keys) and every gap: online DRC reuses its whole-board extra checks
  // while the items, this and the rules are unchanged (a live pour's repour changes only pours).
  // meanders counts the outer records that only change a board's stored meander records
  // (lengthTuning.meanders: which tracks a tuning pattern owns, read by length tuning alone; the
  // copper is in the items). outer still counts them. A reader they cannot reach subtracts them,
  // so a meander commit costs the tracks it changed and not a whole-board pass.
  // sourceFill counts the outer records that only set or clear a board's imported-copper flag
  // (pcbDrawing.sourceFill: whether the stored copper is the source file's own fill, read with the
  // poured regions). outer still counts them. A reader that reaches the flag through the board's
  // copper alone counts them as a copper change, so the first Repour All of an imported board (it
  // clears the flag) costs that reader the copper and not every object.
  let jlog = [], jbase = epochBase, floor = epochBase, outer = epochBase, libraryVersion = epochBase;
  // The definitions the library's changes named, in order: [libraryVersion after it, definition, its
  // JSON text before it] for each definition changed in place, since libraryBase (the version after
  // the last library change that names none: a gap, a definition that came or went).
  // definitionsChanged(since) reads it.
  let libraryLog = [], libraryBase = epochBase;
  const LIBRARY_LOG = 4096;
  let cleanFolder = null;
  // parameterVersion: project parameters alone (sheet fields, title blocks, board strings read them; rules,
  // connectivity and geometry do not), so a parameter edit leaves projectVersion and its readers alone.
  let projectVersion = epochBase, parameterVersion = epochBase, assemblyVersion = epochBase, sheetTreeVersion = epochBase;
  const docVersions = new WeakMap(), definitionVersions = new WeakMap();
  const definitionVersion = def => definitionVersions.get(def) || 0;
  let familyVersion = epochBase;
  const jend = () => jbase + jlog.length;
  // The definitions each library record changed, one entry per library version: dlog[k] holds the ids
  // of the definitions (added, removed or changed in place) of the record that made version dbase + k + 1.
  // A gap starts it again: what changed the library there cannot be named (libraryChanges).
  let dlog = [], dbase = 0;
  function gap(libraryChanged = true) {
    sheetCaches = new WeakMap(); jbase = jend() + 1; jlog = []; floor = jbase;
    outer++; sheetTreeVersion++; parameterVersion++;
    if (libraryChanged) { libraryVersion++; libraryLog = []; libraryBase = libraryVersion; dlog = []; dbase = libraryVersion; }
  }
  // The definitions changed in place since library version `since`: a Map definition -> its JSON text
  // at `since` (empty when the library did not change), or null when the journal cannot name them.
  function definitionsChanged(since) {
    if (since == null || since < libraryBase || since > libraryVersion) return null;
    const out = new Map();
    let lo = 0, hi = libraryLog.length;
    while (lo < hi) { const mid = lo + hi >> 1; if (libraryLog[mid][0] <= since) lo = mid + 1; else hi = mid; }
    for (let k = lo; k < libraryLog.length; k++) if (!out.has(libraryLog[k][1])) {
      const raw = libraryLog[k][2];
      out.set(libraryLog[k][1], isSnap(raw) ? snapToJSON(raw) : raw);
    }
    return out;
  }
  // The ids a library record names: each definition by its object, and by a recorded value of it that
  // carries another id (a definition whose id changed).
  function definitionIds(r) {
    const ids = [];
    const add = (ref, values) => {
      const id = ref?.id;
      if (id != null) ids.push(id);
      for (const v of values) {
        if (isSnap(v)) { const other = snapField(v, "id"); if (other != null && other !== id) ids.push(other); continue; }
        if (typeof v !== "string" || id != null && v.includes('"id":' + JSON.stringify(id))) continue;
        let other;
        try { other = JSON.parse(v)?.id; } catch { other = undefined; }
        if (other != null) ids.push(other);
      }
    };
    if (r.t === "e") { const {before, after} = valuesOf(r); add(r.ref, [before, after]); }
    else { const {removed, inserted} = opsOf(r); for (const op of [...removed, ...inserted]) add(op[1], [op[2]]); }
    return ids;
  }
  function logDefinitions(r) {
    dlog.push(definitionIds(r));
    if (dlog.length > 8192) { const k = dlog.length >> 1; dlog = dlog.slice(k); dbase += k; }
  }
  // The ids of the definitions changed between two library versions (documentVersions().library of two
  // positions): a Set, or null when the log does not reach back that far.
  function libraryChanges(from, to = libraryVersion) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < dbase || to > libraryVersion || from > to) return null;
    const out = new Set();
    for (let k = from - dbase; k < to - dbase; k++) for (const id of dlog[k]) out.add(id);
    return out;
  }
  const partValue = v => isSnap(v) ? snapField(v, "kind") === "part" : typeof v === "string" && v.includes('"kind":"part"');
  function sheetTreeValue(value) {
    if (isSnap(value)) {
      const kind = snapField(value, "kind");
      if (kind === "sheetsymbol") {
        const rep = snapField(value, "repeat"), ent = snapField(value, "entries");
        const repObj = Array.isArray(rep) && rep[0] === OBJ_TAG ? rep : null;
        const rf = (k) => { if (!repObj) return undefined; const ks = repObj[1]; for (let i = 0; i < ks.length; i++) if (ks[i] === k) return repObj[i + 2]; return undefined; };
        const hasEntries = Array.isArray(ent) && ent[0] !== OBJ_TAG && (ent[0] === ARR_TAG ? ent.length > 1 : ent.length > 0);
        return JSON.stringify([snapField(value, "id"), snapField(value, "sheet"), snapField(value, "name"), rf("name"), rf("from"), rf("to"), hasEntries]);
      }
      if (kind === "port") return JSON.stringify([snapField(value, "id"), snapField(value, "text"), snapField(value, "io")]);
      if (kind === "netlabel") {
        const sp = snapField(value, "schPaint");
        if (Array.isArray(sp) && sp[0] === OBJ_TAG) {
          const ks = sp[1];
          for (let i = 0; i < ks.length; i++) if (ks[i] === "type" && sp[i + 2] === "port") return JSON.stringify([snapField(value, "id"), snapField(value, "text"), snapField(value, "io")]);
        }
      }
      return "";
    }
    if (typeof value !== "string") return "";
    if (value.includes('"kind":"sheetsymbol"')) {
      const s = JSON.parse(value);
      if (s.kind === "sheetsymbol") return JSON.stringify([s.id, s.sheet, s.name, s.repeat?.name, s.repeat?.from, s.repeat?.to, !!s.entries?.length]);
    } else if (value.includes('"kind":"port"') || value.includes('"type":"port"')) {
      const p = JSON.parse(value);
      if (p.kind === "port" || p.kind === "netlabel" && p.schPaint?.type === "port") return JSON.stringify([p.id, p.text, p.io]);
    }
    return "";
  }
  function jot(doc, ref, was, present, next, at) {
    if (isObj(ref)) {
      // [document, item, its value before (undefined: absent), present after, its value after,
      //  for an item that left or came: its place in the list as it left or came (placedItems)]
      jlog.push([doc,ref,was?.table?{table:true,id:was.id}:was,present,next?.table?{table:true,id:next.id}:next,at]);
      // A part on another sheet or board can determine whether its linked body is fitted.
      if (ref.kind === "part" || partValue(was) || partValue(next)) assemblyVersion++;
      if (doc.kind === "schematic" && sheetTreeValue(was) !== sheetTreeValue(next)) sheetTreeVersion++;
    }
    if (jlog.length > 8192) gap();
  }
  // The first meander creates the store with no groups and no targets, which reads as no store.
  const emptyTuning = v => v?.t === "o" && [...v.kids].every(([k, x]) => k === "meanders" || k === "version" ||
    k === "groups" && x?.t === "a" && !x.refs.length || k === "targets" && x === "{}");
  function meanderRecord(r) {
    const path = r.node.path;
    if (path === "lengthTuning.meanders" || path.startsWith("lengthTuning.meanders.")) return true;
    if (r.t !== "k") return false;
    if (path === "lengthTuning") return r.key === "meanders";
    return path === "" && r.key === "lengthTuning" && [r.before, r.after].every(v => v === undefined || emptyTuning(v));
  }
  let everyItems = 0, everyOuter = 0;
  function bumpDocument(doc, key, top) {
    let v = docVersions.get(doc);
    if (!v) { v = {items: 0, outer: 0, pours: 0, meanders: 0, sourceFill: 0, keys: null}; docVersions.set(doc, v); }
    v[key]++;
    // Across every document: a reader of one document sees by the difference that another one changed,
    // without asking each of them (a folder project holds the others unread).
    if (key === "items") everyItems++; else if (key === "outer") everyOuter++;
    // Which of the document's own fields the outer records changed (rules, stackup, rooms, outline …):
    // a reader that depends on some of them alone compares these (documentKeyVersions).
    if (top != null) (v.keys ??= Object.create(null))[top] = (v.keys[top] || 0) + 1;
  }
  const HISTORY = new Set(["revision", "revisions", "releases"]);
  function journal(r, dir) {
    // Browsing metadata remains in the undo/save log. It changes neither placed
    // geometry nor terminal mappings, even when the first family is added or the last is removed.
    if (r.t !== "r" && !r.node.doc && (r.node.path === "componentFamilies" ||
        r.t === "k" && r.node.path === "" && r.key === "componentFamilies")) { familyVersion++; return; }
    // Project parameters feed sheet fields, drawing title blocks and board strings.
    // Their values can change without changing item identity or library geometry.
    if (r.t !== "r" && !r.node.doc && (r.node.path === "parameters" ||
        r.t === "k" && r.node.path === "" && r.key === "parameters")) {
      outer++;parameterVersion++;return;
    }
    // The revision record and the history of releases are no part of the design either: texts can show the record, as
    // they show a parameter. A release must not make every sheet and board be worked out again.
    if (r.t !== "r" && !r.node.doc && HISTORY.has(r.node.path === "" ? r.t === "k" ? r.key : "" : r.node.path.split(".")[0])) {
      outer++; parameterVersion++; return;
    }
    // The display units say how lengths are shown, and change no object, definition or rule: a change of
    // the project (the editor puts them back after every undo that would change them), not a gap.
    if (r.t === "k" && r.node.path === "" && r.key === "units") { outer++; projectVersion++; return; }
    // Project design rules live in project.rules (WaffleProjectRules.store replaces project.rules):
    // changing them changes no document items or library definitions, so it is a project change, not a gap.
    if (r.t !== "r" && !r.node.doc && (r.node.path === "rules" || r.node.path.startsWith("rules.") ||
        r.t === "k" && r.node.path === "" && r.key === "rules")) {
      outer++; projectVersion++; return;
    }
    if (r.t === "r" || r.t === "s" && r.node.t === "l" || r.t === "k" && (!r.node.doc || r.node.doc === r.node && r.key === "items")) return gap();
    const n = r.node, d = n.doc?.ref;
    if (!d || n.path !== "items" || r.t === "k") {
      const pour = n.sh || r.t === "k" && (n.path === "pcbDrawing" ? !!host.isDerived?.(r.key) : n.path === "" && r.key === "sourcePourSignature");
      if (!pour) outer++;
      if (d) {
        bumpDocument(d, pour ? "pours" : "outer", pour ? null : n.path === "" ? r.key : n.path.split(".", 1)[0]);
        if (!pour && meanderRecord(r)) bumpDocument(d, "meanders");
        if (!pour && r.t === "k" && n.path === "pcbDrawing" && r.key === "sourceFill") bumpDocument(d, "sourceFill");
      }
      else if (n.path === "library") {
        libraryVersion++; logDefinitions(r);
        // In-place changes retain the definition identity; replacing/adding/removing definitions
        // is also observable through the current library index. Undo and redo pass here too.
        if (r.t === "e") {
          definitionVersions.set(r.ref, definitionVersion(r.ref) + 1);
          const {before, after} = valuesOf(r), was = dir < 0 ? after : before;
          libraryLog.push([libraryVersion, r.ref, typeof was === "string" || isSnap(was) ? was : undefined]);
          if (libraryLog.length > LIBRARY_LOG) { const cut = libraryLog.length >> 1; libraryBase = libraryLog[cut - 1][0]; libraryLog = libraryLog.slice(cut); }
        } else { libraryLog = []; libraryBase = libraryVersion; }
      }
      else projectVersion++;
      return;
    }
    bumpDocument(d, "items");
    if (r.t === "e"){
      const {before,after}=valuesOf(r);
      return jot(d,r.ref,dir>0?before:after,true,dir>0?after:before);
    }
    // Last place first, then the places they come to in order: each entry's place is then the place in
    // the list as it stands after the entries before it.
    const {removed, inserted} = opsOf(r);
    const [rem, ins] = dir > 0 ? [removed, inserted] : [inserted, removed];
    for (let k = rem.length - 1; k >= 0; k--) jot(d, rem[k][1], rem[k][2], false, undefined, rem[k][0]);
    for (const op of ins) jot(d, op[1], undefined, true, op[2], op[0]);
  }
  const recordedVersion = () => jend() + "/" + outer + "/" + familyVersion;
  function duringEdit(fn) { editing++; try { return fn(); } finally { editing--; } }
  function versionsOf(doc) {
    const v = docVersions.get(doc);
    return {seq: jend(), floor, items: v?.items ?? 0, outer: v?.outer ?? 0, pours: v?.pours ?? 0, meanders: v?.meanders ?? 0,
      sourceFill: v?.sourceFill ?? 0,
      // others: the item and field changes of every other document, counted together.
      others: (everyItems - (v?.items ?? 0)) + "," + (everyOuter - (v?.outer ?? 0)),
      project: projectVersion, parameters: parameterVersion, library: libraryVersion, assembly: assemblyVersion};
  }
  // Scope non-item dependencies without scanning a project. A prior sequence below
  // floor must rebuild; null means this live project has no complete committed read yet.
  function canReadVersions(project, committedItems) {
    return !!root && root.ref === project && !editing && !dirty && !scope;
  }
  function documentVersions(doc, project = root?.ref, committedItems = false) {
    return canReadVersions(project, committedItems) && project.documents?.includes(doc) ? versionsOf(doc) : null;
  }
  // How often each of the document's own fields changed (outer records, by top-level key), as a copy.
  function documentKeyVersions(doc, project = root?.ref, committedItems = false) {
    return canReadVersions(project, committedItems) && project.documents?.includes(doc) ? {...docVersions.get(doc)?.keys} : null;
  }
  function projectDocumentVersions(project, committedItems = false) {
    return canReadVersions(project, committedItems) ? project.documents.map(doc => versionsOf(doc)) : null;
  }
  // Verified native owners may be readable before the first Undo baseline. The
  // cold cursor changes on disk adoption without serializing untouched documents.
  function verifiedDocumentVersion(doc) {
    if (!root && !editing && !dirty && !scope && cleanFolder &&
        (!pending || pending === cleanFolder) && cleanFolder.documents?.includes(doc)) return floor;
    return null;
  }
  // The first clean shadow starts at this same sequence and dependency versions.
  function verifiedDocumentVersions(doc, project) {
    return project === cleanFolder && verifiedDocumentVersion(doc) != null ? versionsOf(doc) : null;
  }
  // One demand-driven entry per live sheet. Consumers keep their different projections here:
  // net names, physical ERC contacts and hierarchy entries/buses have distinct electrical rules.
  let sheetCaches = new WeakMap();
  // Whether an object (of doc) is in the hand: it moves in place under the versions of the board at rest, to which a drag that is
  // given up comes back, so nothing read of it is kept by them.
  function dragging(doc, revisionHost) {
    const host = revisionHost || WaffleKernelHost.activeEditor();
    return !!host?.drag?.()?.before && (!doc || host.doc?.() === doc);
  }
  function sheetEntry(project, doc, defs, revisionHost) {
    if (!project || !doc || doc.kind !== "schematic") return null;
    if (dragging(doc, revisionHost)) return null;
    if (editing) return null;
    const v = documentVersions(doc, project);
    // Only interactive reads may share an uncommitted result, within that one editor revision.
    const rev = !v && revisionHost?.project?.() === project && revisionHost.defs?.() === defs && project.documents.includes(doc)
      ? revisionHost.revision?.() : null;
    if (!v && rev == null) return null;
    let cache = sheetCaches.get(project);
    if (!cache) { cache = {sheets:new WeakMap()}; sheetCaches.set(project, cache); }
    const objects = WaffleKernelHost.get("schObjects"), harness = WaffleKernelHost.get("harness"), old = cache.sheets.get(doc);
    const geometry = old && old.items === doc.items && old.count === doc.items.length && old.source === doc.sourceName && old.objects === objects && old.harness === harness;
    if (!v) {
      if (geometry && !old.v && old.rev === rev && old.defs === defs) return old;
      const e = {items:doc.items, count:doc.items.length, source:doc.sourceName, objects, harness, rev, defs, projectCache:cache};
      cache.sheets.set(doc, e);
      return e;
    }
    // Fresh Map instances built by different clients can describe the same project library.
    // Compare the definitions used by this sheet, including a previously missing definition.
    if (cache.floor !== v.floor || cache.library !== v.library || cache.list !== project.library) {
      cache.index = new Map(project.library.map(def => [def.id, def]));
      cache.floor = v.floor; cache.library = v.library; cache.list = project.library;
    }
    if (geometry && old.v && old.v.floor === v.floor && old.v.items === v.items && old.v.outer === v.outer &&
        old.deps.every(([id, def, version]) => cache.index.get(id) === def &&
          (!defs || defs.get(id) === def) && definitionVersion(def) === version)) return old;
    const ids = new Set();
    for (const item of doc.items) if (item.kind === "part") ids.add(item.def);
    const deps = [];
    for (const id of ids) {
      const def = cache.index.get(id);
      if (defs && defs.get(id) !== def) return null; // custom definitions and placement previews
      deps.push([id, def, definitionVersion(def)]);
    }
    const e = {items:doc.items, count:doc.items.length, source:doc.sourceName, objects, harness, deps, v, projectCache:cache};
    cache.sheets.set(doc, e);
    return e;
  }
  // A settled undo can queue another check for display metadata (units). Its sheet tree is
  // already committed. Any subsequent touch marks the journal dirty before the check runs.
  function hierarchyVersion(project) {
    return dirty || scope || editing || root?.ref !== project ? null : sheetTreeVersion;
  }
  // The items of `doc` changed since journal position `since` (a `seq` returned earlier):
  // {seq, ids (every id they had), items (id → live item)}; ids null when not known.
  function changed(doc, since, limit) {
    if (dirty || scope) sync();
    return recordedChanges(doc, since, limit);
  }
  // Renderers can read the committed journal without serializing the project in a frame.
  // A null sequence means an edit still needs to be recorded. Live previews are outside the journal.
  function recordedChanges(doc, since, limit = 2000) {
    if (dirty || scope) return {seq: null, ids: null, items: null};
    const seq = jend();
    if (!root || since == null || since < floor || since > seq) return {seq, ids: null, items: null};
    const last = new Map(), ids = new Set();
    for (let k = since - jbase; k < jlog.length; k++) {
      const [d, ref, was, present] = jlog[k];
      if (d !== doc) continue;
      last.delete(ref); last.set(ref, present);
      if (last.size > limit) return {seq, ids: null, items: null};
      ids.add(ref.id);
      if (isSnap(was)) { const oldId = snapField(was, "id"); if (oldId !== undefined && oldId !== ref.id) ids.add(oldId); }
      else if (was?.table) ids.add(was.id);
      else if (typeof was === "string" && !was.includes('"id":' + JSON.stringify(ref.id))) { try { ids.add(JSON.parse(was).id); } catch { return {seq, ids: null, items: null}; } }
    }
    const items = new Map();
    for (const [ref, present] of last) if (present) items.set(ref.id, ref);
    return {seq, ids, items};
  }
  // The items of `doc` edited since journal position `since`, each with both of its sides
  // (edit-summary.js reads the facts of an object as it was from them, so no reader keeps its own
  // copy of the board to compare with): {seq, sides: [{item, was, now, present}]}.
  //   item     the live object
  //   was      its value at `since` (as recorded: JSON text, or {table, id} for a table), undefined when absent then
  //   now      its recorded value at seq (as the journal's last record of it left it, which a drag preview
  //            does not move), undefined when absent now
  // sides is null when the journal cannot say (a gap, more than `limit` items, an unrecorded edit).
  function recordedSides(doc, since, limit = 2000) {
    if (dirty || scope) return {seq: null, sides: null};
    const seq = jend();
    if (!root || since == null || since < floor || since > seq) return {seq, sides: null};
    const first = new Map();
    for (let k = since - jbase; k < jlog.length; k++) {
      const [d, ref, was, present, next] = jlog[k];
      if (d !== doc) continue;
      const e = first.get(ref);
      // The last record of an item says whether it is there now, and with what value.
      if (e) { e.present = present; e.now = present ? next : undefined; }
      else {
        if (first.size >= limit) return {seq, sides: null};
        first.set(ref, {item: ref, was, now: present ? next : undefined, present});
      }
    }
    const sides = [];
    for (const e of first.values()) {
      if (e.was === undefined && !e.present) continue;
      if (isSnap(e.was) || isSnap(e.now)) sides.push(new SnapSide(e.item, e.was, e.now, e.present));
      else sides.push(e);
    }
    return {seq, sides};
  }
  // Live collaboration needs the exact after-values of committed edits. A drag preview
  // can already be mutating the live objects when its preceding edit is published.
  // Anchor the cursor to a record, not just its position: undo can fork at the same
  // position. The token does not keep a discarded undo record or project alive. An outside
  // change is in no record, so it ends the cursors taken before it.
  const recordCursors = new WeakMap();
  function cursorAt(pos) {
    if (pos < base || pos > end()) return null;
    const record = log[pos - base - 1] || root;
    let cursor = recordCursors.get(record);
    if (cursor?.pos !== pos || cursor.diskEpoch !== diskEpoch) recordCursors.set(record, cursor = {pos, diskEpoch});
    return cursor;
  }
  function itemEdits(project, since, settle = false) {
    if (editing) return null;
    if (settle) sync(project);
    if (dirty || scope || !root || root.ref !== project) return null;
    const cursor = cursorAt(end());
    if (!since || cursorAt(since.pos) !== since) return {cursor, updates: null};
    const records = new Map(), moves = new Map();
    for (let at = since.pos - base; at < log.length; at++) {
      const r = log[at];
      // Project metadata, the document list, library geometry and derived pours need the full
      // collaboration comparison. Items changed in place and items added to, removed from or
      // moved within a document's list (the identity splices `s`) are reported as they are.
      if (r.t !== "e" && r.t !== "s" || r.node.path !== "items" || !r.node.doc) return {cursor, updates: null};
      if (r.t === "s") {
        const doc = r.node.doc.ref;
        let m = moves.get(doc);
        if (!m) moves.set(doc, m = new Map());
        // Per item: present at the cursor, present now, and its value when it first left.
        const {removed, inserted} = opsOf(r);
        for (const [, ref, val] of removed) {
          const s = m.get(ref);
          if (s) s.now = false; else m.set(ref, {was: true, now: false, val});
        }
        for (const [, ref] of inserted) {
          const s = m.get(ref);
          if (s) s.now = true; else m.set(ref, {was: false, now: true});
        }
        continue;
      }
      const previous = records.get(r.ref), {before,after}=valuesOf(r);
      if (previous) { previous.after = after; previous.record = null; }
      else records.set(r.ref, {doc:r.node.doc.ref.id,before,after,record:r});
    }
    const structure = [];
    for (const [doc, m] of moves) {
      const added = [], removed = [];
      for (const [ref, s] of m) {
        records.delete(ref);   // its value is read from the live item
        if (!isObj(ref) || typeof ref.id !== "string") return {cursor, updates: null};
        if (s.was) {
          // The id it had at the cursor: an item whose id changed is compared as a whole project.
          const id = isSnap(s.val) ? snapField(s.val, "id") : typeof s.val === "string" ? s.val.includes('"id":' + JSON.stringify(ref.id)) && ref.id : s.val?.table ? s.val.id : null;
          if (id !== ref.id) return {cursor, updates: null};
          if (!s.now) removed.push(id);
        }
        if (s.now) added.push(ref);
      }
      if (added.length || removed.length) structure.push({doc: doc.id, items: doc.items, added, removed});
    }
    const updates = [];
    for (const r of records.values()) {
      const tableEdit = r.record && tableCellEdit(r.record);
      if (tableEdit?.before && tableEdit.after) {
        updates.push({doc:r.doc,tableEdit:{...tableEdit,
          beforeVersion:r.before?.version,afterVersion:r.after?.version,
          get beforeJSON(){return snapshotJSON(r.before);},get afterJSON(){return snapshotJSON(r.after);}},
          get before(){return parse(r.before);},get after(){return parse(r.after);}});
        continue;
      }
      const before=parse(r.before),after=parse(r.after);
      if (before.id !== after.id) return {cursor, updates: null};
      updates.push({doc: r.doc, before, after});
    }
    return {cursor, updates, structure};
  }
  // Qualify journaled edits without recording the project. A comparator sees the
  // saved value before each update and the current item. Any splice is uncertain.
  function onlyRecordedItemUpdates(doc, since, matches) {
    if (dirty || scope || !root || since == null || since < floor || since > jend()) return false;
    let found = false;
    for (let k = since - jbase; k < jlog.length; k++) {
      const [d, item, was, present] = jlog[k];
      if (d !== doc) continue;
      if (!present || !(typeof was === "string" || isSnap(was)) || !matches(isSnap(was) ? snapToValue(was) : JSON.parse(was), item)) return false;
      found = true;
    }
    return found;
  }
  // Short foreground projections preserve source order through in-place changes, deletes and
  // appends. A middle insertion or a remove/reinsert of an existing item can change tie breaks.
  // The committed item journal is exact immediately after Undo, including its deferred units check.
  function orderedItemChanges(doc, since, hasOld) {
    if (editing) return null;
    const change = recordedChanges(doc, since);
    if (!change.ids) return null;
    const added = new Set();
    for (let k = since - jbase; k < jlog.length; k++) {
      const [d, item, was, present] = jlog[k];
      if (d !== doc) continue;
      if (!present || was === undefined) {
        if (hasOld(item.id) && change.items.has(item.id)) return null;
        if (!hasOld(item.id) && change.items.has(item.id)) added.add(item.id);
      }
    }
    for (const id of change.items.keys()) if (!hasOld(id) && !added.has(id)) return null; // renamed ID
    // Expose insertion order as it appears on the board, independent of the collection of journal refs.
    const append = [];
    for (let k = doc.items.length - added.size; k < doc.items.length; k++) {
      const item = doc.items[k];
      if (!item || !added.delete(item.id)) return null;
      append.push(item);
    }
    return {change, append};
  }
  // Where the items of `doc` that came into its list since journal position `since` (added, put back,
  // moved within it, or put in place of another) stand in it now: Map item -> index, in the order of
  // the list; items that left and did not come back are not in it. Replays the journal's places,
  // a cost of what changed; null when the journal cannot say, or for more than `limit` items.
  // tracked (optional): Map item -> its place at `since`, brought to its place now in the same pass;
  // an item that left the list leaves the map.
  function placedItems(doc, since, limit = 256, tracked = null) {
    if (dirty || scope || !root || since == null || since < floor || since > jend()) return null;
    const placed = new Map();
    for (let k = since - jbase; k < jlog.length; k++) {
      const [d, ref, was, present, , at] = jlog[k];
      if (d !== doc || at === undefined) continue;
      if (!present) {
        if (placed.get(ref) === at) placed.delete(ref);
        for (const [item, i] of placed) if (i > at) placed.set(item, i - 1);
        if (tracked) { if (tracked.get(ref) === at) tracked.delete(ref); for (const [item, i] of tracked) if (i > at) tracked.set(item, i - 1); }
      } else if (was === undefined) {
        for (const [item, i] of placed) if (i >= at) placed.set(item, i + 1);
        if (tracked) for (const [item, i] of tracked) if (i >= at) tracked.set(item, i + 1);
        placed.set(ref, at);
        if (placed.size > limit) return null;
      }
    }
    // (Each is where the journal says: a check of what the replay found, at no cost per object of the list.)
    for (const [item, i] of placed) if (doc.items[i] !== item) return null;
    if (tracked) for (const [item, i] of tracked) if (doc.items[i] !== item) return null;
    return new Map([...placed].sort((a, b) => a[1] - b[1]));
  }
  // One demand-driven item projection for consumers of identities, counts and component membership:
  // {byId, kinds, counts, parts, components, uses: definition id -> Map(part id -> part)}.
  const itemProjections = new WeakMap();
  function documentItems(doc, project, version = documentVersions(doc, project, true)) {
    if (!version) return null;
    let entry = itemProjections.get(doc);
    // (A replaced item list is in the journal like any other change: a filter reads as removals.)
    if (!entry || entry.project !== project || entry.version.floor !== version.floor || entry.version.seq > version.seq)
      entry = null;
    if (entry?.version.items !== version.items) {
      // Only the parts are kept in the order of the list (components): every other answer is by id,
      // and follows any change, wherever in the list it came. A part that came or moved anywhere but
      // at the end of the list, or an object that became a part, is projected afresh.
      const since = entry?.version.seq, change = entry && !editing && recordedChanges(doc, since);
      const placed = change?.ids && placedItems(doc, since);
      let ordered = !!placed, end = doc.items.length;
      if (ordered) {
        while (end > 0 && placed.has(doc.items[end - 1])) end--;
        for (const [item, at] of placed) if (item.kind === "part" && at < end) { ordered = false; break; }
        if (ordered) for (const item of change.items.values()) if (item.kind === "part" && entry.byId.has(item.id) && !entry.parts.has(item.id)) { ordered = false; break; }
        // An object under a label another bears: the objects under it are kept in the list's order (placedItemChanges).
        if (ordered) {
          const seen = new Set();
          for (const item of change.items.values()) {
            const r = item.ref, nm = item.name;
            if (typeof r === "string" && r) {
              const ids = entry.named.get(r);
              if (seen.has(r) || ids && (ids.size > 1 || ids.size === 1 && !ids.has(item.id))) { ordered = false; break; }
              seen.add(r);
            }
            if (typeof nm === "string" && nm && nm !== r) {
              const ids = entry.named.get(nm);
              if (seen.has(nm) || ids && (ids.size > 1 || ids.size === 1 && !ids.has(item.id))) { ordered = false; break; }
              seen.add(nm);
            }
          }
        }
      }
      if (ordered) {
        for (const id of change.ids) updateProjection(entry, id, change.items.get(id));
        // Parts at the end of the list, in its order.
        for (let k = end; k < doc.items.length; k++) { const item = doc.items[k]; if (item.kind === "part" && entry.parts.delete(item.id)) updateProjection(entry, item.id, item); }
      } else if (!entry || !placedItemChanges(entry, doc)) {
        entry = {project, source: doc.items, byId: new Map(), kinds: new Map(), counts: new Map(), parts: new Map(), components: null, named: new Map(), labels: new Map(), defs: new Map(), uses: new Map()};
        for (const item of doc.items) updateProjection(entry, item.id, item);
        itemProjections.set(doc, entry);
      }
    }
    entry.version = version; entry.source = doc.items;
    entry.components ??= [...entry.parts.values()];
    return entry;
  }
  // Objects put back in the middle of the list or moved in it (an undone delete, a reorder): the projection
  // takes each changed object where it is. The list's order is kept among the parts (components) and among
  // the objects that bear one label (named), where it breaks a tie: those the change reached are put in it
  // again by their places in the shadow. Anything the shadow cannot place is read with the whole list (false).
  function placedItemChanges(entry, doc) {
    if (editing) return false;
    const change = recordedChanges(doc, entry.version.seq);
    if (!change.ids) return false;
    for (const id of change.ids) updateProjection(entry, id, change.items.get(id));
    let parts = false, n;
    const node = () => { if (n === undefined) { const docs = root?.kids.get("documents"), k = docs?.t === "l" ? docs.refs.indexOf(doc) : -1; n = k >= 0 ? docs.vals[k]?.kids?.get("items") : null; if (n?.t !== "a") n = null; } return n; };
    // Objects in the list's order, or null.
    const inOrder = list => {
      if (!node()) return null;
      const placed = [];
      for (const item of list) { const i = place(n, item); if (i < 0 || doc.items[i] !== item) return null; placed.push([i, item]); }
      return placed.sort((a, b) => a[0] - b[0]).map(x => x[1]);
    };
    for (const item of change.items.values()) {
      if (item.kind === "part") parts = true;
      for (const k of entry.labels.get(item.id) || []) {
        const ids = entry.named.get(k);
        if (!ids || ids.size < 2) continue;
        const sorted = inOrder([...ids].map(id => entry.byId.get(id)));
        if (!sorted) return false;
        entry.named.set(k, new Set(sorted.map(i => i.id)));
      }
    }
    if (!parts) return true;
    const sorted = inOrder(entry.parts.values());
    if (!sorted) return false;
    entry.parts = new Map(sorted.map(part => [part.id, part])); entry.components = null;
    return true;
  }
  function updateProjection(entry, id, item) {
    const before = entry.kinds.get(id), after = item?.kind;
    if (before !== after) {
      if (before) entry.counts.set(before, entry.counts.get(before) - 1);
      if (after) entry.counts.set(after, (entry.counts.get(after) || 0) + 1);
    }
    if (item) { entry.byId.set(id, item); entry.kinds.set(id, after); }
    else { entry.byId.delete(id); entry.kinds.delete(id); }
    // named: the ids of the items that bear a designator or a name, by it (a rule scope that names a
    // component is bound through it and not by reading the list).
    const labelled = entry.labels.get(id);
    const r = item && typeof item.ref === "string" && item.ref ? item.ref : null;
    const nm = item && typeof item.name === "string" && item.name ? item.name : null;
    const sameLabels = !labelled ? (!r && !nm) : (r && nm ? labelled.length === 2 && labelled[0] === r && labelled[1] === nm : r || nm ? labelled.length === 1 && labelled[0] === (r || nm) : false);
    if (!sameLabels) {
      if (labelled) for (const k of labelled) { const s = entry.named.get(k); if (s && s.delete(id) && !s.size) entry.named.delete(k); }
      if (r || nm) {
        const now = r && nm ? [r, nm] : [r || nm];
        entry.labels.set(id, now);
        for (const k of now) { let s = entry.named.get(k); if (!s) entry.named.set(k, s = new Set()); s.add(id); }
      } else if (labelled) entry.labels.delete(id);
    }
    if (after === "part") { entry.parts.set(id, item); entry.components = null; }
    else if (entry.parts.delete(id)) entry.components = null;
    // The parts of each definition, by the definition each part was last seen with.
    const was = entry.defs.get(id), def = after === "part" ? item.def : undefined;
    if (was !== undefined && (was !== def || entry.uses.get(was)?.get(id) !== item)) {
      const m = entry.uses.get(was);
      if (m) { m.delete(id); if (!m.size) entry.uses.delete(was); }
    }
    if (def === undefined) { entry.defs.delete(id); return; }
    if (was === def && entry.uses.get(def)?.get(id) === item) return;
    entry.defs.set(id, def);
    let m = entry.uses.get(def);
    if (!m) entry.uses.set(def, m = new Map());
    m.set(id, item);
  }
  // The parts placed with any of the definitions `ids`: [[document, part], …] in document order, or null
  // when the journal cannot say (a change not yet recorded, another project). It reads the item
  // projections, so it costs the items changed since they were last read and the parts it returns.
  // Inside an edit it answers as the project stood when the edit began, the edit's own changes not yet
  // recorded: a part is returned when its definition then was one of ids or of `left` (the definitions
  // the edit may have moved parts away from) and is one of ids now. With `some`, the first such part found
  // is returned alone (whether any part uses them).
  function partsOf(project, ids, left, some = false) {
    if (!root || root.ref !== project || dirty || scope || !Array.isArray(project.documents)) return null;
    const want = ids instanceof Set ? ids : new Set(ids), from = left ? new Set([...want, ...left]) : want, out = [];
    for (const doc of project.documents) {
      if (!doc || !Array.isArray(doc.items)) continue;
      const e = documentItems(doc, project, versionsOf(doc));
      if (!e) return null;
      let found = null, n;
      // In list order, as a pass over the document would give them: the places the shadow keeps (place()).
      const at = item => {
        if (n === undefined) { const docs = root.kids.get("documents"), k = docs?.t === "l" ? docs.refs.indexOf(doc) : -1; n = k >= 0 ? docs.vals[k]?.kids?.get("items") : null; }
        const i = n?.t === "a" ? place(n, item) : -1; return i >= 0 && doc.items[i] === item ? i : doc.items.indexOf(item);
      };
      for (const id of from) {
        const m = e.uses.get(id);
        if (m) for (const item of m.values()) if (item.kind === "part" && want.has(item.def)) {
          if (some) { if (at(item) >= 0) return [[doc, item]]; continue; }
          (found ??= new Set()).add(item);
        }
      }
      if (!found) continue;
      // A part the edit took out of its document is not there any more.
      const list = [...found].map(item => [at(item), item]).filter(x => x[0] >= 0).sort((a, b) => a[0] - b[0]);
      for (const x of list) out.push([doc, x[1]]);
    }
    return out;
  }
  // The item projection of doc (documentItems) as the journal last recorded the document: inside an edit,
  // as the document was before it (its definitions by object id: defs, its objects: byId). null when the
  // journal cannot say (a change not yet recorded, another project).
  function recordedItems(project, doc) {
    if (!root || root.ref !== project || dirty || scope || !project.documents?.includes(doc) || !Array.isArray(doc.items)) return null;
    return documentItems(doc, project, versionsOf(doc));
  }
  // A collapsed board overview survives every revision that leaves what it shows as it is. What it shows of
  // the items (their counts, the class names) is among the caller's inputs: no edit is classified here. It
  // shows nothing of the library but what the items take from it (the class names), so a library change
  // that leaves those as they were leaves it as it is.
  function trackOverview(doc, project, previous, inputs, reuse) {
    const v = documentVersions(doc, project); if (!v) return null;
    const key = [doc, project, v.floor, v.outer, v.project, v.parameters, ...inputs];
    const keep = !!reuse && previous?.key?.length === key.length && key.every((value, i) => previous.key[i] === value);
    return {key, seq: v.seq, keep};
  }
  // One record forward (dir 1) or backward (dir -1), on the live project and the shadow alike.
  function play(r, dir) {
    if (r.t === "s" && r.node.shared) {
      // The record keeps the places found now: played the other way, it puts everything back there.
      const ops = opsOf(r);
      const [rem, ins] = placed(r.node, r.node.refs, ...(dir > 0 ? [ops.removed, ops.inserted] : [ops.inserted, ops.removed]));
      if (dir > 0) { ops.removed = rem; ops.inserted = ins; } else { ops.inserted = rem; ops.removed = ins; }
      if (ops !== r) { ops.remOut = ops.insOut = null; }
    }
    journal(r, dir);
    const came = broughtBack(r, dir);
    for (const n of came) seat(n);
    if (r.t === "e") {
      const n=r.node,i=indexOf(n,r.ref),{before,after}=valuesOf(r);
      const to=dir>0?after:before,from=dir>0?before:after;
      if (i < 0) throw Error("undo: an object is missing from its list");
      const known=liveTables.get(r.ref),tables=host.tables?.();
      if(r.cellOffset!==undefined && tables && from===n.vals[i] && known?.value===from && known.state===r.ref.widget.state){
        const edit=r.tableEdit,old=dir>0?edit.before:edit.after,next=dir>0?edit.after:edit.before;
        const state=tables.replayCell(known.state,r.cellOffset,old,next&&JSON.parse(next));
        r.ref.widget={...r.ref.widget,state};liveTables.set(r.ref,{state,value:to});
      } else patch(r.ref,to);
      if (isWire(n, r.ref)) playWire(r.ref, wireEdits.get(r)?.[dir > 0 ? 1 : 0]);
      n.vals[i]=to;leaf(n,i);return;
    }
    if (r.t === "s") {
      const n = r.node, ops = opsOf(r), [rem, ins] = dir > 0 ? [ops.removed, ops.inserted] : [ops.inserted, ops.removed];
      for (const op of ins) {
        if (n.t === "a" && isObj(op[1]) && (op[2]?.table || (isSnap(op[2]) ? !sameSnap(op[1], op[2]) : typeof op[2] === "string" ? JSON.stringify(op[1]) !== op[2] : op[2]?.sh && !sameShallow(op[1], op[2])))) patch(op[1], op[2]);
        if (isWire(n, op[1])) playWire(op[1], wireSplices.get(op));
      }
      edit(n.ref, rem, ins, 1); edit(n.refs, rem, ins, 1); edit(n.vals, rem, ins, 2); reshape(n, rem, ins);
      index.delete(n); return;
    }
    if (r.t === "k") {
      const n = r.node, o = n.ref, to = dir > 0 ? r.after : r.before;
      // A record of the key order alone (keyOrder) leaves the value as it is.
      if (r.before === r.after) { /* the order below */ }
      else if (to === undefined) { delete o[r.key]; n.kids.delete(r.key); }
      else if (typeof to === "string") { o[r.key] = JSON.parse(to); n.kids.set(r.key, to); }
      else { o[r.key] = to.ref; n.kids.set(r.key, to); }
      unkey(n);
      orderKeys(n, dir > 0 ? r.ka : r.kb, r.anchors?.[dir > 0 ? 1 : 0]);
      if (r.anchors && n.depth === 0) n.anchors = r.anchors[dir > 0 ? 1 : 0];
      return;
    }
    root = dir > 0 ? r.after : r.before;
  }
  // Notify registered path replay hooks (e.g. stackup cache invalidation) when a document record replays.
  function replayNotify(r) {
    if (r.t === "r" || !r.node.doc || !pathReplayHooks.size) return;
    const n = r.node, key = r.t === "k" ? r.key : null;
    for (const fn of [...pathReplayHooks.values()]) {
      try { fn(n.doc.ref, n.path, key); } catch (e) { G.console?.error?.(e); } // silent: best-effort-cleanup (isolate hook failure)
    }
  }
  // held: false when nothing outside the store held what the records put back (a project built from text).
  function run(recs, dir, held = true) {
    index = new Map();
    try {
      if (dir > 0) for (const r of recs) { play(r, 1); replayNotify(r); }
      else for (let i = recs.length - 1; i >= 0; i--) { play(recs[i], -1); replayNotify(recs[i]); }
    } finally {
      index = new Map();
    }
    if (held) {
      const came = new Set();
      for (const r of recs) for (const n of broughtBack(r, dir)) came.add(n);
      for (const n of came) if (inPlace(n)) seat(n, true);
    }
  }
  // The containers a record puts back by identity (a key's object or list, a document, the project).
  const NOTHING = [];
  function broughtBack(r, dir) {
    if (r.t === "r") return [dir > 0 ? r.after : r.before];
    if (r.t === "k") { const to = dir > 0 ? r.after : r.before; return to?.t && r.before !== r.after ? [to] : NOTHING; }
    return r.t === "s" && r.node.t === "l" ? (dir > 0 ? opsOf(r).inserted : opsOf(r).removed).map(op => op[2]).filter(v => v?.t) : NOTHING;
  }
  // Sets the live object of a container that comes back to what its node holds. In play(), before the next record
  // writes in it: its lists hold the recorded elements, in an array of its own where the one it had has changed.
  // deep, once the replay is done and the node is in its place: every value, too, and the documents of a project.
  function seat(n, deep) {
    if (n.t !== "o") {
      const R = n.refs, V = n.vals;
      if (n.ref.length !== R.length || R.some((e, i) => n.ref[i] !== e)) n.ref = R.slice();
      if (deep) for (let i = 0; i < R.length; i++) {
        if (V[i]?.t) seat(V[i], true);
        else if (isObj(R[i]) && element(n, R[i], V[i]) !== V[i]) patch(R[i], V[i]);
      }
      return;
    }
    if (n.path && Object.isFrozen(n.ref)) n.ref = {...n.ref};   // (records write in it from now on)
    const o = n.ref;
    if (deep) for (const k of Object.keys(o)) if (!n.kids.has(k) && !skip(o[k]) && !untracked(n, k)) delete o[k];
    for (const [k, kid] of n.kids) {
      if (typeof kid === "object") { seat(kid, deep); if (o[k] !== kid.ref) o[k] = kid.ref; }
      else if (deep && (skip(o[k]) || js(o[k]) !== kid)) o[k] = JSON.parse(kid);   // (a missing field reads as null)
    }
    if (deep) orderKeys(n, [...n.kids.keys()], n.anchors);
  }
  // Whether a node is part of the shadow: reached from the root by its document and path.
  function inPlace(n) {
    if (n === root) return true;
    let at = root;
    if (n.doc) {
      const docs = root.kids.get("documents"), i = docs?.t === "l" ? docs.refs.indexOf(n.doc.ref) : -1;
      if (i < 0 || docs.vals[i] !== n.doc) return false;
      at = n.doc;
    }
    if (at === n) return true;
    for (const k of n.path.split(".")) { at = at?.t === "o" ? at.kids.get(k) : undefined; if (at === n) return true; }
    return false;
  }
  function invert(r) {
    if(r.t==="e"){
      const {before,after}=valuesOf(r),edit=r.tableEdit;
      const reversed=elementEdit(r.node,r.ref,after,before,edit&&{id:edit.id,before:edit.after,after:edit.before},r.cellOffset);
      const stretch = wireEdits.get(r);
      if (stretch) wireEdits.set(reversed, [stretch[1], stretch[0]]);
      if(r.peer)reversed.peer=true;
      return reversed;
    }
    if(r.t==="s"){
      const ops = opsOf(r), reversed = spliceRecord(r.node, ops.inserted, ops.removed);
      if (r.peer) reversed.peer = true;
      return reversed;
    }
    return {...r,before:r.after,after:r.before,kb:r.ka,ka:r.kb};
  }
  // Records what somebody else put into the project (fn does it), without a step. held: a drag that goes on over it, so that what
  // the drag moved is neither compared nor recorded. cold: no reader has needed a baseline. Returns the records, or null.
  /**
   * @param {Project} project
   * @param {() => void} fn
   * @param {{doc?: WaffleDocument, library?: boolean | Array<object | string>, structureChanged?: boolean, fields?: true | string[], held?: any}} [options]
   * @param {boolean} [cold]
   */
  function reconcile(project, fn, {doc, library = false, structureChanged = false, fields, held} = {}, cold = false) {
    const documentsOnly = structureChanged && !doc && !library && !fields;
    // Until an edit or history reader needs a baseline, a disk load is already the live state.
    // The first edit or history reader can capture that state after this owner is installed.
    if (!root && !dirty && !scope && cold && (!pending || pending === project)) {
      pending = project;
      duringEdit(fn);
      gap(!documentsOnly);
      diskEpoch++;
      return null;
    }
    sync(project, held); if (!held) compareAll();
    fn();
    if (root?.ref !== project) return null;
    const out = [];
    const visitNamed = (n, hint) => { addScope(hint); only = scope; scope = null; try { visit(n, out); } finally { only = null; } };
    // library: true compares every definition; a list of definitions (or ids) compares those, and the
    // list's structure where it changed.
    if (library) {
      const list = root.kids.get("library");
      if (list?.t === "a") {
        if (list.ref !== project.library) list.moved = true;
        list.ref = project.library;
        if (!Array.isArray(library)) visitA(list, out); else visitNamed(list, {library});
      }
    }
    if (fields) visitNamed(root, {fields});
    const documents = root.kids.get("documents");
    if (structureChanged && documents?.t === "l") {
      documents.ref = project.documents;
      structure(documents, out);
    }
    if (doc && documents?.t === "l") {
      const n = documents.vals[documents.refs.indexOf(doc)];
      if (n?.t === "o") visitO(n, out);
    }
    if (strict() && !held) unreported(out, "an outside change wrote what it did not name");
    if (!out.length) return null;
    for (const r of out) {
      // (A list whose elements have no ids is one value: every step that changed it is dropped, so its places hold.)
      if (r.t === "s" && elements(r).every(e => e?.id != null)) {
        r.node.shared = true;
        for (const op of opsOf(r).removed) outsideLeft.set(op[1], op[3]);
      }
      // Adding another loaded document invalidates hierarchy users. Its library geometry is unchanged.
      if (documentsOnly && r.t === "s" && r.node === documents) gap(false);
      else journal(r, 1);
      replayNotify(r);
    }
    diskEpoch++;
    return out;
  }
  const elements = r => r.t === "e" ? [r.ref] : r.t === "s" ? [...opsOf(r).removed, ...opsOf(r).inserted].map(op => op[1]) : [];
  const docInfo = d => d ? {id: d.ref.id, name: d.ref.name || "", kind: d.ref.kind || ""} : null;
  const parse = v => isSnap(v) ? snapToValue(v) : typeof v==="string"?JSON.parse(v):v?.table?tableObject(v):v?.sh?fromShallow(v):v&&typeof v==="object"?v.ref:v;
  function describe(recs,summary=false) {
    const arrays = new Map(), out = [], keyed = new Map();
    const at = (n, ref) => {
      let m = arrays.get(n); if (!m) arrays.set(n, m = new Map());
      let e = m.get(ref); if (!e) m.set(ref, e = {});
      return e;
    };
    for (const r of recs) {
      if (r.t === "r") { out.push({doc: null, path: "", keys: ["documents"], replaced: true}); continue; }
      if (r.t === "k") {
        const id = r.node;
        let c = keyed.get(id);
        if (!c) { c = {doc: docInfo(r.node.doc), path: r.node.path, keys: []}; keyed.set(id, c); out.push(c); }
        if (!c.keys.includes(r.key)) c.keys.push(r.key);
        continue;
      }
      if(r.t==="e"){
        const e=at(r.node,r.ref),{before,after}=valuesOf(r);
        if(!("before" in e))e.before=before;
        e.after=after;e.onlyCells=e.onlyCells!==false && r.cellOffset!==undefined;
        e.cellSteps=(e.cellSteps||0)+1;continue;
      }
      const {removed, inserted} = opsOf(r);
      for(const op of removed){const e=at(r.node,op[1]);if(!("before" in e))e.before=op[2];e.after=undefined;e.onlyCells=false;}
      for(const op of inserted){const e=at(r.node,op[1]);if(!("before" in e))e.before=undefined;e.after=op[2];e.onlyCells=false;}
    }
    for (const [n, m] of arrays) {
      if (n.t === "l") {
        for (const e of m.values()) {
          if (e.before === undefined && e.after !== undefined && typeof e.after === "object") out.push({doc: docInfo(e.after), path: "", docAdded: true});
          else if (e.after === undefined && e.before !== undefined && typeof e.before === "object") out.push({doc: docInfo(e.before), path: "", docRemoved: true});
        }
        continue;
      }
      const added = [], removed = [], modified = [];
      for (const e of m.values()) {
        if(sameSnapshot(e.before, e.after) || e.onlyCells && e.cellSteps>1 && e.before.hash===e.after.hash &&
          cellArrayJSON(e.before)===cellArrayJSON(e.after))continue;
        if (e.before === undefined) added.push(parse(e.after));
        else if (e.after === undefined) removed.push(parse(e.before));
        else if(summary && e.onlyCells){
          const before=JSON.parse(e.before.frame),after=JSON.parse(e.after.frame);
          before.widget.state={tableVersion:1};after.widget.state={tableVersion:1,cellsChanged:true};
          modified.push([before,after]);
        }else modified.push([parse(e.before),parse(e.after)]);
      }
      if (added.length || removed.length || modified.length) out.push({doc: docInfo(n.doc), path: n.path, added, removed, modified});
    }
    return out;
  }
  // The ids of the documents whose content differs between the live state and the one a path of records ({back, forward})
  // leads to, at a cost of those records: each value the way changes is compared as it is live and as it was
  // then (a change made and undone by hand compares equal). A list that gained or lost elements, keys put
  // in another order and a value held as an object count as changed. null: the journal cannot say.
  function changedDocuments(path) {
    const docs = new Set(), slots = new Map(), spliced = new Set();
    const note = (n, k, doc, from, to) => {
      let s = slots.get(n);
      if (!s) slots.set(n, s = new Map());
      const x = s.get(k);
      if (x) x.to = to; else s.set(k, {doc, from, to});
    };
    const step = (r, dir) => {
      const n = r.node;
      if (r.t === "s") {
        // A document that came or went: whether it is there, live and then. (One that moved goes, then comes.)
        if (n.t === "l") { const ops = opsOf(r), [goes, comes] = dir > 0 ? [ops.removed, ops.inserted] : [ops.inserted, ops.removed]; for (const op of goes) note(n, op[1], op[1]?.id, true, false); for (const op of comes) note(n, op[1], op[1]?.id, false, true); }
        else if (n.doc) spliced.add(n);
        return;
      }
      if (!n.doc) return;
      const {before, after} = valuesOf(r);
      if (r.t === "k" && before === after) docs.add(n.doc.ref.id);
      else note(n, r.t === "k" ? r.key : r.ref, n.doc.ref.id, dir < 0 ? after : before, dir < 0 ? before : after);
    };
    for (const r of path.back) { if (r.t === "r") return null; step(r, -1); }
    for (const r of path.forward) { if (r.t === "r") return null; step(r, 1); }
    for (const [n, s] of slots) if (!spliced.has(n)) for (const x of s.values()) if (!sameSnapshot(x.from, x.to)) docs.add(x.doc);
    // A list that gained or lost elements on the way (an object replaced under its id, one that came and
    // went) is compared as a whole: its values as the records leave them, against the shadow's.
    const same = (a, b) => sameSnapshot(a, b) || isObj(a) && isObj(b) && !a.t && !b.t && !isSnap(a) && !isSnap(b) && valHash(a) === valHash(b);
    for (const n of spliced) {
      if (docs.has(n.doc.ref.id)) continue;
      const refs = n.refs.slice(), vals = n.vals.slice();
      let at = null;
      const put = (r, dir) => {
        if (r.node !== n) return;
        if (r.t === "s") { const ops = opsOf(r), rem = dir < 0 ? ops.inserted : ops.removed, ins = dir < 0 ? ops.removed : ops.inserted; edit(refs, rem, ins, 1); edit(vals, rem, ins, 2); at = null; return; }
        at ||= new Map(refs.map((x, i) => [x, i]));
        const i = at.get(r.ref), v = valuesOf(r);
        if (i !== undefined) vals[i] = dir < 0 ? v.before : v.after;
      };
      for (const r of path.back) put(r, -1);
      for (const r of path.forward) put(r, 1);
      let differs = vals.length !== n.vals.length;
      for (let i = 0; !differs && i < vals.length; i++) if (!same(vals[i], n.vals[i])) differs = true;
      if (differs) docs.add(n.doc.ref.id);
    }
    return docs;
  }
  // The JSON text the shadow holds for an item of a document, when it holds one (a reader that stringifies
  // the same item shares this string instead of keeping an equal copy). at: where the caller expects it in
  // the list; without it the shadow's position index is asked only when a declared edit already built it.
  function elementText(doc, item, at) {
    const L = root?.kids.get("documents");
    if (L?.t !== "l") return undefined;
    const d = L.vals[L.refs.indexOf(doc)], n = d?.t === "o" ? d.kids.get("items") : null;
    if (n?.t !== "a") return undefined;
    const i = at !== undefined && n.refs[at] === item ? at : n.at ? place(n, item) : -1;
    const v = i >= 0 ? n.vals[i] : undefined;
    return typeof v === "string" ? v : isSnap(v) ? snapToJSON(v) : undefined;
  }
  // The project as a path of records leaves it: {back, forward}, the log's records to undo from the live state, latest
  // first, then those to apply.
  function read(path, libraryOnly) {
    if (!root) return null;
    let head = root;
    const overrides = new Map(), peers = [];
    function replay(r, dir) {
      if(libraryOnly && r.t!=="r" && (r.node.doc || !(r.node.path==="library" || r.node.path==="" && r.key==="library")))return;
      if (r.peer) peers.push(r);
      const values=valuesOf(r),to=dir<0?values.before:values.after;
      if (r.t === "r") { head = to; return; }
      const n = r.node;
      let view = overrides.get(n);
      if (!view) {
        view = n.t === "o" ? {kids: new Map(n.kids)} : {refs: n.refs.slice(), vals: n.vals.slice(), index: null};
        overrides.set(n, view);
      }
      if (r.t === "k") {
        if (to === undefined) view.kids.delete(r.key); else view.kids.set(r.key, to);
        const keys = dir < 0 ? r.kb : r.ka;
        // (A key an outside change added is in neither order: it stays, at the end.)
        if (keys) view.kids = new Map([...keys.filter(k => view.kids.has(k)), ...view.kids.keys()].map(k => [k, view.kids.get(k)]));
      } else if (r.t === "s") {
        const ops = opsOf(r);
        const [rem, ins] = placed(n, view.refs, ...(dir < 0 ? [ops.inserted, ops.removed] : [ops.removed, ops.inserted]));
        edit(view.refs, rem, ins, 1); edit(view.vals, rem, ins, 2); view.index = null;
      } else {
        view.index ||= new Map(view.refs.map((r, i) => [r, i]));
        const i = view.index.get(r.ref);
        if (i !== undefined) view.vals[i] = to;
      }
    }
    for (const r of path.back) replay(r, -1);
    for (const r of path.forward) replay(r, 1);
    // Unchanged arrays, items and documents keep their identities, but not what a document or an object replaced since
    // (by a copy too) held: that comes as new objects. A slider gesture reads
    // only one document. A restore can compare the shared tree without walking untouched items.
    const memo = new Map();
    function value(n) {
      if (isSnap(n)) return snapToValue(n);
      if (typeof n === "string") return JSON.parse(n);
      if(n?.table)return tableObject(n);
      if (!n?.t) return n?.sh ? fromShallow(n) : n;
      if (memo.has(n)) return memo.get(n);
      // A node that is not part of the shadow now is read from its values alone: its objects belong to the history
      // (Don't Save puts what it reads here into the project), and may have changed since.
      const v = overrides.get(n) || n, here = inPlace(n);
      let out;
      if (n.t === "a") {
        if (v === n && here) return n.ref;
        const liveIndex = new Map(here ? n.refs.map((r,i) => [r,i]) : []);
        out = v.vals.map((entry,i) => sameSnapshot(entry, n.vals[liveIndex.get(v.refs[i])]) ? v.refs[i] : value(entry));
      } else if (n.t === "l") {
        const docs = v.vals.map(value);
        out = v === n && docs.every((d,i) => d === n.refs[i]) ? n.ref : docs;
      } else {
        out = v === n && (here || n.depth === 0) ? n.ref : {};   // (the project: with the fields the journal leaves out)
        for (const [key,kid] of v.kids) {
          const child = here && typeof kid === "string" && n.kids.get(key) === kid ? n.ref[key] : value(kid);
          if (out === n.ref && child !== n.ref[key]) out = {...n.ref};
          if (out !== n.ref) Object.defineProperty(out,key,{value:child,writable:true,enumerable:true,configurable:true});
        }
      }
      memo.set(n,out);
      return out;
    }
    const top=overrides.get(head)?.kids||head.kids, documents=top.get("documents");
    return {project: () => value(head),library:()=>value(top.get("library")), doc(id) {
      const node = (overrides.get(documents) || documents)?.vals.find(n => (overrides.get(n)?.kids || n.kids)?.get("id") === JSON.stringify(id));
      return node ? value(node) : null;
    }, peers};
  }
  function find(id) {
    for (const d of root?.ref?.documents || []) for (const i of d.items || []) if (i && i.id === id) return i;
    return null;
  }

  // The oldest records leave the log (their steps are no longer kept).
  function dropFirst(n) { log.splice(0, n); base += n; }
  // Whole-project records before the oldest one (entries made before the owner loaded).
  function prepend(recs) { base -= recs.length; log.unshift(...recs); }
  // A loop, not log.push(...recs): a long redo can carry more records than a call takes arguments.
  function extend(recs) { for (const r of recs) log.push(r); }
  function pause(p) {
    if (later) { later = false; dirty = true; }
    if (p && (root?.ref === p || pending === p)) sync(p);
    activate();
  }
  function activate() { owed = false; later = false; only = null; }
  function clear(verifiedProject = null) {
    kept.root = null;
    root = null; log = []; base = 0;
    dirty = settled = owed = later = open = uncompared = false; scope = only = null; told = [];
    pending = null; cleanFolder = verifiedProject; index = new Map();
  }
  function reset(verifiedProject) {
    for (const k in vs) vs[k] = 0;
    clear(verifiedProject);
    gap();
  }
  function dispose() { clear(); jlog = []; libraryLog = []; sheetCaches = new WeakMap(); }
  const api = {stats: () => ({...vs}), touch, record, sync: p => sync(p), wrote, isCleanFolder: p => !root && !pending && cleanFolder === p, tableCellEdit, tableItemSnapshot,
    root: () => root?.ref ?? pending, changed, recordedChanges, recordedSides, placedItems, declaredItems, lockedChanges, documentKeyVersions, itemEdits, onlyRecordedItemUpdates, orderedItemChanges, documentItems, recordedItems, placeOf, partsOf, trackOverview, documentVersions, projectDocumentVersions, verifiedDocumentVersion, verifiedDocumentVersions, sheetEntry, duringEdit, hierarchyVersion, definitionVersion, definitionsChanged, familyVersion: () => familyVersion, elementText, peerPatch, find,
    // fresh: worked out again from the stored values, with nothing kept from before (a test compares the two).
    hash: fresh => { sync(); if (fresh && root) forget(root); return root ? nodeHash(root) : null; },
    // The content hash of a board and what surrounds it, as recorded: the document (its items in
    // order, and its other fields), the project's own fields and library, and the other documents
    // without their items. Equal for equal content, at a cost of what changed since it was last
    // asked. null while an edit is unrecorded.
    boardHash(doc) {
      if (dirty || scope || !root) return null;
      const L = root.kids.get("documents");
      if (L?.t !== "l" || !L.refs.includes(doc)) return null;
      const kidHash = (n, k, kid) => {
        if (typeof kid !== "string") return nodeHash(kid);
        const c = (n.kh ??= new Map()).get(k);
        if (c && c[0] === kid) return c[1];
        const x = hstr(kid); n.kh.set(k, [kid, x]); return x;
      };
      let h = 17;
      for (const [k, kid] of root.kids) if (k !== "documents") h = mix(mix(h, keyHash(k)), kidHash(root, k, kid));
      for (let i = 0; i < L.vals.length; i++) {
        const d = L.vals[i], mine = L.refs[i] === doc;
        if (d?.t !== "o") return null;
        for (const [k, kid] of d.kids) if (mine || k !== "items") h = mix(mix(h, keyHash(k)), kidHash(d, k, kid));
        h = mix(h, mine ? 29 : 23);
      }
      return h;
    },
    dragging, unrecorded: () => dirty || !!scope && !later, outer: () => outer, outerOf: WaffleFixedJournal.outerOf, libraryVersion: () => libraryVersion, libraryChanges, reconciledVersion: () => diskEpoch,
    // Advances with every committed record (items, outer and family browsing), with or without an editor revision.
    recordedVersion,
    // The same count, or null while it does not say what the live project is: an edit or a refill that named nothing
    // waits to be recorded (touch), or another project is held. Two reads that agree and are not null prove that
    // nothing was recorded or is owed between them but poured copper. documentVersions() is null under the same test.
    settledVersion: project => canReadVersions(project) ? recordedVersion() : null};
  // A declared edit of objects alone, recorded when the journal is next read (recordLater). The editor's frame
  // reads it (settleLater), and so does every call of this API before that: whoever reads the journal finds the
  // edit recorded, as if record() had been called. Only the counts such an edit cannot move (outer, the library's
  // version, the root) and whether anything is unrecorded are answered without it.
  let later = false;
  function settleLater() { if (later) { later = false; sync(); } }
  // (A table cell edit is read from the table's own record of it when the edit is recorded: at once.)
  function cellProofs(sc) {
    for (const m of sc.tableCells.values()) for (const v of m.values()) if (v) return true;
    return false;
  }
  const settles = new Set(["wrote", "dragging", "unrecorded", "root", "outer", "outerOf", "libraryVersion", "isCleanFolder"]);
  for (const k of Object.keys(api)) {
    const f = api[k];
    if (typeof f !== "function" || settles.has(k)) continue;
    // (Five arguments are the most any of these takes; a fixed list passes them without a copy.)
    api[k] = (a, b, c, d, e) => { if (later) settleLater(); return f(a, b, c, d, e); };
  }
  // record(project, hint), left for later: a hint that names objects of documents and nothing else (no field,
  // no library) is noted at once and recorded by the next read. Anything else, a project the journal does not
  // hold, or verification on, is recorded at once.
  api.recordLater = (project, hint, held) => {
    if (later) settleLater();
    if (!root || root.ref !== project || dirty || strict()) { record(project, hint, held); return; }
    settled = false; pending = project; hinted(hint);
    if (dirty || !scope || scope.rest || scope.library || scope.fields.size || cellProofs(scope)) { sync(); return; }
    later = true;
  };
  api.settleLater = settleLater;
  const serialOf = new WeakMap();
  let serials = 0;
  function shadowSerial() {
    if (!root) return 0;
    let id = serialOf.get(root);
    if (!id) serialOf.set(root, id = ++serials);
    return id;
  }
  // The owner's side: the log of records and the shadow, to undo, redo and read states with. Nothing here settles an edit left
  // for later: the owner calls settleLater() first.
  return Object.freeze({api: Object.freeze(api),
    start: () => base, end, recordAt: pos => log[pos - base], records: (from = base, to = end()) => log.slice(from - base, to - base),
    cut: from => log.splice(from - base), dropFirst, prepend, extend, run, invert, elements, weigh, coppersOf, pourSizes, describe, read, changedDocuments, cursorAt,
    // The entries between two positions of the item journal, or null when it does not reach back that far.
    position: jend, entries: (from, to) => from < floor ? null : jlog.slice(from - jbase, to - jbase),
    node: () => root, shadowSerial, libraryRefs: () => root?.kids.get("library")?.refs || [], markLibraryShared() { const l = root?.kids.get("library"); if (l) l.shared = true; }, capture: (project, like) => build(project, "o", 0, "", null, like), shadowBytes: () => root ? contents(root) : 0, shadowGen: () => shadowGen, rootHash, prime,
    sync, syncTold, syncWaiting() { if (dirty || scope || owed) sync(); }, settleLater, hinted, addScope, compareAll, reconcile, noted: () => dirty || !!scope,
    // A mark was taken: what follows is an edit under way. / An undo or redo left the shadow equal to the live project.
    opened() { open = true; }, restored() { settled = true; open = false; },
    diskEpoch: () => diskEpoch, libraryVersion: () => libraryVersion, pause, activate, reset, dispose});
  }

  // The journal in front, and what every reader asks: a call goes to the journal of the project in front. Until the undo
  // store puts its own there (its script comes next) this one stands: it takes no project, and answers that it holds none.
  const none = () => {};
  let active = WaffleFixedJournal({...create().api, touch: none, record: none, recordLater: none, sync: none, peerPatch: (_p, fn) => fn?.()});
  const facade = {
    create,
    use(journal) { active = journal; globalThis.WaffleJournal = facade; },
    currentInstance: () => active,
    onLibraryChange(f) { libraryListeners.add(f); return () => libraryListeners.delete(f); },
    onPathReplay
  };
  for (const k of Object.keys(active)) facade[k] = (...args) => active[k](...args);
  const frozen = Object.freeze(facade);
  WaffleKernelHost.provide("journal", frozen);
  return frozen;
})();
