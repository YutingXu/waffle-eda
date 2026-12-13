"use strict";
// WafflePackedStore: a board's items as packed columns, one store per document, kept current from the
// undo journal. The items stay plain objects. The store records what consumers derive from them, so the
// copies each consumer keeps of it (spatial index boxes, connectivity features, worker mirrors, the undo
// shadow, resolved-geometry rows) can move onto one copy, and a worker can be sent that copy as
// transferable buffers (snapshot) and then only the rows that changed (delta).
//
// Rows. A row is a dense integer slot. A freed slot is reused and its generation goes up, so a held
// (slot, generation) pair that no longer names the same item is detected (current). id -> slot is one
// Map, slot -> id one array. Each column is a typed array that doubles when full:
//   kind        Uint8    index into tables.kind (0: a free slot)
//   layer       Uint16   index into tables.layer: WafflePCBAppearance.boardLayer
//   net         Uint32   index into tables.net (0: no net)
//   flags       Uint8    flags.box (box holds the extent), flags.keepout, flags.cutout
//   box         Int32 ×4 the physical extent [x0, y0, x1, y1], WaffleGeometryReceipts.boardItemBounds rounded outwards
//   start       Uint32   where the row's points begin in coords: the path as WaffleGeometryCurves.pathPoints
//   length      Uint32   flattens it, else the placement [x, y]; x, y alternate (length counts both)
//   width       Int32    a path's stroke width: WafflePCBAppearance.boardStrokeWidth (0: none)
//   drill       Int32    a via's or pad's drill
//   generation  Uint32
// Lengths are integer nanometres (millimetres × 10^6, the grid Waffle.units snaps to). Int32 holds
// ±2.147 m about the origin; a length outside that throws. Strings are interned per store in append-only
// tables whose entry 0 is "". A poured polygon has no extent of its own (its copper belongs to the board,
// whose pour state online DRC reads it from), so its row has no box flag.
//
// Following the journal. read() compares the journal's versions of the document (documentVersions) with
// those of the last read. Item records are applied row by row (recordedChanges); a library change derives
// again the parts of the definitions it names (libraryChanges, documentItems().uses). What else the
// geometry reads rebuilds, as resolved-geometry.js advance() does: a new journal floor (Open, a gap), a
// board field (outer, less meanders and the imported-copper flag), the project or its parameters. A
// rebuild derives every item again but keeps each id's slot and logs only the rows that came out
// different, so a follower's delta still holds across it.
//
// Revisions. A read that changes a row or a table is one revision. The log holds (revision, slot, op) for
// each row written since floor; changesSince(r) folds it into added, changed and removed slots (a slot
// freed and taken again after r is in removed and in added: apply removed first). The log is halved when
// it outgrows the rows; a revision before its floor answers null (take a snapshot). A read is all or
// nothing: when an owner throws partway, the store is discarded (its changesSince, delta and snapshot
// answer null) and the next read builds a new one whose revisions follow the old one's.
//
// Coordinates share one pool. A row whose point count changes takes a new span at the end and leaves its
// old one as garbage. When the pool is full and garbage is at least half of what it holds, the live spans
// are copied into a fresh pool; otherwise it doubles. A copy moves no more values than the changes since
// the last one discarded, so a change costs amortised O(its size) (the dynamic-table argument, CLRS §17.4).
//
// Shared memory later. Growth and compaction never resize a buffer: each allocates a new one and copies,
// which works unchanged with SharedArrayBuffer (allocate the next one shared and hand workers the new
// buffers with the next delta).
globalThis.WafflePackedStore = (() => {
  const G = globalThis, NM = 1e6, LIMIT = 2147483647, TOLERANCE = .001;
  const BOX = 1, KEEPOUT = 2, CUTOUT = 4, CHANGE = 0, ADD = 1, REMOVE = 2;
  const COLUMNS = [["kind", Uint8Array, 1], ["layer", Uint16Array, 1], ["net", Uint32Array, 1], ["flags", Uint8Array, 1],
    ["box", Int32Array, 4], ["start", Uint32Array, 1], ["length", Uint32Array, 1], ["width", Int32Array, 1],
    ["drill", Int32Array, 1], ["generation", Uint32Array, 1]];
  const INTERNED = ["kind", "layer", "net"];
  const stores = new WeakMap();
  // What a board's geometry reads of its own fields (resolved-geometry.js outside()).
  const outside = v => v.outer - v.meanders - v.sourceFill;

  function nm(mm, round = Math.round) {
    const n = round(mm * NM);
    if (n >= -LIMIT && n <= LIMIT) return n;
    throw RangeError("A board length of " + mm + " mm is beyond the packed store's ±2.147 m");
  }
  // The first entry of list (every stride-th value a revision, ascending) after revision r.
  function firstAfter(list, stride, r) {
    let lo = 0, hi = list.length / stride;
    while (lo < hi) { const m = lo + hi >> 1; if (list[m * stride] > r) hi = m; else lo = m + 1; }
    return lo * stride;
  }

  function create(project, doc, revision) {
    const s = {project, doc, v: null, bounds: null, defs: new Map(), rows: 0, count: 0, slots: new Map(), ids: [], free: [],
      cols: null, used: 0, garbage: 0, tables: {}, revision, next: revision + 1, floor: revision, log: [], touched: false, dead: false,
      counts: {rebuilds: 0, derived: 0, moved: 0}};
    for (const name of INTERNED) s.tables[name] = {list: [""], index: new Map([["", 0]]), at: [0]};
    resize(s, 256);
    s.api = Object.freeze({
      get revision() { return s.revision; },
      // Slots below rows hold a row or are free (kind 0); live rows: count.
      get rows() { return s.rows; },
      get count() { return s.count; },
      // Reread after each read(): a column that grew is a new array.
      get columns() { return s.cols; },
      tables: Object.freeze(Object.fromEntries(INTERNED.map(name => [name, s.tables[name].list]))),
      counts: s.counts,
      slot: id => s.slots.get(id) ?? -1,
      id: slot => s.ids[slot],
      // Kind numbers are this store's own (the kernel has no one kind table yet): ask by name.
      kind: slot => s.tables.kind.list[s.cols.kind[slot]],
      current: (slot, generation) => s.ids[slot] !== undefined && s.cols.generation[slot] === generation,
      changesSince: r => changesSince(s, r),
      snapshot: () => snapshot(s),
      delta: r => delta(s, r)
    });
    return s;
  }
  function resize(s, capacity) {
    const was = s.cols, cols = {coords: was ? was.coords : new Int32Array(1024)};
    for (const [name, T, width] of COLUMNS) {
      cols[name] = new T(capacity * width);
      if (was) cols[name].set(was[name]);
    }
    s.cols = cols;
  }
  // Tables only grow: a receiver holds them by position and a delta sends only their new tail, so
  // dropping a string would renumber rows a receiver already holds. A store is rebuilt from nothing
  // only with its document; until then a table holds every distinct value the board has had.
  function intern(s, name, value) {
    const t = s.tables[name];
    let k = t.index.get(value);
    if (k === undefined) {
      k = t.list.length;
      if (k >= 2 ** (8 * s.cols[name].BYTES_PER_ELEMENT)) throw RangeError("Too many distinct values of " + name + " for the packed store");
      t.list.push(value); t.at.push(s.next); t.index.set(value, k);
      s.touched = true;
    }
    return k;
  }

  // The row of an item, from the owners of each derivation.
  function derive(s, item) {
    const PCB = G.WafflePCBAppearance, path = Array.isArray(item.points), extent = s.bounds(item);
    const points = path ? G.WaffleGeometryCurves.pathPoints(item, TOLERANCE) :
      Number.isFinite(item.x) && Number.isFinite(item.y) ? [[item.x, item.y]] : [];
    const xy = new Int32Array(points.length * 2);
    for (let k = 0; k < points.length; k++) { xy[2 * k] = nm(points[k][0]); xy[2 * k + 1] = nm(points[k][1]); }
    return {kind: intern(s, "kind", item.kind), layer: intern(s, "layer", PCB.boardLayer(item)),
      net: intern(s, "net", typeof item.net === "string" ? item.net : ""),
      flags: (extent ? BOX : 0) | (item.keepout ? KEEPOUT : 0) | (item.cutout ? CUTOUT : 0),
      box: extent ? [nm(extent[0], Math.floor), nm(extent[1], Math.floor), nm(extent[2], Math.ceil), nm(extent[3], Math.ceil)] : [0, 0, 0, 0],
      width: path ? nm(PCB.boardStrokeWidth(item) ?? 0) : 0, drill: item.drill > 0 ? nm(item.drill) : 0, xy};
  }
  function same(C, slot, row) {
    if (C.kind[slot] !== row.kind || C.layer[slot] !== row.layer || C.net[slot] !== row.net || C.flags[slot] !== row.flags ||
        C.width[slot] !== row.width || C.drill[slot] !== row.drill || C.length[slot] !== row.xy.length) return false;
    for (let k = 0; k < 4; k++) if (C.box[4 * slot + k] !== row.box[k]) return false;
    const at = C.start[slot];
    for (let k = 0; k < row.xy.length; k++) if (C.coords[at + k] !== row.xy[k]) return false;
    return true;
  }
  function write(s, item) {
    s.counts.derived++;
    const row = derive(s, item);
    let slot = s.slots.get(item.id), op = CHANGE;
    if (slot === undefined) { slot = take(s, item.id); op = ADD; }
    else if (same(s.cols, slot, row)) return;
    const C = s.cols;
    C.kind[slot] = row.kind; C.layer[slot] = row.layer; C.net[slot] = row.net; C.flags[slot] = row.flags;
    C.width[slot] = row.width; C.drill[slot] = row.drill;
    C.box.set(row.box, 4 * slot);
    if (C.length[slot] !== row.xy.length) {
      s.garbage += C.length[slot]; C.length[slot] = 0;
      if (s.used + row.xy.length > C.coords.length) room(s, row.xy.length);
      C.start[slot] = s.used; C.length[slot] = row.xy.length; s.used += row.xy.length;
    }
    C.coords.set(row.xy, C.start[slot]);
    log(s, slot, op);
  }
  function take(s, id) {
    let slot = s.free.pop();
    if (slot === undefined) {
      slot = s.rows++;
      if (s.rows > s.cols.kind.length) resize(s, 2 * s.cols.kind.length);
    }
    s.ids[slot] = id; s.slots.set(id, slot); s.count++;
    return slot;
  }
  function remove(s, slot) {
    const C = s.cols;
    s.slots.delete(s.ids[slot]); s.ids[slot] = undefined; s.free.push(slot); s.count--;
    s.garbage += C.length[slot];
    C.kind[slot] = C.start[slot] = C.length[slot] = 0; C.generation[slot]++;
    log(s, slot, REMOVE);
  }
  // A pool with room for n more values: the live spans copied into a fresh one, or the pool doubled.
  function room(s, n) {
    const C = s.cols, old = C.coords, compact = 2 * s.garbage >= s.used, keep = compact ? s.used - s.garbage : s.used;
    C.coords = new Int32Array(Math.max(old.length, 2 * (keep + n)));
    s.counts.moved += keep;
    if (!compact) { C.coords.set(old.subarray(0, s.used)); return; }
    let at = 0;
    for (let slot = 0; slot < s.rows; slot++) {
      const k = C.length[slot];
      if (!k) continue;
      C.coords.set(old.subarray(C.start[slot], C.start[slot] + k), at);
      C.start[slot] = at; at += k;
    }
    s.used = at; s.garbage = 0;
  }
  function log(s, slot, op) {
    s.log.push(s.next, slot, op);
    s.touched = true;
  }
  // Drop the older half of the log once it holds more entries than four per row, at a revision boundary.
  function trim(s) {
    if (s.log.length <= 3 * (4 * s.count + 1024)) return;
    let k = Math.floor(s.log.length / 6) * 3;
    const floor = s.log[k - 3];
    while (k < s.log.length && s.log[k] === floor) k += 3;
    s.floor = floor; s.log = s.log.slice(k);
  }

  function define(s) {
    s.defs.clear();
    for (const def of s.project.library || []) s.defs.set(def.id, def);
  }
  // Every item derived again; the slots of ids that stay are kept. False: the geometry cannot be read now.
  function rebuild(s) {
    define(s);
    const bounds = G.WaffleGeometryReceipts.boardItemBounds(s.project, s.doc, s.defs);
    if (!bounds) return false;
    s.bounds = bounds; s.counts.rebuilds++;
    if (s.doc.items.length > s.cols.kind.length) resize(s, s.doc.items.length);
    const seen = new Set();
    for (const item of s.doc.items) {
      if (seen.has(item.id)) throw Error("A board has duplicate authored item IDs");
      seen.add(item.id);
      write(s, item);
    }
    for (let slot = 0; slot < s.rows; slot++) if (s.ids[slot] !== undefined && !seen.has(s.ids[slot])) remove(s, slot);
    return true;
  }
  function refresh(s, U, was, v) {
    if (!was || v.floor !== was.floor || outside(v) !== outside(was) || v.project !== was.project ||
        v.parameters !== was.parameters) return rebuild(s);
    const change = v.items !== was.items ? U.recordedChanges(s.doc, was.seq, Infinity) : null;
    const defs = v.library !== was.library ? U.libraryChanges(was.library, v.library) : null;
    if (change && !change.ids || v.library !== was.library && !defs) return rebuild(s);
    if (defs?.size) define(s);
    if (change) for (const id of change.ids) {
      const item = change.items.get(id), slot = s.slots.get(id);
      if (item) write(s, item); else if (slot !== undefined) remove(s, slot);
    }
    if (defs?.size) {
      const uses = U.documentItems(s.doc, s.project).uses;
      for (const id of defs) for (const part of uses.get(id)?.values() || []) write(s, part);
    }
    return true;
  }
  // The board's store, brought up to the journal; null when the journal cannot place the board now (an
  // edit not yet recorded, a drag in progress, a rule scope whose query module is not loaded), as
  // WaffleResolvedGeometry.readEditor.
  function read(project, doc) {
    const U = G.WaffleUndoStore, host = G.WaffleNavHost;
    if (doc?.kind !== "pcb" || host?.project?.() === project && host.drag?.()?.before) return null;
    const v = U.documentVersions(doc, project, true);
    if (!v) return null;
    let s = stores.get(doc);
    if (!s || s.dead || s.project !== project) stores.set(doc, s = create(project, doc, s ? s.revision + 1 : 0));
    const was = s.v;
    s.next = s.revision + 1; s.touched = false;
    try { if (!refresh(s, U, was, v)) return null; }
    catch (error) { s.dead = true; throw error; }
    s.v = v;
    if (s.touched) s.revision = s.next;
    // The first build is where followers start: it has no changes to report.
    if (!was) { s.log = []; s.floor = s.revision; }
    trim(s);
    return s.api;
  }

  function changesSince(s, r) {
    if (s.dead || !(r >= s.floor && r <= s.revision)) return null;
    const state = new Map(), removed = [], added = [], changed = [], L = s.log;
    for (let k = firstAfter(L, 3, r); k < L.length; k += 3) {
      const slot = L[k + 1], op = L[k + 2];
      // Removed: an item that was there at r (not one that came after it) left.
      if (op === REMOVE && state.get(slot) !== ADD) removed.push(slot);
      if (op !== CHANGE || !state.has(slot)) state.set(slot, op);
    }
    for (const [slot, op] of state) if (s.ids[slot] !== undefined) (op === ADD ? added : changed).push(slot);
    const sorted = list => Int32Array.from(list).sort();
    return {revision: s.revision, added: sorted(added), changed: sorted(changed), removed: sorted(removed)};
  }
  // The rows of slots (in that order) as fresh columns, their points rebased into one coords array, with
  // the list of buffers to transfer.
  function pack(s, slots) {
    const C = s.cols, columns = {};
    for (const [name, T, width] of COLUMNS) {
      const out = columns[name] = new T(slots.length * width), from = C[name];
      for (let k = 0; k < slots.length; k++) for (let j = 0; j < width; j++) out[k * width + j] = from[slots[k] * width + j];
    }
    let n = 0;
    for (const slot of slots) n += C.length[slot];
    const coords = columns.coords = new Int32Array(n);
    for (let k = 0, at = 0; k < slots.length; k++) {
      const slot = slots[k], length = C.length[slot];
      coords.set(C.coords.subarray(C.start[slot], C.start[slot] + length), at);
      columns.start[k] = at; at += length;
    }
    return {columns, transfer: Object.values(columns).map(column => column.buffer)};
  }
  // The strings interned after revision r: {kind: {from, values}, …}.
  const tables = (s, r) => Object.fromEntries(INTERNED.map(name => {
    const t = s.tables[name], from = firstAfter(t.at, 1, r);
    return [name, {from, values: t.list.slice(from)}];
  }));
  // Every slot below rows, free ones included (kind 0), with its id.
  function snapshot(s) {
    if (s.dead) return null;
    const {columns, transfer} = pack(s, Array.from({length: s.rows}, (_, slot) => slot));
    return {message: {revision: s.revision, rows: s.rows, ids: s.ids.slice(0, s.rows), tables: tables(s, -1), columns}, transfer};
  }
  // The rows added and changed since revision r (columns hold added then changed), the ids of the added
  // ones and the removed slots; null when r is before the log's floor.
  function delta(s, r) {
    const c = changesSince(s, r);
    if (!c) return null;
    const {columns, transfer} = pack(s, [...c.added, ...c.changed]);
    transfer.push(c.added.buffer, c.changed.buffer, c.removed.buffer);
    return {message: {revision: c.revision, since: r, added: c.added, changed: c.changed, removed: c.removed,
      ids: Array.from(c.added, slot => s.ids[slot]), tables: tables(s, r), columns}, transfer};
  }

  return Object.freeze({read, flags: Object.freeze({box: BOX, keepout: KEEPOUT, cutout: CUTOUT})});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedStore;
