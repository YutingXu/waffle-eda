"use strict";
// WafflePackedStore: a board's items as packed columns, one store per document, kept current from the
// undo journal. The items stay plain objects. The store records what consumers derive from them, so the
// copies each consumer keeps of it (spatial index boxes, connectivity features, worker mirrors, the undo
// shadow, resolved-geometry rows) can move onto one copy, and a worker can be sent that copy as one
// transferable buffer (snapshot) and then only the rows that changed (delta).
//
// Rows. A row is a dense integer slot. A freed slot is reused and its generation goes up, so a held
// (slot, generation) pair that no longer names the same item is detected (current). id -> slot is one
// Map, slot -> id one array. Each column is a typed array that doubles when full:
//   kind        Uint8    index into tables.kind (0: a free slot); kind(slot) reads it by name
//   layer       Uint16   index into tables.layer: WafflePCBAppearance.boardLayer
//   net         Uint32   index into tables.net (0: no net)
//   flags       Uint8    flags.box (box holds the extent), flags.keepout, flags.cutout, flags.beyond
//   box         Int32 ×4 the physical extent [x0, y0, x1, y1], WaffleGeometryReceipts.boardItemBounds rounded outwards
//   start       Uint32   the row's points in coords: the path as WaffleGeometryCurves.pathPoints flattens
//   length      Uint32   it, else the placement [x, y]; x, y alternate (length counts both)
//   width       Int32    a path's stroke width: WafflePCBAppearance.boardStrokeWidth (0: none)
//   drill       Int32    a via's or pad's drill
//   generation  Uint32
// Lengths are integer nanometres (millimetres × 10^6, the grid Waffle.units snaps to). Int32 holds
// ±LIMIT nm (2.147 m) about the origin; the model accepts more. A box is clamped outwards to ±LIMIT: a
// query box within ±(LIMIT - 1) nm meets the clamped box exactly when it meets the true one (a box wholly
// beyond clamps onto the limit, which no such query reaches). A row whose points, width or drill do not
// fit has flags.beyond and no points, width or drill: a consumer that needs them asks the owner. Strings
// are interned per store in append-only tables whose entry 0 is "". A poured polygon has no extent of
// its own (its copper belongs to the board, whose pour state online DRC reads it from), so its row has
// no box flag. counts is the work done (rebuilds, rows derived, pool values moved), which tests measure
// cost by.
//
// Following the journal. read() compares the journal's versions of the document (documentVersions) with
// those of the last read. Item records are applied row by row (recordedChanges); a library change derives
// again the parts of the definitions it names (libraryChanges, documentItems().uses). What else the
// geometry reads rebuilds, as resolved-geometry.js advance() does: a new journal floor (Open, a gap), a
// board field (outer, less meanders and the imported-copper flag), the project or its parameters. A
// rebuild derives every item again but keeps each id's slot and logs only the rows that came out
// different, so a follower's delta still holds across it. A read derives every row it will write before
// it writes any, so when an owner throws the store is as it was; when a write throws (an allocation
// failing) the store is dropped, and the next read returns a new one.
//
// Revisions. A read that changes a row is one revision. Revisions are counted across all stores, so a
// revision one store handed out is never another's: delta(r) answers null for a revision this store did
// not hand out or no longer logs (take a snapshot). The log holds (revision, slot and op) for each row
// written since floor, and is halved once it holds more than two entries per row. A delta folds it into
// added, changed and removed slots (a slot freed and taken again after r is in removed and in added:
// apply removed first).
//
// Pool. Coordinates share one pool. A row whose point count changes takes a new span at the end and
// leaves its old one as garbage. When the pool is full and garbage is at least half of what it holds,
// the live spans are copied into a fresh pool; otherwise it doubles. A copy moves no more values than
// the changes since the last one discarded, so a change costs amortised O(its size) (the dynamic-table
// argument, CLRS §17.4).
//
// Messages. snapshot() and delta() send one buffer and the list of its columns ([name, type, byte offset,
// length], widest elements first so each is aligned); views(message) gives them as arrays. The buffer is
// a copy: the store goes on with its own. Shared memory (a SharedArrayBuffer read in place by workers)
// is not this: rows are written in place and slots reused, so a concurrent reader would see torn rows.
// It would take a publication protocol, double buffering with an atomic generation (a reader takes the
// published half and never waits on the writer); and WebKit under Waffle's custom scheme has no
// SharedArrayBuffer (issue 252; loopback has it).
globalThis.WafflePackedStore = (() => {
  const G = globalThis, NM = 1e6, LIMIT = 2147483647, TOLERANCE = .001;
  const BOX = 1, KEEPOUT = 2, CUTOUT = 4, BEYOND = 8, CHANGE = 0, ADD = 1, REMOVE = 2;
  const COLUMNS = [["kind", Uint8Array, 1], ["layer", Uint16Array, 1], ["net", Uint32Array, 1], ["flags", Uint8Array, 1],
    ["box", Int32Array, 4], ["start", Uint32Array, 1], ["length", Uint32Array, 1], ["width", Int32Array, 1],
    ["drill", Int32Array, 1], ["generation", Uint32Array, 1]];
  const INTERNED = ["kind", "layer", "net"];
  const BOUND = Object.fromEntries(COLUMNS.filter(([name]) => INTERNED.includes(name)).map(([name, T]) => [name, 2 ** (8 * T.BYTES_PER_ELEMENT)]));
  const NONE = new Int32Array(0), stores = new WeakMap();
  let clock = 0;
  // What a board's geometry reads of its own fields (resolved-geometry.js outside()).
  const outside = v => v.outer - v.meanders - v.sourceFill;
  const fits = n => n >= -LIMIT && n <= LIMIT;
  const clamp = n => n < -LIMIT ? -LIMIT : n > LIMIT ? LIMIT : n;
  // How many of the n entries of list (every stride-th value a revision, ascending) are at or before revision r.
  function upTo(list, stride, n, r) {
    let lo = 0, hi = n;
    while (lo < hi) { const m = lo + hi >> 1; if (list[m * stride] > r) hi = m; else lo = m + 1; }
    return lo;
  }

  function create(project, doc) {
    const s = {project, doc, v: null, bounds: null, defs: new Map(), rows: 0, count: 0, slots: new Map(), ids: [], free: [],
      cols: null, used: 0, garbage: 0, tables: {}, revision: 0, next: 0, floor: 0, log: new Uint32Array(2048), logged: 0,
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
      // The bytes its typed arrays hold (columns, points and log).
      get bytes() { return Object.values(s.cols).reduce((sum, column) => sum + column.byteLength, s.log.byteLength); },
      tables: Object.freeze(Object.fromEntries(INTERNED.map(name => [name, s.tables[name].list]))),
      counts: s.counts,
      slot: id => s.slots.get(id) ?? -1,
      id: slot => s.ids[slot],
      // Kind numbers are this store's own (the kernel has no one kind table yet): ask by name.
      kind: slot => s.tables.kind.list[s.cols.kind[slot]],
      current: (slot, generation) => s.ids[slot] !== undefined && s.cols.generation[slot] === generation,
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
    if (k === undefined) { k = t.list.length; t.list.push(value); t.at.push(s.next); t.index.set(value, k); }
    return k;
  }

  // The row of an item, from the owners of each derivation; its strings are interned when it is written.
  function derive(bounds, item) {
    const PCB = G.WafflePCBAppearance, path = Array.isArray(item.points), extent = bounds(item);
    const points = path ? G.WaffleGeometryCurves.pathPoints(item, TOLERANCE) :
      Number.isFinite(item.x) && Number.isFinite(item.y) ? [[item.x, item.y]] : [];
    let xy = new Int32Array(points.length * 2), beyond = false;
    for (let k = 0; k < points.length; k++) {
      const x = Math.round(points[k][0] * NM), y = Math.round(points[k][1] * NM);
      if (!fits(x) || !fits(y)) beyond = true;
      xy[2 * k] = x; xy[2 * k + 1] = y;
    }
    let width = path ? Math.round((PCB.boardStrokeWidth(item) ?? 0) * NM) : 0, drill = item.drill > 0 ? Math.round(item.drill * NM) : 0;
    if (beyond || !fits(width) || !fits(drill)) { beyond = true; xy = NONE; width = drill = 0; }
    return {kind: item.kind, layer: PCB.boardLayer(item), net: typeof item.net === "string" ? item.net : "",
      flags: (extent ? BOX : 0) | (item.keepout ? KEEPOUT : 0) | (item.cutout ? CUTOUT : 0) | (beyond ? BEYOND : 0),
      box: extent ? [clamp(Math.floor(extent[0] * NM)), clamp(Math.floor(extent[1] * NM)), clamp(Math.ceil(extent[2] * NM)),
        clamp(Math.ceil(extent[3] * NM))] : [0, 0, 0, 0], width, drill, xy};
  }
  function same(s, slot, row) {
    const C = s.cols, T = s.tables;
    if (C.kind[slot] !== T.kind.index.get(row.kind) || C.layer[slot] !== T.layer.index.get(row.layer) ||
        C.net[slot] !== T.net.index.get(row.net) || C.flags[slot] !== row.flags || C.width[slot] !== row.width ||
        C.drill[slot] !== row.drill || C.length[slot] !== row.xy.length) return false;
    for (let k = 0; k < 4; k++) if (C.box[4 * slot + k] !== row.box[k]) return false;
    const at = C.start[slot];
    for (let k = 0; k < row.xy.length; k++) if (C.coords[at + k] !== row.xy[k]) return false;
    return true;
  }
  function write(s, item, row) {
    let slot = s.slots.get(item.id), op = CHANGE;
    if (slot === undefined) { slot = take(s, item.id); op = ADD; }
    else if (same(s, slot, row)) return;
    const C = s.cols;
    C.kind[slot] = intern(s, "kind", row.kind); C.layer[slot] = intern(s, "layer", row.layer); C.net[slot] = intern(s, "net", row.net);
    C.flags[slot] = row.flags; C.width[slot] = row.width; C.drill[slot] = row.drill;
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
  // The log: (revision, slot × 4 + op) per row written, in a typed array that doubles when full.
  function log(s, slot, op) {
    if (s.logged + 2 > s.log.length) { const was = s.log; s.log = new Uint32Array(2 * was.length); s.log.set(was); }
    s.log[s.logged++] = s.next; s.log[s.logged++] = slot * 4 + op;
  }
  // Drop the older half of the log once it holds more than two entries per row, at a revision boundary.
  function trim(s) {
    const n = s.logged / 2;
    if (n <= 2 * s.count + 1024) return;
    let k = n >> 1;
    const floor = s.log[2 * k - 2];
    while (k < n && s.log[2 * k] === floor) k++;
    s.floor = floor; s.log.copyWithin(0, 2 * k, s.logged); s.logged -= 2 * k;
  }

  function define(s) {
    s.defs.clear();
    for (const def of s.project.library || []) s.defs.set(def.id, def);
  }
  // What a read must write, in order: [item] to derive and write, [undefined, slot] to remove; the extent
  // resolver to derive with, and whether this is a rebuild. Null: the geometry cannot be read now.
  function plan(s, U, was, v) {
    const whole = !was || v.floor !== was.floor || outside(v) !== outside(was) || v.project !== was.project || v.parameters !== was.parameters;
    const defs = !whole && v.library !== was.library ? U.libraryChanges(was.library, v.library) : null;
    if (whole || v.library !== was.library && !defs) {
      define(s);
      const bounds = G.WaffleGeometryReceipts.boardItemBounds(s.project, s.doc, s.defs);
      if (!bounds) return null;
      const seen = new Set(), ops = [];
      for (const item of s.doc.items) {
        if (seen.has(item.id)) throw Error("A board has duplicate authored item IDs");
        seen.add(item.id); ops.push([item]);
      }
      for (let slot = 0; slot < s.rows; slot++) if (s.ids[slot] !== undefined && !seen.has(s.ids[slot])) ops.push([undefined, slot]);
      return {bounds, ops, rebuild: true};
    }
    const ops = [], change = v.items !== was.items ? U.recordedChanges(s.doc, was.seq, Infinity) : null;
    if (defs?.size) define(s);
    if (change) for (const id of change.ids) {
      const item = change.items.get(id), slot = s.slots.get(id);
      if (item) ops.push([item]); else if (slot !== undefined) ops.push([undefined, slot]);
    }
    if (defs?.size) {
      const uses = U.documentItems(s.doc, s.project).uses;
      for (const id of defs) for (const part of uses.get(id)?.values() || []) ops.push([part]);
    }
    return {bounds: s.bounds, ops, rebuild: false};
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
    if (s?.project !== project) stores.set(doc, s = create(project, doc));
    const was = s.v, p = plan(s, U, was, v);
    if (!p) return null;
    const rows = p.ops.map(([item]) => item && derive(p.bounds, item));
    for (const name of INTERNED) {
      const t = s.tables[name], fresh = new Set();
      for (const row of rows) if (row && !t.index.has(row[name])) fresh.add(row[name]);
      if (t.list.length + fresh.size > BOUND[name]) throw RangeError("Too many distinct values of " + name + " for the packed store");
    }
    // Every row derived: now write. A throw here (an allocation failing) leaves rows half written, so the
    // store is dropped: the next read builds a new one, whose floor no follower holds (they take a snapshot).
    s.next = clock + 1;
    const logged = s.logged;
    try {
      if (p.rebuild) { s.counts.rebuilds++; if (s.doc.items.length > s.cols.kind.length) resize(s, s.doc.items.length); }
      p.ops.forEach(([item, slot], k) => { if (item) { s.counts.derived++; write(s, item, rows[k]); } else remove(s, slot); });
    } catch (error) {
      stores.delete(doc);
      throw error;
    }
    s.bounds = p.bounds; s.v = v;
    if (s.logged !== logged || !was) clock = s.revision = s.next;
    // The first build is where followers start: it has no changes to report.
    if (!was) { s.logged = 0; s.floor = s.revision; }
    trim(s);
    return s.api;
  }

  // Whether r is a revision this store handed out and still logs.
  function own(s, r) {
    if (r === s.floor) return true;
    if (!(r > s.floor && r <= s.revision)) return false;
    const k = upTo(s.log, 2, s.logged / 2, r - 1);
    return 2 * k < s.logged && s.log[2 * k] === r;
  }
  function changes(s, r) {
    const state = new Map(), removed = [], added = [], changed = [], L = s.log;
    for (let k = 2 * upTo(L, 2, s.logged / 2, r); k < s.logged; k += 2) {
      const slot = L[k + 1] >>> 2, op = L[k + 1] & 3;
      // Removed: an item that was there at r (not one that came after it) left.
      if (op === REMOVE && state.get(slot) !== ADD) removed.push(slot);
      if (op !== CHANGE || !state.has(slot)) state.set(slot, op);
    }
    for (const [slot, op] of state) if (s.ids[slot] !== undefined) (op === ADD ? added : changed).push(slot);
    const sorted = list => Int32Array.from(list).sort();
    return {added: sorted(added), changed: sorted(changed), removed: sorted(removed)};
  }
  // The rows of slots (in that order; all: every slot, from 0), their points rebased, and any lists, in one buffer.
  function pack(s, slots, lists, all = false) {
    const C = s.cols;
    let n = 0;
    for (const slot of slots) n += C.length[slot];
    const specs = [...COLUMNS.map(([name, T, width]) => [name, T, slots.length * width]), ["coords", Int32Array, n],
      ...Object.entries(lists).map(([name, list]) => [name, list.constructor, list.length])]
      .sort((a, b) => b[1].BYTES_PER_ELEMENT - a[1].BYTES_PER_ELEMENT);
    let bytes = 0;
    const columns = specs.map(([name, T, length]) => { const at = bytes; bytes += length * T.BYTES_PER_ELEMENT; return [name, T.name, at, length]; });
    const buffer = new ArrayBuffer(bytes), out = views({buffer, columns});
    for (const [name, , width] of COLUMNS) {
      const to = out[name], from = C[name];
      if (all) to.set(from.subarray(0, slots.length * width));
      else for (let k = 0; k < slots.length; k++) for (let j = 0; j < width; j++) to[k * width + j] = from[slots[k] * width + j];
    }
    for (let k = 0, at = 0; k < slots.length; k++) {
      const slot = slots[k], length = C.length[slot];
      out.coords.set(C.coords.subarray(C.start[slot], C.start[slot] + length), at);
      out.start[k] = at; at += length;
    }
    for (const [name, list] of Object.entries(lists)) out[name].set(list);
    return {buffer, columns};
  }
  // A message's columns as arrays over its buffer.
  function views({buffer, columns}) {
    return Object.fromEntries(columns.map(([name, type, at, length]) => [name, new G[type](buffer, at, length)]));
  }
  // The strings interned after revision r: {kind: {from, values}, …}.
  const tables = (s, r) => Object.fromEntries(INTERNED.map(name => {
    const t = s.tables[name], from = upTo(t.at, 1, t.at.length, r);
    return [name, {from, values: t.list.slice(from)}];
  }));
  // Every slot below rows, free ones included (kind 0), with its id.
  function snapshot(s) {
    const {buffer, columns} = pack(s, Array.from({length: s.rows}, (_, slot) => slot), {}, true);
    return {message: {revision: s.revision, rows: s.rows, ids: s.ids.slice(0, s.rows), tables: tables(s, -1), buffer, columns}, transfer: [buffer]};
  }
  // The rows added and changed since revision r (the columns hold added then changed), the ids of the
  // added ones and the removed slots (columns added, changed and removed); null when r is not a revision
  // this store handed out and still logs.
  function delta(s, r) {
    if (!own(s, r)) return null;
    const c = changes(s, r), {buffer, columns} = pack(s, [...c.added, ...c.changed], c);
    return {message: {revision: s.revision, since: r, ids: Array.from(c.added, slot => s.ids[slot]), tables: tables(s, r), buffer, columns},
      transfer: [buffer]};
  }

  return Object.freeze({read, views, flags: Object.freeze({box: BOX, keepout: KEEPOUT, cutout: CUTOUT, beyond: BEYOND})});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedStore;
