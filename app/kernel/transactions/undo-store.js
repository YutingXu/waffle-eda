"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
// WaffleUndoStore: undo for editor.js as per-object deltas. A step costs what it changed, and undo
// or redo patches the live project in place, so caches keyed by object identity (the canvas
// index, connectivity) only see the objects the step touched.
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
// Undo and redo replay records the store wrote: each puts back the value the shadow holds, so the
// live project equals the shadow afterwards with nothing left to compare. What comes back by identity was out
// of the project and may have changed meanwhile (a copy made with {...old} shares its lists and objects with
// it), so it is set to what the shadow holds, at the cost of what comes back: an element of a list as it is put
// back (play), a container (a document, an object field of one, the project) by seat(). An object whose value is
// right stays the same object. Whatever the editor changes after an undo (it keeps the display units) it
// declares like any other change. With verification on (below), the first sync after an undo or
// redo is a full comparison that must find nothing.
//
// States. history holds the states before each step: {pos} = the log position of that state.
// Undo reverts the log back to a state's position (record by record, in place) and moves those
// records to the redo entry ({recs}); redo re-applies them. Derived changes made without a step
// (live pours) stay in the log, so they belong to the step before them, as snapshots did. An
// edit after undo keeps the replaced redo states as an alternate branch (up to 8). Budget:
// preference history.undoBudgetMB (64), for what the steps and branches hold (the shadow is apart):
// branches go first, then the oldest steps; 500 steps max.
// history-panel.js labels steps from changes(a, b), lists branches() and compares project(state).
// Entries the editor made before this module loaded (whole-project JSON) are lifted once.
//
// Shared writers. What a function that several commands call changes beyond its caller's own objects, it says itself,
// where it writes it: wrote(hint, project). That joins the hint of the edit under way; from a listener that follows an
// edit it is recorded at once, behind that edit. A copy, a preview's stand-in or another project is not the
// journal's: nothing is noted.
// Undo, Redo, a branch switch, an outside change and a release start from a shadow that equals the live project: the
// first of them after an edit compares the whole project (compareAll), and what no hint named joins the last step.
//
// Outside changes. What somebody else puts into the project (a sheet read late, a file changed on disk) enters
// through reconcile(), without a step. The steps kept before it still undo and redo what they did and nothing
// else: in a list both changed, elements are found by identity and put back behind the element they stood behind
// (placed), and the steps up to the newest one that changed what the outside change also changed are dropped
// (yieldTo).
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
globalThis.WaffleUndoStore = (() => {
  // ==== The journal =====================================================================================
  const WaffleJournal = (() => {
  const SPLICE_MAX = 16;
  const G = globalThis;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
  const skip = v => v === undefined || typeof v === "function" || typeof v === "symbol";
  const isObj = v => v !== null && typeof v === "object";
  const js = v => { const s = JSON.stringify(v); return s === undefined ? "null" : s; };
  // What a value of the shadow takes. A container (a node) is measured from what it holds now.
  const size = v => typeof v === "string" ? 40 + v.length : v && typeof v === "object" ? 64 + (v.t ? contents(v) : v.bytes || 0) : 8;
  const contents = n => { let b = 0; for (const v of (n.kids || n.vals).values()) b += size(v); return b; };
  // Poured regions (pcbDrawing.pours) are replaced, not edited, by the pour engine and hold large
  // encoded copper: the shadow keeps their fields by reference ({sh: [key, value, ...]}), which
  // shares the strings with the live region instead of copying them into JSON. Against the budget, the
  // data (data) of the old regions records keep counts once each.
  // A region the pour engine holds as runs shares its copper (WafflePCBPours.copperOf: runs shared by
  // every version of the island) in place of its data text, which is never joined here. The budget
  // counts the distinct runs every retained record holds (Undo, Redo, alternate branches), each once,
  // whether or not the live board still holds them (copperHeld; the engine names the runs and their
  // sizes, copperRunSizes); a record itself counts only its fields.
  const P = () => G.WafflePCBPours;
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
  const libraryListeners = new Set();
  let instanceSeq = 0;
  // The change journal of one project. host, what its owner is told (each optional):
  //   verify()         whether every declared sync is checked by a full one ("throw": a difference throws)
  //   waiting()        a change waits to be recorded (touch): call syncWaiting() when idle
  //   recording()      it is being recorded now
  //   captured(first)  a shadow of the whole project was made; first: there was none
  //   weigh(records)   new records, before the versions move
  //   recorded(records) and once they stand in the log
  function create(host = {}) {
  const epochBase = (instanceSeq++) * 1000000;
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
    const v = r.t === "s" ? null : valuesOf(r), out = [], came = [];
    for (const x of v ? [v.before] : r.removed.map(op => op[2])) poursIn(x, out);
    for (const x of v ? [v.after] : r.inserted.map(op => op[2])) poursIn(x, came);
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
  const H21 = 2097152;
  const pack = (a, b) => (a >>> 0) * H21 + ((b >>> 0) & (H21 - 1));
  function hstr(s, h = 0) {
    let a = 0x811c9dc5 ^ (h % H21), b = 0x9747b28c ^ Math.floor(h / H21);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 0x5bd1e995); b ^= b >>> 15; }
    return pack(a ^ s.length, b);
  }
  function mix(h, x) {
    let a = Math.floor(h / H21) | 0, b = (h % H21) | 0;
    const xa = Math.floor(x / H21) | 0, xb = (x % H21) | 0;
    a = Math.imul(a ^ xa, 16777619) ^ Math.imul(xb + 0x165667b1, 0x27d4eb2d); a ^= a >>> 13;
    b = Math.imul((b ^ xb) + xa, 0x5bd1e995); b ^= b >>> 15; b = Math.imul(b ^ (a >>> 7), 0x85ebca6b);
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
  const valHash = v => typeof v === "string" ? hstr(v) : v?.table ? v.hash : v?.sh ? (v.hash ??= shHash(v)) : v?.t ? nodeHash(v) : hstr(js(v));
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
  const liveTables=new WeakMap(), editValues=new WeakMap(), tableValues=new WeakSet();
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
  function elementEdit(n,ref,before,after,tableEdit,offset) {
    /** @type {{t:string,node:any,ref:any,before?:any,after?:any,tableEdit?:any,cellOffset?:number,peer?:boolean}} */
    const r={t:"e",node:n,ref,...(tableEdit&&{tableEdit})};
    if(!before?.table && !after?.table)return {...r,before,after};
    if(offset!==undefined)r.cellOffset=offset;
    editValues.set(r,{before,after});
    return Object.defineProperties(r,{
      before:{enumerable:true,get:()=>snapshotJSON(before)},after:{enumerable:true,get:()=>snapshotJSON(after)}
    });
  }
  const valuesOf=r=>editValues.get(r)||r;
  function captureCell(n,item,was,proof) {
    if(!proof || !was?.table)return null;
    const state=tableState(item),known=liveTables.get(item);
    if(!state || known?.value!==was || known.state!==proof.prior || proof.next!==state || itemFrame(item)!==was.frame)return null;
    const change=G.WaffleTableData?.cellTransition(proof.prior,state);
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
    const state = G.Waffle?.wireStretchState?.(item);
    if (state) wireShadow.set(item, state); else wireShadow.delete(item);
    return state;
  }
  function playWire(item, state) {
    G.Waffle?.restoreWireStretch?.(item, state);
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
    let j = js(e);
    if (j === was) { if (isWire(n, e) && wireShadow.has(e)) captureWire(e); return was; }
    // The recovery draft's cache may already hold this item's text (it read the board first): the shadow
    // keeps that string instead of an equal copy.
    if (n.doc && n.path === "items") { const s = G.WaffleSaveCache?.textOf?.(e); if (s === j) j = s; }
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
      if (n.sh && V[i]?.sh) { if (!sameShallow(e, V[i])) { const v = shallowOf(e); out.push({t: "e", node: n, ref: e, before: V[i], after: v}); V[i] = v; leaf(n, i); } continue; }
      const j = element(n,e,V[i]);
      if (j !== V[i]) { out.push(captureElementEdit(n,e,V[i],j)); V[i] = j; leaf(n, i); }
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
    const v = n.vals[i], held = typeof v === "string" ? v.includes('"locked":true') : !!v?.table && v.shell.includes('"locked":true');
    if (held) n.locked.add(n.refs[i]); else n.locked.delete(n.refs[i]);
  }
  function lockedOf(n) {
    if (!n.locked) { n.locked = new Set(); for (let i = 0; i < n.vals.length; i++) holdLock(n, i); }
    return n.locked;
  }
  // What an edit, asked before it is recorded, did to locked objects: [{before, after}], after null for one that left
  // its document. With a hint it reads the locked objects the hint names; without one, or when a list changed in a way
  // the names do not explain, every locked object of the list. Nothing is locked: it reads nothing.
  function lockedChanges(hint) {
    const L = root?.kids.get("documents"), out = [];
    if (L?.t !== "l") return out;
    const named = hint && new Map();
    if (hint) for (const h of [hint, told].flat(2)) if (h?.doc) named.set(h.doc, [...(named.get(h.doc) || []), ...(h.items || [])]);
    for (const d of L.vals) {
      const n = d?.kids?.get("items"), doc = d?.ref;
      if (n?.t !== "a" || named && !named.has(doc)) continue;
      const locked = lockedOf(n);
      if (!locked.size) continue;
      const told = named && declaredItems(doc, named.get(doc)), here = told ? null : new Set(doc.items);
      let byId;
      for (const [e, present] of told ? told.items : [...locked].map(e => [e, here.has(e)])) {
        if (!locked.has(e)) continue;
        const was = n.vals[place(n, e)];
        if (present && js(e) === (was.table ? snapshotJSON(was) : was)) continue;
        out.push({before: parse(was), after: present ? e : (byId ??= new Map(doc.items.map(i => [i?.id, i]))).get(e.id) ?? null});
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
    const tables = G.WaffleTableData;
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
    out.push({t: "s", node: n, removed, inserted});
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
    const map = rem.length + ins.length > SPLICE_MAX ? new Map(list.map((e, i) => [e, i])) : null;
    const find = e => map ? map.get(e) ?? -1 : list.indexOf(e), byPlace = (a, b) => a[0] - b[0];
    const move = (op, i, left) => { const to = [i, op[1], op[2], left], wire = wireSplices.get(op); if (wire) wireSplices.set(to, wire); return to; };
    rem = rem.map(op => { const i = find(op[1]); if (i < 0) throw Error("undo: an object is missing from its list"); return move(op, i, list[i - 1]); }).sort(byPlace);
    const kept = new Int32Array(list.length + 1);   // how many of the first i elements stay
    for (let i = 0, r = 0; i < list.length; i++) { const goes = rem[r]?.[0] === i; if (goes) r++; kept[i + 1] = kept[i] + (goes ? 0 : 1); }
    const runs = [];
    for (const op of ins) {
      if (runs.length && op[3] === runs.at(-1)[1].at(-1)[1]) { runs.at(-1)[1].push(op); continue; }
      let left = op[3];
      while (left !== undefined && find(left) < 0) left = outsideLeft.get(left);
      runs.push([left === undefined ? 0 : kept[find(left) + 1], [op]]);
    }
    let came = 0;
    return [rem, runs.sort(byPlace).flatMap(([at, ops]) => ops.map(op => move(op, at + came++, op[3])))];
  }

  // project: the live project (the editor's), when it may differ from the shadow's. held: as in reconcile().
  function sync(project, held) {
    if (project) pending = project;
    if (!dirty && !scope && !owed && root && root.ref === (pending || root.ref)) return;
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
    for (const r of out) { journal(r, 1); stackEdit(r); }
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
      const left = r.node.t === "l" && new Set(r.removed.map(op => op[2])), moved = left && new Set(r.inserted.map(op => op[2]).filter(v => left.has(v)));
      for (const op of [...r.removed, ...r.inserted]) w += 24 + (moved && moved.has(op[2]) ? 0 : held(op[2])) + stretchSize(wireSplices.get(op));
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
    const v = typeof text === "string" ? JSON.parse(text) : text.table ? tableObject(text) : fromShallow(text);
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
    for (let k = lo; k < libraryLog.length; k++) if (!out.has(libraryLog[k][1])) out.set(libraryLog[k][1], libraryLog[k][2]);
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
        if (typeof v !== "string" || id != null && v.includes('"id":' + JSON.stringify(id))) continue;
        let other;
        try { other = JSON.parse(v)?.id; } catch { other = undefined; }
        if (other != null) ids.push(other);
      }
    };
    if (r.t === "e") { const {before, after} = valuesOf(r); add(r.ref, [before, after]); }
    else for (const op of [...r.removed, ...r.inserted]) add(op[1], [op[2]]);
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
  const partValue = v => typeof v === "string" && v.includes('"kind":"part"');
  function sheetTreeValue(value) {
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
    if (r.t === "r" || r.t === "s" && r.node.t === "l" || r.t === "k" && (!r.node.doc || r.node.doc === r.node && r.key === "items")) return gap();
    const n = r.node, d = n.doc?.ref;
    if (!d || n.path !== "items" || r.t === "k") {
      const pour = n.sh || r.t === "k" && (n.path === "pcbDrawing" ? WaffleCopper.isDerived(r.key) : n.path === "" && r.key === "sourcePourSignature");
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
          libraryLog.push([libraryVersion, r.ref, typeof was === "string" ? was : undefined]);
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
    const [rem, ins] = dir > 0 ? [r.removed, r.inserted] : [r.inserted, r.removed];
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
    const host = revisionHost || globalThis.WaffleNavHost;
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
    const objects = globalThis.WaffleSchObjects, old = cache.sheets.get(doc);
    const geometry = old && old.items === doc.items && old.count === doc.items.length && old.source === doc.sourceName && old.objects === objects;
    if (!v) {
      if (geometry && !old.v && old.rev === rev && old.defs === defs) return old;
      const e = {items:doc.items, count:doc.items.length, source:doc.sourceName, objects, rev, defs, projectCache:cache};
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
    const e = {items:doc.items, count:doc.items.length, source:doc.sourceName, objects, deps, v, projectCache:cache};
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
      if(was?.table)ids.add(was.id);
      if (typeof was === "string" && !was.includes('"id":' + JSON.stringify(ref.id))) { try { ids.add(JSON.parse(was).id); } catch { return {seq, ids: null, items: null}; } }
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
    for (const e of first.values()) if (e.was !== undefined || e.present) sides.push(e);
    return {seq, sides};
  }
  // As changed(): an unrecorded edit is recorded first.
  function changedSides(doc, since, limit) {
    if (dirty || scope) sync();
    return recordedSides(doc, since, limit);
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
        for (const [, ref, val] of r.removed) {
          const s = m.get(ref);
          if (s) s.now = false; else m.set(ref, {was: true, now: false, val});
        }
        for (const [, ref] of r.inserted) {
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
          const id = typeof s.val === "string" ? s.val.includes('"id":' + JSON.stringify(ref.id)) && ref.id : s.val?.table ? s.val.id : null;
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
      if (!present || typeof was !== "string" || !matches(JSON.parse(was), item)) return false;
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
            for (const k of new Set([item.ref, item.name])) {
              if (typeof k !== "string" || !k) continue;
              const ids = entry.named.get(k);
              if (seen.has(k) || ids && (ids.size > 1 || ids.size === 1 && !ids.has(item.id))) { ordered = false; break; }
              seen.add(k);
            }
            if (!ordered) break;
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
    const labelled = entry.labels.get(id), now = item ? [item.ref, item.name].filter(v => typeof v === "string" && v) : [];
    if (labelled) for (const k of labelled) { const s = entry.named.get(k); if (s && s.delete(id) && !s.size) entry.named.delete(k); }
    if (now.length) { entry.labels.set(id, now); for (const k of now) { let s = entry.named.get(k); if (!s) entry.named.set(k, s = new Set()); s.add(id); } }
    else if (labelled) entry.labels.delete(id);
    if (after === "part") { entry.parts.set(id, item); entry.components = null; }
    else if (entry.parts.delete(id)) entry.components = null;
    // The parts of each definition, by the definition each part was last seen with.
    const was = entry.defs.get(id), def = after === "part" ? item.def : undefined;
    if (was !== undefined && (was !== def || entry.uses.get(was)?.get(id) !== item)) {
      const m = entry.uses.get(was);
      if (m) { m.delete(id); if (!m.size) entry.uses.delete(was); }
    }
    if (def === undefined) { entry.defs.delete(id); return; }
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
      const [rem, ins] = placed(r.node, r.node.refs, ...(dir > 0 ? [r.removed, r.inserted] : [r.inserted, r.removed]));
      if (dir > 0) { r.removed = rem; r.inserted = ins; } else { r.inserted = rem; r.removed = ins; }
    }
    journal(r, dir);
    const came = broughtBack(r, dir);
    for (const n of came) seat(n);
    if (r.t === "e") {
      const n=r.node,i=indexOf(n,r.ref),{before,after}=valuesOf(r);
      const to=dir>0?after:before,from=dir>0?before:after;
      if (i < 0) throw Error("undo: an object is missing from its list");
      const known=liveTables.get(r.ref),tables=G.WaffleTableData;
      if(r.cellOffset!==undefined && tables && from===n.vals[i] && known?.value===from && known.state===r.ref.widget.state){
        const edit=r.tableEdit,old=dir>0?edit.before:edit.after,next=dir>0?edit.after:edit.before;
        const state=tables.replayCell(known.state,r.cellOffset,old,next&&JSON.parse(next));
        r.ref.widget={...r.ref.widget,state};liveTables.set(r.ref,{state,value:to});
      } else patch(r.ref,to);
      if (isWire(n, r.ref)) playWire(r.ref, wireEdits.get(r)?.[dir > 0 ? 1 : 0]);
      n.vals[i]=to;leaf(n,i);return;
    }
    if (r.t === "s") {
      const n = r.node, [rem, ins] = dir > 0 ? [r.removed, r.inserted] : [r.inserted, r.removed];
      for (const op of ins) {
        if (n.t === "a" && isObj(op[1]) && (op[2]?.table || (typeof op[2] === "string" ? JSON.stringify(op[1]) !== op[2] : op[2]?.sh && !sameShallow(op[1], op[2])))) patch(op[1], op[2]);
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
  // A record under a board's doc.stackup: stackup.js caches key on the stack's revision.
  function stackEdit(r) {
    if (r.t === "r" || !r.node.doc) return;
    const n = r.node;
    if (n.path === "stackup" || n.path.startsWith("stackup.") || r.t === "k" && n.path === "" && r.key === "stackup") G.WaffleStackup?.touch?.(n.doc.ref);
  }
  // held: false when nothing outside the store held what the records put back (a project built from text).
  function run(recs, dir, held = true) {
    index = new Map();
    if (dir > 0) for (const r of recs) { play(r, 1); stackEdit(r); }
    else for (let i = recs.length - 1; i >= 0; i--) { play(recs[i], -1); stackEdit(recs[i]); }
    index = new Map();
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
    return r.t === "s" && r.node.t === "l" ? (dir > 0 ? r.inserted : r.removed).map(op => op[2]).filter(v => v?.t) : NOTHING;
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
    if(r.t==="s")return {...r,removed:r.inserted,inserted:r.removed};
    return {...r,before:r.after,after:r.before,kb:r.ka,ka:r.kb};
  }
  // Records what somebody else put into the project (fn does it), without a step. held: a drag that goes on over it, so that what
  // the drag moved is neither compared nor recorded. cold: no reader has needed a baseline. Returns the records, or null.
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
        for (const op of r.removed) outsideLeft.set(op[1], op[3]);
      }
      // Adding another loaded document invalidates hierarchy users. Its library geometry is unchanged.
      if (documentsOnly && r.t === "s" && r.node === documents) gap(false);
      else journal(r, 1);
      stackEdit(r);
    }
    diskEpoch++;
    return out;
  }
  const elements = r => r.t === "e" ? [r.ref] : r.t === "s" ? [...r.removed, ...r.inserted].map(op => op[1]) : [];
  const docInfo = d => d ? {id: d.ref.id, name: d.ref.name || "", kind: d.ref.kind || ""} : null;
  const parse = v => typeof v==="string"?JSON.parse(v):v?.table?tableObject(v):v?.sh?fromShallow(v):v&&typeof v==="object"?v.ref:v;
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
      for(const op of r.removed){const e=at(r.node,op[1]);if(!("before" in e))e.before=op[2];e.after=undefined;e.onlyCells=false;}
      for(const op of r.inserted){const e=at(r.node,op[1]);if(!("before" in e))e.before=undefined;e.after=op[2];e.onlyCells=false;}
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
        if(e.before===e.after || e.onlyCells && e.cellSteps>1 && e.before.hash===e.after.hash &&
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
        if (n.t === "l") { const [goes, comes] = dir > 0 ? [r.removed, r.inserted] : [r.inserted, r.removed]; for (const op of goes) note(n, op[1], op[1]?.id, true, false); for (const op of comes) note(n, op[1], op[1]?.id, false, true); }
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
    for (const [n, s] of slots) if (!spliced.has(n)) for (const x of s.values()) if (x.from !== x.to) docs.add(x.doc);
    // A list that gained or lost elements on the way (an object replaced under its id, one that came and
    // went) is compared as a whole: its values as the records leave them, against the shadow's.
    const same = (a, b) => a === b || isObj(a) && isObj(b) && !a.t && !b.t && valHash(a) === valHash(b);
    for (const n of spliced) {
      if (docs.has(n.doc.ref.id)) continue;
      const refs = n.refs.slice(), vals = n.vals.slice();
      let at = null;
      const put = (r, dir) => {
        if (r.node !== n) return;
        if (r.t === "s") { const rem = dir < 0 ? r.inserted : r.removed, ins = dir < 0 ? r.removed : r.inserted; edit(refs, rem, ins, 1); edit(vals, rem, ins, 2); at = null; return; }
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
    return typeof v === "string" ? v : undefined;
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
        const [rem, ins] = placed(n, view.refs, ...(dir < 0 ? [r.inserted, r.removed] : [r.removed, r.inserted]));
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
        out = v.vals.map((entry,i) => entry === n.vals[liveIndex.get(v.refs[i])] ? v.refs[i] : value(entry));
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
  const api = {touch, record, sync: p => sync(p), wrote, isCleanFolder: p => !root && !pending && cleanFolder === p, tableCellEdit, tableItemSnapshot,
    root: () => root?.ref ?? pending, changed, recordedChanges, recordedSides, placedItems, declaredItems, lockedChanges, changedSides, documentKeyVersions, itemEdits, onlyRecordedItemUpdates, orderedItemChanges, documentItems, recordedItems, placeOf, partsOf, trackOverview, documentVersions, projectDocumentVersions, verifiedDocumentVersion, verifiedDocumentVersions, sheetEntry, duringEdit, hierarchyVersion, definitionVersion, definitionsChanged, familyVersion: () => familyVersion, elementText, peerPatch, find,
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
    dragging, unrecorded: () => dirty || !!scope && !later, outer: () => outer, libraryVersion: () => libraryVersion, libraryChanges, reconciledVersion: () => diskEpoch,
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
  const settles = new Set(["wrote", "dragging", "unrecorded", "root", "outer", "libraryVersion", "isCleanFolder"]);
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
  // The owner's side: the log of records and the shadow, to undo, redo and read states with. Nothing here settles an edit left
  // for later: the owner calls settleLater() first.
  return Object.freeze({api: Object.freeze(api),
    start: () => base, end, recordAt: pos => log[pos - base], records: (from = base, to = end()) => log.slice(from - base, to - base),
    cut: from => log.splice(from - base), dropFirst, prepend, extend, run, invert, elements, weigh, coppersOf, pourSizes, describe, read, changedDocuments, cursorAt,
    // The entries between two positions of the item journal, or null when it does not reach back that far.
    position: jend, entries: (from, to) => from < floor ? null : jlog.slice(from - jbase, to - jbase),
    node: () => root, capture: (project, like) => build(project, "o", 0, "", null, like), shadowBytes: () => root ? contents(root) : 0, shadowGen: () => shadowGen, rootHash, prime,
    sync, syncTold, syncWaiting() { if (dirty || scope || owed) sync(); }, settleLater, hinted, addScope, compareAll, reconcile, noted: () => dirty || !!scope,
    // A mark was taken: what follows is an edit under way. / An undo or redo left the shadow equal to the live project.
    opened() { open = true; }, restored() { settled = true; open = false; },
    diskEpoch: () => diskEpoch, libraryVersion: () => libraryVersion, counts: () => ({...vs}), pause, activate, reset, dispose});
  }

  // The journal in front, and what is told of every one of them.
  let active = null;
  return {
    create,
    use(journal) { active = journal; },
    currentInstance: () => active,
    onLibraryChange(f) { libraryListeners.add(f); return () => libraryListeners.delete(f); }
  };
  })();

  // ==== The undo steps ==================================================================================
  const MAX_STEPS = 500, MAX_BRANCHES = 8;
  const G = globalThis, now = () => Date.now();
  // A preference read once the preferences have loaded, then followed by their change event (a read per
  // edit would cost the edit more than the rest of the journal's bookkeeping).
  function followed(key, fallback) {
    let known = false, value;
    return () => {
      if (known) return value;
      const P = G.WafflePrefs, v = G.WafflePref?.get?.(key, fallback);
      if (typeof P?.on === "function") { known = true; value = v; P.on(key, e => { if (e?.key === key) value = e.value ?? fallback; }); }
      return v;
    };
  }
  const budgetMB = followed("history.undoBudgetMB", 64), verifyHints = followed("history.verifyHints", false);
  const budget = () => Math.max(4, +budgetMB() || 64) * 1048576;
  const strict = () => G.ATRIUM_UNDO_VERIFY ?? G.process?.env?.ATRIUM_UNDO_VERIFY ?? verifyHints();
  const listeners = new Set(), authoredListeners = new Set();
  const emit = () => { for (const f of listeners) try { f(); } catch (e) { G.console?.error?.(e); } };

  // What one instance holds. S.J is its journal (the owner's side of it, WaffleJournal.create).
  const state = () => ({
    J: null, H: null, F: null, branches: [], seq: 0, disposed: false,
    // liveFrom: the log position the last Undo or Redo left; what comes after it was derived since.
    liveAct: null, action: null, liveFrom: -1, liveState: null, motionSince: null, motionEnd: 0,
    logBytes: 0, logCopper: null, lastDropped: undefined, trimOwed: null, serials: 0, rejecting: 0,
    timer: 0, touchIdle: 0, warm: false, warming: 0, warmIdle: false, owedHash: null, framed: false, verified: 0, mismatch: 0,
    lifted: new WeakSet(), legacyMade: false
  });

  // ---- what the steps hold ------------------------------------------------------------------------
  // Adds (d = 1) or takes out (d = -1) the runs of a record's coppers in an account {refs, bytes}: each
  // run counted while any record in the account holds it.
  function countCopper(S, a, r, d, redo) {
    for (const c of S.J.coppersOf(r, redo)) S.J.pourSizes(c, (run, n) => {
      const k = (a.refs.get(run) || 0) + d;
      if (k > 0) a.refs.set(run, k); else a.refs.delete(run);
      if (d > 0 && k === 1) a.bytes += n; else if (d < 0 && k === 0) a.bytes -= n;
    });
  }
  // The log's account, kept as records come and go: an edit adds its own records (counted here, on the
  // next read), and records cut from the log's end (undo) or dropped from its start (trim) are taken out
  // where they leave. It is counted afresh only for a new log or one extended at its start (lift).
  //   to: the absolute position up to which the log's records are counted
  function logHeld(S) {
    const {J} = S, a = S.logCopper ??= {to: J.start(), refs: new Map(), bytes: 0}, end = J.end();
    for (let i = Math.max(J.start(), a.to); i < end; i++) countCopper(S, a, J.recordAt(i), 1);
    a.to = end;
    return a;
  }
  // Records leaving the log from absolute position `from` on (its end when cut, its start when dropped):
  // out of its account if they were counted.
  function logReleases(S, from, recs, cut) {
    const a = S.logCopper;
    if (!a) return;
    for (let i = 0; i < recs.length && from + i < a.to; i++) countCopper(S, a, recs[i], -1);
    if (cut) a.to = Math.min(a.to, from);
  }
  // The copper the retained records hold: {bytes, drop(recs)}, bytes the size of the distinct runs of
  // every record of the log, the Redo states and the alternate branches; drop(recs) takes records of the
  // Redo states or branches that are no longer retained out (the log's own leave through logReleases).
  // The log's part is kept (logHeld); the Redo states and branches, usually none, are counted here.
  function coppersIn(S, recs) { const l = []; for (const r of recs) for (const c of S.J.coppersOf(r, true)) l.push(c); return l; }
  function copperHeld(S) {
    const {J} = S, kept = logHeld(S), more = new Map();   // run -> [count, size] for the Redo states and branches
    const each = (recs, d) => {
      for (const r of recs || []) for (const c of J.coppersOf(r, true)) J.pourSizes(c, (run, n) => {
        const e = more.get(run), k = (e ? e[0] : 0) + d;
        if (k > 0) more.set(run, [k, n]); else more.delete(run);
      });
    };
    // (The records of a Redo state or a branch are listed once, and again where jump() or cutTo() adds to them.)
    const count = list => { for (const c of list) J.pourSizes(c, (run, n) => { const e = more.get(run); more.set(run, [(e ? e[0] : 0) + 1, n]); }); };
    if (S.F) for (const f of S.F) if (f.recs) count(f.coppers ??= coppersIn(S, f.recs));
    for (const br of S.branches) count(br.coppers ??= coppersIn(S, branchRecs(br)));
    // A run held both by the log and by a Redo state or branch counts once.
    const bytes = () => {
      let b = kept.bytes;
      for (const [run, e] of more) if (!kept.refs.has(run)) b += e[1];
      return b;
    };
    return {get bytes() { return bytes(); }, drop: recs => each(recs, -1)};
  }
  // The same bytes counted from every retained record, with nothing kept (a test compares the two).
  function copperCounted(S) {
    const a = {refs: new Map(), bytes: 0};
    for (const r of S.J.records()) countCopper(S, a, r, 1);
    for (const r of [...(S.F || []).flatMap(f => f.recs || []), ...S.branches.flatMap(branchRecs)]) countCopper(S, a, r, 1, true);
    return a.bytes;
  }
  const branchRecs = br => [...(br.ancestry || []), ...br.trees.flatMap(t => t.recs || [])];
  const recsBytes = (S, recs) => recs.reduce((a, r) => a + S.J.weigh(r), 0);
  // The records' own bytes (copper apart): the steps, the Redo states and the branches. The shadow is no part of the
  // budget: dropping steps cannot free it, so a project larger than the budget would keep one step (#817).
  function recordBytes(S) {
    let b = S.logBytes;
    if (S.F) for (const f of S.F) if (f.recs) b += f.bytes ??= recsBytes(S, f.recs);
    for (const br of S.branches) b += br.bytes;
    return b;
  }
  const historyBytes = S => recordBytes(S) + copperHeld(S).bytes;

  // ---- turns: recording when idle, and hashes ahead of the marks -------------------------------------
  // A change waits to be recorded (the journal's touch): when idle (idle.js: requestIdleCallback, or in WebKit after
  // input and frames have stopped), at most 400 ms later.
  function recordSoon(S) {
    if (S.timer || typeof setTimeout !== "function") return;
    const run = () => { G.clearTimeout?.(S.timer); S.timer = 0; if (S.touchIdle) { G.WaffleIdle?.cancel?.(S.touchIdle); S.touchIdle = 0; } S.J.syncWaiting(); };
    const I = G.WaffleIdle;
    if (!I) { S.timer = setTimeout(run, 30); return; }
    S.touchIdle = I.idle(run, {timeout: 400}); S.timer = setTimeout(() => { if (S.touchIdle) { I.cancel(S.touchIdle); S.touchIdle = 0; } run(); }, 400);
  }
  // Warm-up: the locked objects and every element's hash, in idle slices; marks store root hashes from then on.
  function prime(S, deadline) { const done = S.J.prime(deadline); if (done) S.warm = true; return done; }
  function warmLater(S) {
    S.warm = false;
    if (S.warming || typeof setTimeout !== "function") return;
    // Only while there is a shadow left to hash (a reset or an unloaded project stops it).
    // A callback that timed out (no idle period came) hashes for 4 ms instead of the deadline's none.
    const I = G.WaffleIdle, step = d => {
      S.warming = 0; S.warmIdle = false;
      if (d?.didTimeout) { const clock = () => G.performance?.now?.() ?? Date.now(), end = clock() + 4; d = {timeRemaining: () => end - clock()}; }
      if (S.J.node() && !S.warm && !prime(S, d)) warmLater(S);
    };
    S.warmIdle = !!I;
    S.warming = I ? I.idle(step, {timeout: 4000}) : setTimeout(() => step({timeRemaining: () => 8}), 50);
  }
  function cancelTimers(S) {
    G.clearTimeout?.(S.timer); S.timer = 0;
    if (S.touchIdle) { G.WaffleIdle?.cancel?.(S.touchIdle); S.touchIdle = 0; }
    if (S.warming) {
      if (S.warmIdle) G.WaffleIdle?.cancel?.(S.warming);
      else G.clearTimeout?.(S.warming);
      S.warming = 0; S.warmIdle = false;
    }
  }
  const markHash = S => S.warm ? S.J.rootHash() : null;
  // The restored project's hash against the state's. For an editor that asks for marks in its frames
  // (prepareMark) it is compared in the frame after the undo or redo, provided nothing changed the shadow
  // since, as reading the hash costs the restore more than the rest of its bookkeeping; with verification
  // on, and for any other caller, at once.
  function checkHash(S, state) {
    const {J} = S;
    if (!S.warm || state?.hash == null || !J.node() || state.diskEpoch !== J.diskEpoch()) return;
    if (S.framed && !strict()) { S.owedHash = {state, root: J.node(), gen: J.shadowGen()}; return; }
    compareHash(S, state);
  }
  function settleHash(S) {
    const o = S.owedHash, {J} = S;
    S.owedHash = null;
    if (o && o.root === J.node() && o.gen === J.shadowGen() && S.warm && o.state.diskEpoch === J.diskEpoch()) compareHash(S, o.state);
  }
  function compareHash(S, state) {
    S.verified++;
    const h = S.J.rootHash();
    if (h === state.hash) return;
    S.mismatch++;
    const msg = "undo: the restored project differs from the saved state (hash " + h + " ≠ " + state.hash + ")";
    if (strict() === "throw") throw Error(msg);
    G.console?.error?.(msg);
  }

  // ---- records there and back ----------------------------------------------------------------------
  function authored(S, out, dir, restored = false) {
    if (S.rejecting || !out.length || !authoredListeners.size) return;
    for (const fn of authoredListeners) try { fn(out, dir, S.J.node()?.ref, S.liveAct?.action, restored); }
    catch (error) { G.console?.error?.(error); }
  }
  function replay(S, recs, dir, held) { S.J.run(recs, dir, held); authored(S, recs, dir, true); }
  // Cut the log back to an absolute position, reverting what follows; returns the records cut.
  function cutTo(S, pos) {
    const from = Math.max(S.J.start(), pos), recs = S.J.cut(from);
    logReleases(S, from, recs, true);
    // A journal position can be reused after Undo. Move any branch whose shared
    // history was cut onto the remaining prefix, saving its removed ancestry.
    for (const branch of S.branches) if (branch.anchor > pos) {
      const ancestry = recs.slice(0, branch.anchor - pos);
      branch.ancestry = ancestry.concat(branch.ancestry); branch.coppers = undefined;
      branch.bytes += recsBytes(S, ancestry);
      branch.anchor = pos;
      branch.fork.pos = undefined;
    }
    replay(S, recs, -1);
    S.logBytes -= recsBytes(S, recs);
    return recs;
  }
  function append(S, recs, held) { replay(S, recs, 1, held); S.logBytes += recsBytes(S, recs); S.J.extend(recs); }

  // A disk or hydration update becomes part of the shadow without adding an undo step.
  // Keep the existing owner nodes so journal records for other documents still replay.
  // fields: project fields fn may write, by name, or true for all but the documents and the library.
  // held: the mark of a drag that goes on over a change to nothing it holds (a sheet read late). What the drag has moved
  // so far is neither compared nor recorded: it is the step made of that mark, or is put back.
  // Returns how many Undo and Redo steps the change cost (yieldTo).
  /**
   * @param {any} S
   * @param {Project} project
   * @param {() => void} fn
   * @param {{doc?: WaffleDocument, library?: boolean | Array<object | string>, structureChanged?: boolean, fields?: true | string[], held?: any}} [options]
   */
  function reconcile(S, project, fn, options) {
    const out = S.J.reconcile(project, fn, options, !S.H && !S.F);
    if (!out) return 0;
    const lost = yieldTo(S, out);
    keepMark(S, options?.held);
    return lost;
  }
  // A drag's mark outlasts the records before it: where they went, its step starts at the first one left.
  function keepMark(S, held) { if (held && held.pos < S.J.start()) { held.pos = S.J.start(); held.hash = null; } }
  const inLibrary = r => !r.node?.doc && r.node?.path === "library", ofLibrary = r => r.t === "s" && inLibrary(r);
  // What a record changed, as paths from the project: a field, or elements of a list by id (the list, when one has none).
  function touches(S, r) {
    if (r.t === "r") return [""];
    const at = (r.node.doc ? "/documents/" + r.node.doc.ref.id : "") + (r.node.path && "/" + r.node.path.replaceAll(".", "/"));
    if (r.t === "k") return r.before === r.after ? [] : [at + "/" + r.key];
    const all = S.J.elements(r);
    return all.every(e => e?.id != null) ? all.map(e => at + "/" + e.id) : [at];
  }
  // Undo and Redo stop at the newest step that changed what an outside change (out) also changed: the step would bring
  // back a value, or take away an object, that is no longer its own. A definition the outside change brings or uses
  // (held) belongs to the project from now on: the steps that added or removed it leave it, at no cost, and the ones that
  // edited it still undo and redo the edit. Where a step knew another object under that id, Undo stops too.
  // Returns how many steps are dropped.
  function yieldTo(S, out) {
    const {J, H, F, branches} = S, log = J.records(), base = J.start();
    const hit = new Set(), over = new Set(), held = new Set(), came = new Set(), up = p => p.slice(0, p.lastIndexOf("/"));
    for (const r of out) {
      for (const path of touches(S, r)) { hit.add(path); for (let p = path; p;) over.add(p = up(p)); }
      for (const e of r.t === "s" ? r.inserted.map(op => op[1]) : J.elements(r)) {
        if (ofLibrary(r)) { held.add(e?.id); came.add(e?.id); }
        for (const item of e?.items || [e]) if (item?.kind === "part") held.add(item.def);
      }
    }
    for (const r of out) if (ofLibrary(r)) for (const op of r.removed) { held.delete(op[1]?.id); came.delete(op[1]?.id); }
    const other = new Set();   // the records that knew another object under a held id
    if (held.size) {
      const library = J.node().kids.get("library");
      // What stands under the held ids before a record of the library and after it.
      const sides = r => (r.t === "e" ? [[r.ref], [r.ref]] : [r.removed, r.inserted].map(ops => ops.map(op => op[1])))
        .map(list => new Map(list.filter(e => held.has(e?.id)).map(e => [e.id, e])));
      // defs: the object each held id stands for, followed from now one record at a time (null: none was there, the change
      // brought one).
      const follow = (defs, r, dir) => {
        if (!inLibrary(r)) return defs;
        const [from, to] = dir > 0 ? sides(r) : sides(r).reverse(), next = new Map(defs);
        for (const id of [...from.keys(), ...to.keys()]) if (defs.has(id)) {
          if (defs.get(id) && defs.get(id) !== (from.get(id) || to.get(id))) other.add(r);
          next.set(id, to.get(id) || from.get(id));
        }
        return next;
      };
      const along = (defs, recs) => recs.reduce((d, r) => follow(d, r, 1), defs), redo = (F || []).slice().reverse().flatMap(s => s.recs || []);
      let defs = new Map(library?.refs.filter(e => held.has(e?.id)).map(e => [e.id, came.has(e.id) ? null : e]));
      along(defs, redo);
      for (let i = log.length; i >= 0; i--) {
        for (const br of branches) if (br.anchor === base + i) along(defs, branchRecs(br));
        if (i) defs = follow(defs, log[i - 1], -1);
      }
      for (const r of [log, redo, ...branches.map(branchRecs)].flat()) if (ofLibrary(r)) {
        const [was, is] = sides(r), own = op => !held.has(op[1]?.id) || was.has(op[1].id) && is.has(op[1].id);
        if (was.size || is.size) { r.removed = r.removed.filter(own); r.inserted = r.inserted.filter(own); library.shared = true; }
      }
    }
    const taken = path => { if (over.has(path)) return true; for (let p = path; p; p = up(p)) if (hit.has(p)) return true; return false; };
    const clash = r => other.has(r) || touches(S, r).some(taken);
    const at = log.findLastIndex(clash) + 1, drop = (list, n) => list?.splice(0, n).length || 0;
    let lost = 0;
    if (at) {
      lost = drop(H, H?.filter(s => s.pos < base + at).length);
      dropBefore(S, H?.length ? H[0].pos : base + at);
    }
    // (A redo state further on is reached through the nearer ones, which come last.)
    lost += drop(F, F && F.findLastIndex(s => s.recs?.some(clash)) + 1);
    for (let i = branches.length - 1; i >= 0; i--) if (branchRecs(branches[i]).some(clash)) branches.splice(i, 1);
    if (lost) { S.liveState = null; emit(); }
    return lost;
  }

  // ---- states ------------------------------------------------------------------------------------
  // A state before an edit (editor snapshot()). Cheap unless a change is still unrecorded.
  function mark(S, project, meta = {}) {
    const {J} = S;
    J.syncTold(project); J.opened();
    if (!J.node()) { S.legacyMade = true; return {project: JSON.stringify(project), ...meta}; }
    return {id: ++S.seq, pos: J.end(), current: meta.current, selected: meta.selected, ids: meta.ids, fileSession: meta.fileSession, imports: meta.imports, projectEpoch: meta.projectEpoch, draft: meta.draft, act: S.liveAct, time: now(), diskEpoch: J.diskEpoch(), libraryEpoch: J.libraryVersion(), hash: markHash(S)};
  }
  // The mark taken for a restore or an outside change (here) moves on to what the comparison before it recorded.
  function compareAll(S, here) {
    const {J} = S;
    if (J.compareAll() && here) { here.pos = J.end(); here.hash = markHash(S); here.libraryEpoch = J.libraryVersion(); }
  }
  // For an editor that asks for marks in its frames (prepareMark), an edit's step is brought within the budget in
  // the frame after it, or before the next step or restore when that comes first: until then the history holds one
  // step or a few records more than the budget allows. With verification on, and for any other caller, at once.
  function trimLater(S, history) {
    if (S.framed && !strict()) S.trimOwed = history; else trim(S, history);
  }
  function trimNow(S) {
    const h = S.trimOwed;
    S.trimOwed = null;
    if (h && h === S.H) trim(S, h);
  }
  function trim(S, history) {
    const {J, branches} = S;
    while (history.length > MAX_STEPS) history.shift();
    const max = budget(), copper = copperHeld(S), over = () => recordBytes(S) + copper.bytes > max;
    while (over() && branches.length) copper.drop(branchRecs(branches.shift()));
    while (over() && history.length > 1) { history.shift(); dropBefore(S, history[0].pos, copper); }
    // (At the oldest state, what was derived since the undo that led there: Redo takes it back first.)
    dropBefore(S, history.length ? history[0].pos : S.F?.length && S.liveFrom >= J.start() ? S.liveFrom : J.end(), copper);
  }
  // copper (optional): a copperHeld() account the dropped branches leave (the log's own records leave
  // its account here).
  function dropBefore(S, pos, copper) {
    const {J, branches} = S, from = J.start();
    if (!(pos > from)) return;
    const gone = J.records(from, pos);
    if (gone.length) S.lastDropped = gone.at(-1);
    S.logBytes -= recsBytes(S, gone);
    logReleases(S, from, gone);
    J.dropFirst(gone.length);
    for (let i = branches.length - 1; i >= 0; i--) if (branches[i].anchor < J.start()) { const [br] = branches.splice(i, 1); copper?.drop(branchRecs(br)); }
  }
  // A point the history does not cross (a release, revision-store.js): every step before it, the redo states and the
  // alternate branches are forgotten; the current state is where undo stops. What no hint named is found first: found
  // later, it would join a step made after the point and be taken back with it.
  // read (optional): a hint for what was read from disk into the project before this. It is no edit, so it alone does
  // not ask for the comparison. held: as in reconcile().
  function seal(S, history, future, read, held) {
    const {J, branches} = S;
    if (read) J.addScope(read);
    if (held) J.sync(undefined, held); else compareAll(S);
    history.length = 0; future.length = 0;
    const copper = copperHeld(S);
    while (branches.length) copper.drop(branchRecs(branches.shift()));
    dropBefore(S, J.end(), copper); keepMark(S, held);
    emit();
  }
  // Redo states an edit is about to discard become an alternate branch (oldest first, tip last).
  function fork(S, future, keep) {
    if (!future.length) return;
    const trees = future.slice().reverse();
    future.length = 0;
    if (!keep || S.liveFrom < S.J.start() || trees.some(t => !t.recs)) return;
    retainBranch(S, {pos: S.liveFrom, time: now(), act: null}, trees);
  }
  function retainBranch(S, fork, trees) {
    S.branches.push({
      id: "b" + ++S.seq, time: now(), fork: {...fork, id: ++S.seq, fork: true},
      anchor: fork.pos, ancestry: [], trees,
      bytes: trees.reduce((sum, t) => sum + (t.bytes ??= recsBytes(S, t.recs)), 0)
    });
    while (S.branches.length > MAX_BRANCHES) S.branches.shift();
  }
  // An edit: `state` is the mark taken before it; label names it (else the action that ran).
  function checkpoint(S, history, future, state, label) {
    if (history.length) trimNow(S);   // (Without a step before it, the trim would take what unchanged() recorded of this one.)
    S.H = history; S.F = future;
    history.push(state);
    lift(S, history, future);
    fork(S, future, true);
    S.liveAct = {label: label || "", action: S.action && now() - S.action.at < 120000 ? S.action.id : "", time: now(), id: ++S.seq};
    S.liveFrom = -1;
    trimLater(S, history); emit();
  }
  // n < 0 undoes, n > 0 redoes |n| steps from the live state `here` (a mark); the live project is
  // patched at once; returns the state restored (its current, selected and ids).
  function jump(S, history, future, here, n) {
    const {J} = S;
    trimNow(S);
    S.H = history; S.F = future;
    lift(S, history, future); compareAll(S, here);
    S.motionSince = J.position();
    if (n < 0) {
      const k = Math.min(-n || 1, history.length);
      if (!k) return null;
      const target = history[history.length - k];
      // Changes derived since the last undo stay with the state undone from. The redo state above it was reached
      // without them: its records take them back first.
      const above = future.at(-1);
      if (above && S.liveFrom >= J.start() && S.liveFrom < J.end()) {
        above.recs = J.records(S.liveFrom).reverse().map(J.invert).concat(above.recs); above.bytes = above.coppers = undefined;
      }
      let top = J.end();
      here.pos = undefined;
      const moved = [here, ...history.splice(history.length - k + 1).reverse()];
      history.pop();
      // Each state above the target gets the records that lead to it from the state below it.
      const recs = cutTo(S, target.pos);
      S.motionEnd = J.position();
      for (const s of moved) {
        const from = s === here ? (moved[1]?.pos ?? target.pos) : nextBelow(moved, s, target);
        s.recs = recs.slice(from - target.pos, top - target.pos); s.bytes = s.coppers = undefined;
        top = from; future.push(s); s.pos = undefined;
      }
      S.liveFrom = J.end(); S.liveAct = target.act; target.pos = undefined;
      checkHash(S, target); done(S, history); return target;
    }
    const k = Math.min(n, future.length);
    if (!k) return null;
    // Changes made since the undo (derived) go: the state redone from is the one without them.
    if (S.liveFrom >= J.start() && S.liveFrom < J.end()) { cutTo(S, S.liveFrom); here.hash = markHash(S); }
    here.pos = J.end(); history.push(here);
    // All k steps are replayed as one run (one object index per list, not one per step: a jump of
    // 500 steps on a 25k-object board took 700 ms that way); each state's position is where its
    // records end.
    let t = null, at = J.end();
    const all = [];
    for (let i = 0; i < k; i++) {
      t = future.pop();
      for (const r of t.recs) all.push(r);
      at += t.recs.length;
      if (i < k - 1) { t.pos = at; history.push(t); }
      t.recs = undefined; t.bytes = t.coppers = undefined;
    }
    append(S, all);
    S.motionEnd = J.position();
    S.liveFrom = J.end(); S.liveAct = t.act;
    checkHash(S, t); done(S, history); return t;
  }
  function nextBelow(moved, s, target) { const i = moved.indexOf(s); return moved[i + 1]?.pos ?? target.pos; }
  function done(S, history) { trimLater(S, history); S.J.restored(); emit(); }
  // Switch to an alternate branch's state as a new step (the current redo states become a branch). The step is
  // made in the live file session, with its imports (here's), as the states jump() returns carry theirs; the project
  // it shows is the tip's (its projectEpoch: the editor's ProjectSession).
  function adopt(S, history, future, here, tip, label) {
    S.H = history; S.F = future;
    if (!S.branches.some(branch => branch.trees.includes(tip))) return null;
    compareAll(S, here);
    const path = pathTo(S, tip);
    if (!path) return null;
    checkpoint(S, history, future, here, label || "Switch to branch");
    S.liveAct.branch = true;
    S.motionSince = S.J.position();
    append(S, path.back.map(S.J.invert).concat(path.forward));
    S.motionEnd = S.J.position();
    done(S, history);
    return {current: tip.current, selected: tip.selected, ids: tip.ids, fileSession: here.fileSession, imports: here.imports, projectEpoch: tip.projectEpoch, draft: tip.draft, act: S.liveAct};
  }
  // Back to a mark, discarding everything since (a failed edit, a cancelled drag, a read-only revert).
  // The live project is compared with the shadow whether or not touch() ran: what is rolled back
  // was changed in place with no change() yet (a failed edit's half, a drag, a mirror while dragging).
  // hint: what changed since the mark, when known (a cancelled drag's objects); else a full sync.
  function rollback(S, state, hint) {
    const {J} = S;
    if (J.node()) J.hinted(hint);
    J.sync();
    S.motionSince = null;
    if (state.project != null) {
      if (!J.node()) return JSON.parse(state.project);
      append(S, [{t: "r", before: J.node(), after: J.capture(JSON.parse(state.project), J.node())}], false);
      return J.node().ref;
    }
    if (state.pos >= J.start() && state.pos <= J.end()) cutTo(S, state.pos);
    return J.node().ref;
  }
  // A refused local transaction was never authored. Roll it back without
  // marking folder members dirty or forwarding a transient edit to observers.
  function reject(S, state) {
    S.rejecting++;
    try {return rollback(S, state);} finally {S.rejecting--;}
  }
  // Redo is dropped (a repour amends the current step).
  function discard(S, future) { future.length = 0; }

  // ---- entries made before this module loaded -----------------------------------------------------
  // [{project: JSON, current, selected, ids}]: the older states become whole-project records.
  // A state from before the store (its project as text) comes only from the editor's lists as the store
  // first sees them, or from a mark taken with no shadow (legacyMade): lists already read whole are not read
  // again for each step.
  // (The lists read whole are held weakly: a closed project's lists go with it.)
  function lift(S, history, future) {
    const {J} = S;
    if (!S.legacyMade && S.lifted.has(history) && S.lifted.has(future)) return;
    if (S.legacyMade) S.lifted = new WeakSet();
    S.legacyMade = false;
    const old = history.filter(s => s.project != null);
    if (!old.length && !future.some(s => s.project != null)) { S.lifted.add(history); S.lifted.add(future); return; }
    J.sync();
    if (!J.node()) return;
    const first = J.records().find(r => r.t === "r")?.before ?? J.node();
    const nodes = old.map(s => J.capture(JSON.parse(s.project), first));
    const recs = nodes.map((nd, i) => ({t: "r", before: nd, after: nodes[i + 1] || first}));
    J.prepend(recs); S.logCopper = null; S.logBytes += recsBytes(S, recs);
    const whole = s => ({current: s.current, selected: s.selected, ids: s.ids, fileSession: s.fileSession, imports: s.imports, projectEpoch: s.projectEpoch, draft: s.draft, act: null, time: now()});
    let k = 0;
    for (let i = 0; i < history.length; i++) if (history[i].project != null) history[i] = {id: ++S.seq, pos: J.start() + k++, ...whole(history[i])};
    // Redo states (nearest last): each one replaces the whole project.
    const fut = future.filter(s => s.project != null);
    if (fut.length) {
      let below = J.node();
      S.liveFrom = J.end();
      for (let i = future.length - 1; i >= 0; i--) {
        const s = future[i];
        if (s.project == null) continue;
        const nd = J.capture(JSON.parse(s.project), below);
        future[i] = {id: ++S.seq, recs: [{t: "r", before: below, after: nd}], ...whole(s)};
        below = nd;
      }
    }
  }

  // ---- reading states (history panel) ---------------------------------------------------------------
  // The live state as a state object (a new one after each change, so cached labels refresh).
  function live(S, rev) {
    if (!S.liveState || S.liveState.rev !== rev || rev === undefined) S.liveState = {id: ++S.seq, live: true, rev, time: S.liveAct?.time || now(), act: S.liveAct};
    return S.liveState;
  }
  function timeline(S, host) {
    const {history, future} = host.undoSteps();
    const current = live(S, host.revision?.());
    const list = [...history, current, ...future.slice().reverse()];
    const alternate = S.branches.slice();
    return {history, future, current, list, at:history.length, branches:alternate,
      has: mark => list.includes(mark) || alternate.some(branch => branch.fork === mark || branch.trees.includes(mark))};
  }
  // The records that produce state b from the state a just before it.
  function recordsOf(S, a, b) {
    const {J} = S;
    if (!b) return [];
    if (b.recs) return b.recs;
    J.sync();
    const from = a?.pos ?? (a?.recs ? J.end() : J.start()), to = b.live ? J.end() : b.pos;
    if (from == null || to == null || from < J.start()) return [];
    return J.records(from, to);
  }
  // Every change from a to b: [{doc, path, added, removed, modified, keys, docAdded, docRemoved}].
  const changes = (S, a, b) => S.J.describe(recordsOf(S, a, b));
  function changeSummary(S, a, b) {
    const records = recordsOf(S, a, b);
    return {rows: S.J.describe(records, true), details: () => S.J.describe(records)};
  }
  // The path to a state is immutable for the duration of a read. A preview never replays
  // records on live objects or calls folder dirty, journal, collaboration or renderer listeners.
  function pathTo(S, s) {
    if (!s || s.live) return {back: [], forward: []};
    const {J, F} = S;
    let pos = s.pos, forward = [];
    if (s.recs || s.fork) {
      const fi = F?.indexOf(s) ?? -1;
      if (fi >= 0) {
        pos = S.liveFrom >= J.start() ? S.liveFrom : J.end();
        for (let i = F.length - 1; i >= fi; i--) forward = forward.concat(F[i].recs);
      } else {
        const branch = S.branches.find(b => b.fork === s || b.trees.includes(s));
        if (!branch) return null;
        pos = branch.anchor;
        forward = branch.ancestry;
        if (s !== branch.fork) {
          for (const t of branch.trees) { forward = forward.concat(t.recs); if (t === s) break; }
        }
      }
    }
    if (!Number.isInteger(pos) || pos < J.start() || pos > J.end()) return null;
    return {back: J.records(pos).reverse(), forward};
  }
  function reviewMark(S, project) {
    return {...mark(S, project), lastRecord: recordBefore(S, S.J.end())};
  }
  function sinceReview(S, s) {
    const {J} = S;
    J.sync();
    if (s.diskEpoch !== J.diskEpoch() || s.pos > J.end() || recordBefore(S, s.pos) !== s.lastRecord) return null;
    return J.records(s.pos);
  }
  // ---- saved moments -----------------------------------------------------------------------------------
  // A moment of the journal a reader comes back to later (the document tabs keep the last clean one, to
  // tell which documents changed since and to put one back as it was). It names the shadow it belongs to
  // (a serial given to the root node), its log position and the record just before that position; it
  // holds no text. While the moment is still on a line the journal holds (the log, the redo states after
  // an undo past it, or an alternate branch), savedPath() is the way from the live state to it: the log's
  // records after it, undone, then the records of the line that leads to it. null once it is not (the
  // steps that reach it were dropped, the project was replaced or reset, the shadow was reconciled).
  const recordBefore = (S, pos) => pos > S.J.start() ? S.J.recordAt(pos - 1) : pos === S.J.start() ? S.lastDropped : null;
  function savedMark(S, project) {
    const {J} = S;
    J.sync(project);
    if (!J.node()) return null;
    return {serial: J.node().serial ??= ++S.serials, pos: J.end(), last: recordBefore(S, J.end()), diskEpoch: J.diskEpoch()};
  }
  function savedPath(S, m) {
    const {J, F} = S;
    J.sync();
    if (!m || !J.node() || J.node().serial !== m.serial || m.diskEpoch !== J.diskEpoch()) return null;
    if (m.pos >= J.start() && m.pos <= J.end() && recordBefore(S, m.pos) === m.last) return {back: J.records(m.pos).reverse(), forward: []};
    if (m.last === undefined) return null;
    // Undone past it: the moment is where its record is on the redo states' records (they continue the
    // log from where the undo left it) or on an alternate branch's (they continue it from its anchor).
    const lines = [];
    if (F?.length && S.liveFrom >= J.start()) {
      const recs = [];
      for (let i = F.length - 1; i >= 0 && F[i].recs; i--) for (const r of F[i].recs) recs.push(r);
      lines.push([S.liveFrom, recs]);
    }
    for (const br of S.branches) lines.push([br.anchor, branchRecs(br)]);
    for (const [from, recs] of lines) {
      if (from < J.start() || from > J.end()) continue;
      const j = m.pos - from - 1;
      if (j >= 0 && j < recs.length && recs[j] === m.last) return {back: J.records(from).reverse(), forward: recs.slice(0, j + 1)};
    }
    return null;
  }
  // The ids of the documents whose content differs between a saved moment and the live state. null: the journal cannot say.
  function savedChanges(S, m) {
    const path = savedPath(S, m);
    return path && S.J.changedDocuments(path);
  }
  // The project as it was at a saved moment (the journal's reader: unchanged objects are the live ones,
  // except in a document or an object that was replaced since, by a copy too: all of that is read anew),
  // or null when the journal no longer holds the way to it.
  function savedView(S, m) {
    const path = savedPath(S, m);
    return path && S.J.read(path);
  }
  // What outside changes put in since a saved moment, apart from the edits recorded after it: {project: the project
  // without those edits (read as savedView's), cursor: where they start, for itemEdits}. An edit whose step was dropped
  // since (yieldTo) counts as outside. null when none came, or when the moment was undone.
  function outsideSince(S, m) {
    const {J} = S;
    J.sync();
    if (!m || J.node()?.serial !== m.serial || m.diskEpoch === J.diskEpoch() || m.pos > J.end() || m.pos >= J.start() && recordBefore(S, m.pos) !== m.last) return null;
    const from = Math.max(m.pos, J.start());
    return {project: J.read({back: J.records(from).reverse(), forward: []}).project(), cursor: J.cursorAt(from)};
  }
  function readState(S, s, libraryOnly) {
    S.J.sync();
    const path = pathTo(S, s);
    return path && S.J.read(path, libraryOnly);
  }
  const viewState = (S, s) => readState(S, s, false);
  function libraryAt(S, s) {
    const {J} = S;
    J.sync();
    if (s?.live || s?.libraryEpoch === J.libraryVersion()) return J.node()?.ref.library;
    return readState(S, s, true)?.library();
  }
  function project(S, s) {
    const view = viewState(S, s);
    return view ? JSON.parse(JSON.stringify(view.project())) : null;
  }
  // A user forks the session at an earlier undo mark while the active line is still intact.
  function preserveLine(S, s, history, here) {
    const {J} = S;
    J.sync();
    // A redo becomes a branch in checkpoint(). A previously retained branch shares a mark
    // with the active line, which can itself be preserved when forking from that other tip.
    const alternate = S.branches.find(branch => branch.trees.includes(s));
    const anchor = history.includes(s) ? s : alternate && history.findLast(mark => mark.pos === alternate.anchor);
    const i = history.indexOf(anchor);
    if (!Number.isInteger(anchor?.pos) || i < 0 || anchor.pos < J.start() || anchor.pos >= here.pos) return false;
    const trees = [];
    let pos = anchor.pos;
    for (const next of [...history.slice(i + 1), here]) {
      const stop = next.pos ?? J.end(), recs = J.records(pos, stop);
      trees.push({...next, id: ++S.seq, pos: undefined, recs, bytes: recsBytes(S, recs)}); pos = stop;
    }
    retainBranch(S, anchor, trees);
    trim(S, S.H || history); emit(); return true;
  }
  // The optional Undo highlight reads only the applied journal entries and their live references.
  // A journal gap or large replay can simply skip the effect.
  function motion(S, doc, limit) {
    const since = S.motionSince;
    S.motionSince = null;
    if (!doc || since == null || S.motionEnd - since > limit) return null;
    const touched = new Map();
    for (const [owner, item, before, present] of S.J.entries(since, S.motionEnd) || []) {
      if (owner !== doc) continue;
      const existed = before !== undefined, edited = existed && present;
      const state = touched.get(item);
      if (state) {state.present = present; state.edited ||= edited;}
      else touched.set(item, {existed,present,edited});
    }
    const changed = [], removed = [];
    for (const [item, state] of touched) {
      if (state.present && (!state.existed || state.edited)) changed.push(item);
      else if (!state.present && state.existed) removed.push(item);
    }
    return changed.length || removed.length ? {changed,removed} : null;
  }

  // True when the live project equals the state at mark m (a drag dropped where it started). Without a
  // hint it forces one full sync, so in-place changes no one reported are seen; with one (what the drag
  // moved) only those are compared. A round trip records nothing net.
  function unchanged(S, m, project, hint) {
    if (!m || m.pos == null) return false;
    S.J.hinted(hint); S.J.sync(project);
    const same = ([a, b]) => JSON.stringify(a) === JSON.stringify(b);
    return changes(S, m, {live: true}).every(c => !c.replaced && !c.docAdded && !c.docRemoved && !c.keys?.length
      && !c.added?.length && !c.removed?.length && (c.modified || []).every(same));
  }

  // ---- the life of an instance ----------------------------------------------------------------------
  function pause(S, p) {
    trimNow(S);
    S.J.pause(p);
    cancelTimers(S); S.motionSince = null;
  }
  function activate(S) {
    cancelTimers(S); S.J.activate(); S.trimOwed = null; S.motionSince = null;
    if (S.J.node() && !S.warm) warmLater(S);
    emit();
  }
  function forgetSteps(S) {
    S.owedHash = S.trimOwed = null; S.lifted = new WeakSet(); S.framed = false;
    S.lastDropped = undefined; S.logBytes = 0; S.logCopper = null; S.warm = false;
    cancelTimers(S); S.branches.length = 0; S.liveAct = null; S.liveFrom = -1; S.H = S.F = null;
    S.motionSince = null; S.liveState = null;
  }
  function reset(S, verifiedProject = null) {
    S.verified = S.mismatch = 0;
    forgetSteps(S); S.J.reset(verifiedProject);
    emit();
  }
  function stats(S) {
    const history = historyBytes(S), {J} = S, shadow = J.shadowBytes();
    return {bytes: history + shadow, history, budget: budget(), records: J.end() - J.start(), branches: S.branches.length, shadow, ...J.counts(), verified: S.verified, mismatch: S.mismatch, warm: S.warm};
  }

  // An instance is one project's steps with the journal they are made of: the two are made, put in front, paused,
  // reset and let go together, and only here.
  function createInstance() {
    const S = state();
    const J = S.J = WaffleJournal.create({
      verify: strict,
      waiting: () => recordSoon(S),
      recording() { G.clearTimeout?.(S.timer); S.timer = 0; },
      captured(first) { warmLater(S); if (first && S.H) lift(S, S.H, S.F || []); },
      weigh(records) { S.logBytes += recsBytes(S, records); },
      recorded: records => authored(S, records, 1)
    });
    const api = {...J.api, journal: J.api};
    // Whoever asks finds an edit that was left for later recorded (the journal's recordLater).
    const calls = {mark, checkpoint, jump, adopt, rollback, reject, seal, reconcile, changes, changeSummary, unchanged, live, timeline, project, viewState, libraryAt, reviewMark, sinceReview,
      savedMark, savedChanges, savedView, outsideSince, preserveLine, motion, reset, stats, discard, fork: discard,
      action(S, id) { S.action = id ? {id: String(id), at: now()} : null; },
      current: S => S.liveAct, branches: S => S.branches.slice(),
      // The copper the retained records hold, in bytes. fresh: counted again from every record (a test compares the two).
      copperBytes: (S, fresh) => fresh ? copperCounted(S) : copperHeld(S).bytes,
      prime: S => prime(S, null),
      // The hash the next mark stores, taken now (the frame after an edit), while nothing is unrecorded: the mark
      // then reads it, unless the shadow changed in between.
      prepareMark(S) { S.framed = true; trimNow(S); if (J.node() && S.warm && !J.noted()) { settleHash(S); J.rootHash(); } }};
    // (Five arguments are the most any of these takes; a fixed list passes them without a copy.)
    for (const k of Object.keys(calls)) api[k] = (a, b, c, d, e) => { J.settleLater(); return calls[k](S, a, b, c, d, e); };
    api.pause = p => pause(S, p);
    api.activate = () => activate(S);
    api.isDisposed = () => S.disposed;
    api.dispose = () => {
      if (S.disposed) return;
      S.disposed = true;
      forgetSteps(S); J.dispose();
      if (active === api) front(createInstance());
    };
    return Object.freeze(api);
  }

  let active;
  function front(next) { active = next; WaffleJournal.use(next.journal); }
  front(createInstance());
  // next: the instance to put in front, or none for a new one. verifiedProject: a folder's project as it was read.
  function use(next, verifiedProject = null) {
    if (next?.isDisposed()) next = null;
    const stands = next && next === active;
    if (!stands) {
      active.pause(active.journal.root());
      front(next || createInstance());
    }
    const {journal} = active;
    if (verifiedProject !== null && !journal.root() && !journal.isCleanFolder(verifiedProject)) active.reset(verifiedProject);
    else if (!stands) active.activate();
    return active;
  }
  const facade = {
    create: createInstance,
    use,
    currentInstance: () => active,
    onLibraryChange: WaffleJournal.onLibraryChange,
    onAuthored(fn) { authoredListeners.add(fn); return () => authoredListeners.delete(fn); },
    on(f) { listeners.add(f); return () => listeners.delete(f); },
    limits: Object.freeze({MAX_STEPS, MAX_BRANCHES})
  };
  for (const k of Object.keys(active)) {
    if (!(k in facade) && typeof active[k] === "function") facade[k] = (...args) => active[k](...args);
  }
  return Object.freeze(facade);
})();
