"use strict";
// WafflePackedBoard: a board's rows (its items) held as typed columns, for a mirror that keeps a whole
// board. A row is read through a small view with the row's own field names, one view for the row's life,
// so lists, Maps and === work on it as on the plain object. Every value reads back bit for bit, in the
// row's key order (plain). Not WafflePackedStore, which holds what is derived from the items.
//
// Tables. A row's shape is its kind, exact key order, the value type of each key, and whether every number of
// it is on the grid (whole 1e-6 mm within Int32). A shape that MANY rows have gets a table for
// the rows that come from then on; the ones before them, and those of a rarer shape, are kept as they came,
// behind the same views (Loose). A field is one column:
//   number     Int32 on the grid, else Float64 (-0, NaN and infinities too)
//   string     Uint32 index into the board's counted strings; the id, unique, is kept as it is
//   boolean    Uint8
//   points     start and count in the board's one pool of points, two Int32 or two Float64 each
//   null, undefined and the kind are the table's; anything else is kept by reference and must not be edited
// A row given to add or replace is the board's from then on: a loose one is that object. Its symbol keys are
// not kept, as a worker's messages do not carry them; the page's rows can have one (model.js occurrenceSource).
//
// Views. A view cannot be written: assigning to it throws. Its fields are not own properties, so a
// whole-row expression ({...row}, Object.keys, JSON.stringify) needs plain(row), and an own-key test has().
//   make(many = MANY) -> a board's tables, one for each shape that many rows have:
//     add(row) -> its view. row, here and below, is a plain row or a view
//     replace(view, row) -> a view of the row as it was; view is the row as it is now
//     release(view)   its slot may be reused, and any later read of the view throws
//     releaseLater(view)   the same once nothing holds the view any more; until then it reads as before. For
//                          a mirror whose replaced rows may still be held by code it does not own. Without
//                          FinalizationRegistry the slot is never reused
//     bytes() -> {columns, points, strings, handles, loose, fixed, total, tables, rows, leaving}   leaving: of the rows,
//                          those waiting for releaseLater
//   is(row), has(row, key), plain(row), pointCount(row): a view or a plain row alike
//   readPoints(row, out): a view's points as x, y, x, y… into out, and how many. -1 where no table holds them (a
//     plain or loose row, points that are no list of number pairs): row.points is then the list itself
//   ofKind(items, kind): the rows of one kind, in order, of a list of views, plain rows or both. For a pass that looks
//     over the whole board: a getter called for every row costs JavaScriptCore more than the rest of such a loop
globalThis.WafflePackedBoard = (() => {
  const GRID = 1e6, LIMIT = 2147483647;
  // What a table costs before its rows, and each of its columns, in bytes of V8's heap (measured by
  // tests/core/packed-board.cjs). MANY rows held plain cost more than such a table and the rows in it.
  const TABLE = 500, COLUMN_OWN = 280, MANY = 64;
  const INT = 0, FLOAT = 1, STRING = 2, FLAG = 3, POINTS = 4, HANDLE = 5, ID = 6, SAME = 7;
  const COLUMN = {[INT]: Int32Array, [FLOAT]: Float64Array, [STRING]: Uint32Array, [FLAG]: Uint8Array, [POINTS]: Uint32Array};
  // Field name -> its place in every table's `at`. The first use of a name gives views its getter.
  const places = new Map();
  function placeOf(key) {
    let place = places.get(key);
    if (place === undefined) { places.set(key, place = places.size); Row.field(key, place); }
    return place;
  }
  const larger = n => n + (n >> 3) + 8;
  // Tested on the value the getter computes.
  function onGrid(v) {
    const n = Math.round(v * GRID);
    return n >= -LIMIT && n <= LIMIT && n / GRID === v && (v !== 0 || 1 / v > 0);
  }
  function isPath(v) {
    if (!Array.isArray(v) || Object.keys(v).length !== v.length) return false;
    for (let i = 0; i < v.length; i++) {
      const q = v[i];
      if (!Array.isArray(q) || q.length !== 2 || typeof q[0] !== "number" || typeof q[1] !== "number" || Object.keys(q).length !== 2) return false;
    }
    return true;
  }
  function typeOf(key, v) {
    switch (typeof v) {
      case "number": return FLOAT;
      case "boolean": return FLAG;
      case "undefined": return SAME;
      case "string": return key === "id" ? ID : key === "kind" ? SAME : STRING;
      default: return v === null ? SAME : key === "points" && isPath(v) ? POINTS : HANDLE;
    }
  }
  // The shape of the row last asked about, as a number that rows of one shape share (and, rarely, others),
  // and what Table.fits compares.
  const shape = {keys: [], types: [], exact: true, hash: 0}, marks = new Map();
  function shapeOf(row) {
    const keys = Object.keys(row);
    let exact = true, hash = keys.length;
    const mix = n => { hash = Math.imul(hash ^ n, 0x9E3779B1); hash ^= hash >>> 15; };
    for (let k = 0; k < keys.length; k++) {
      const v = row[keys[k]], type = shape.types[k] = typeOf(keys[k], v);
      if (type === FLOAT) exact &&= onGrid(v);
      else if (type === POINTS) exact &&= v.every(([x, y]) => onGrid(x) && onGrid(y));
      mix(8 * placeOf(keys[k]) + type);
      if (type === SAME) { if (!marks.has(v)) marks.set(v, marks.size); mix(marks.get(v)); }
    }
    mix(exact ? 1 : 0);
    shape.keys = keys; shape.exact = exact;
    // A small integer in every engine.
    return shape.hash = hash >>> 2;
  }
  const released = () => { throw Error("A packed row was read after its release."); };

  // A view: its table (null once released) and its slot there.
  class Row {
    #table; #slot;
    constructor(table, slot) { this.#table = table; this.#slot = slot; Object.preventExtensions(this); }
    static is = v => typeof v === "object" && v !== null && #table in v;
    static table = view => view.#table ?? released();
    static slot = view => view.#slot;
    // Its kind, which a table has for all its rows; place: the kind's in every table's `at`.
    static kind(view, place) {
      const table = view.#table ?? released(), column = table.at[place];
      return column?.type === SAME ? column.data : view.kind;
    }
    static move(view, table, slot) { view.#table = table; view.#slot = slot; }
    static field(key, place) {
      const absent = Object.prototype[key];
      Object.defineProperty(Row.prototype, key, {configurable: true, enumerable: true, get() {
        const table = this.#table ?? released(), column = table.at[place];
        return column === undefined ? table.rows ? table.rows[this.#slot][key] : absent : table.read(column, this.#slot);
      }});
    }
    toJSON() { throw Error("A packed row has no JSON of its own: use WafflePackedBoard.plain(row)."); }
  }

  class Table {
    // The table of the shape last asked about, which row has. next: another whose number is the same.
    constructor(board, row, next) {
      const {exact} = shape;
      this.board = board; this.exact = exact; this.capacity = 0; this.end = 0; this.free = []; this.next = next;
      this.at = [];
      this.columns = shape.keys.map((key, k) => {
        const type = shape.types[k] === FLOAT && exact ? INT : shape.types[k];
        const column = {key, type, data: type === SAME ? row[key] : COLUMN[type] ? new COLUMN[type](0) : [], count: type === POINTS ? new Uint32Array(0) : null};
        return this.at[placeOf(key)] = column;
      });
    }
    // Whether row, whose shape was last asked about, has this table's.
    fits(row) {
      const {keys, types, exact} = shape, {columns} = this;
      if (exact !== this.exact || keys.length !== columns.length) return false;
      for (let k = 0; k < columns.length; k++) {
        const {key, type, data} = columns[k];
        if (key !== keys[k] || type !== (types[k] === FLOAT && exact ? INT : types[k]) || type === SAME && data !== row[key]) return false;
      }
      return true;
    }
    grow() {
      const wider = old => { const next = new old.constructor(this.capacity); next.set(old); return next; };
      this.capacity = larger(this.capacity);
      for (const c of this.columns) {
        if (COLUMN[c.type]) c.data = wider(c.data);
        if (c.count) c.count = wider(c.count);
      }
    }
    put(row) {
      const slot = this.free.length ? this.free.pop() : this.end++;
      if (slot >= this.capacity) this.grow();
      for (const c of this.columns) {
        const v = row[c.key];
        switch (c.type) {
          case INT: c.data[slot] = Math.round(v * GRID); break;
          case STRING: c.data[slot] = this.board.strings.take(v); break;
          case POINTS: c.data[slot] = this.board.points.put(v, this.exact); c.count[slot] = v.length; break;
          case SAME: break;
          default: c.data[slot] = v;
        }
      }
      return slot;
    }
    read(c, slot) {
      switch (c.type) {
        case INT: return c.data[slot] / GRID;
        case FLOAT: return c.data[slot];
        case STRING: return this.board.strings.list[c.data[slot]];
        case FLAG: return c.data[slot] === 1;
        case POINTS: return this.board.points.list(c.data[slot], c.count[slot], this.exact);
        case SAME: return c.data;
        default: return c.data[slot];
      }
    }
    clear(slot) {
      for (const c of this.columns) {
        if (c.type === STRING) this.board.strings.drop(c.data[slot]);
        else if (c.type === POINTS) { this.board.points.drop(c.count[slot], this.exact); c.count[slot] = 0; }
        else if (c.type === HANDLE || c.type === ID) c.data[slot] = undefined;
      }
      this.free.push(slot);
    }
  }

  // The rows that came before their shape had a table, each the object it came as, with its shape's number.
  class Loose {
    constructor(board) { this.board = board; this.at = []; this.rows = []; this.shapes = []; this.free = []; this.count = new Map(); }
    get end() { return this.rows.length; }
    put(row) {
      const slot = this.free.length ? this.free.pop() : this.rows.length;
      this.rows[slot] = row; this.shapes[slot] = shape.hash;
      this.count.set(shape.hash, (this.count.get(shape.hash) ?? 0) + 1);
      return slot;
    }
    clear(slot) {
      const at = this.shapes[slot], n = this.count.get(at) - 1;
      if (n) this.count.set(at, n); else this.count.delete(at);
      this.rows[slot] = undefined;
      this.free.push(slot);
    }
  }

  // Each distinct string once, with how many fields hold it.
  class Strings {
    constructor() { this.list = []; this.uses = []; this.ids = new Map(); this.free = []; }
    take(s) {
      let id = this.ids.get(s);
      if (id === undefined) {
        id = this.free.length ? this.free.pop() : this.list.length;
        this.list[id] = s; this.uses[id] = 0; this.ids.set(s, id);
      }
      this.uses[id]++;
      return id;
    }
    drop(id) {
      if (--this.uses[id]) return;
      this.ids.delete(this.list[id]); this.list[id] = undefined; this.free.push(id);
    }
  }

  // Runs of points in cells of eight bytes: one cell a point on the grid, two otherwise. A dropped run is
  // garbage until the pool is full and at least half garbage; the live runs are then copied together.
  class Points {
    constructor(tables) { this.tables = tables; this.end = 0; this.garbage = 0; this.hold(0); }
    hold(cells) { this.wide = new Float64Array(cells); this.grid = new Int32Array(this.wide.buffer); }
    room(cells) {
      if (this.end + cells <= this.wide.length) return;
      const from = this.wide;
      if (this.garbage * 2 < this.end) { this.hold(larger(this.end + cells)); this.wide.set(from); return; }
      this.hold(larger(this.end - this.garbage + cells));
      this.end = this.garbage = 0;
      for (const t of this.tables) for (const c of t.columns) if (c.type === POINTS) for (let slot = 0; slot < t.end; slot++) {
        const n = t.exact ? c.count[slot] : 2 * c.count[slot];
        // As integers: a copy of a Float64 need not keep a NaN's bits.
        new Int32Array(this.wide.buffer, 8 * this.end, 2 * n).set(new Int32Array(from.buffer, 8 * c.data[slot], 2 * n));
        c.data[slot] = this.end; this.end += n;
      }
    }
    put(points, exact) {
      const cells = exact ? points.length : 2 * points.length;
      this.room(cells);
      const start = this.end;
      this.end += cells;
      let k = exact ? 2 * start : start;
      for (const [x, y] of points) if (exact) { this.grid[k++] = Math.round(x * GRID); this.grid[k++] = Math.round(y * GRID); }
        else { this.wide[k++] = x; this.wide[k++] = y; }
      return start;
    }
    drop(count, exact) { this.garbage += exact ? count : 2 * count; }
    list(start, count, exact) {
      const out = [];
      if (exact) for (let k = 2 * start; count > 0; count--, k += 2) out.push([this.grid[k] / GRID, this.grid[k + 1] / GRID]);
      else for (let k = start; count > 0; count--, k += 2) out.push([this.wide[k], this.wide[k + 1]]);
      return out;
    }
    read(start, count, exact, out) {
      if (exact) for (let i = 0, k = 2 * start; i < 2 * count; i++, k++) out[i] = this.grid[k] / GRID;
      else for (let i = 0; i < 2 * count; i++) out[i] = this.wide[start + i];
    }
  }

  // Told when a view given to releaseLater has been collected.
  const gone = typeof FinalizationRegistry === "function" ? new FinalizationRegistry(({table, slot}) => { table.clear(slot); table.board.leaving--; }) : null;

  function make(many = MANY) {
    const tables = [], board = {strings: new Strings(), points: new Points(tables), leaving: 0}, byShape = new Map(), loose = new Loose(board);
    function tableOf(row) {
      const hash = shapeOf(row), first = byShape.get(hash);
      for (let table = first; table; table = table.next) if (table.fits(row)) return table;
      if ((loose.count.get(hash) ?? 0) < many - 1) return loose;
      const table = new Table(board, row, first);
      byShape.set(hash, table); tables.push(table);
      return table;
    }
    const add = source => { const row = plain(source), table = tableOf(row); return new Row(table, table.put(row)); };
    function replace(view, source) {
      const row = plain(source), past = new Row(Row.table(view), Row.slot(view)), table = tableOf(row), slot = table.put(row);
      Row.move(view, table, slot);
      return past;
    }
    function release(view) {
      Row.table(view).clear(Row.slot(view));
      Row.move(view, null, 0);
    }
    function releaseLater(view) {
      board.leaving++;
      gone?.register(view, {table: Row.table(view), slot: Row.slot(view)});
    }
    // What the board holds: the tables' arrays with the spare room, what each table and column costs besides
    // (fixed), eight bytes an entry of a list, a string as sixteen bytes and its characters, and the loose rows
    // as plain objects. Values that a table keeps by reference count as their entry only.
    function bytes() {
      const out = {columns: 0, points: board.points.wide.byteLength, strings: 0, handles: 0, loose: 48 * loose.count.size, fixed: 0, total: 0, tables: tables.length, rows: 0, leaving: board.leaving};
      const text = s => { let wide = 1; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) wide = 2; return 16 + wide * s.length; };
      const size = v => typeof v === "string" ? text(v) : typeof v === "number" ? Number.isInteger(v) ? 0 : 16 : v === null || typeof v !== "object" ? 0 :
        Array.isArray(v) ? v.reduce((n, x) => n + 8 + (typeof x === "number" ? 0 : size(x)), 48) : Object.values(v).reduce((n, x) => n + 8 + size(x), 24);
      for (const t of tables) {
        out.rows += t.end - t.free.length; out.fixed += TABLE + COLUMN_OWN * t.columns.length;
        for (const c of t.columns) {
          if (COLUMN[c.type]) out.columns += c.data.byteLength + (c.count ? c.count.byteLength : 0);
          else if (c.type === ID) for (const id of c.data) out.strings += 8 + (id === undefined ? 0 : text(id));
          else if (c.type === HANDLE) out.handles += 8 * c.data.length;
        }
      }
      for (const row of loose.rows) { out.loose += 24; if (row) { out.rows++; out.loose += size(row); } }
      // An entry of the list, its count, and its entry in the map from string to index.
      for (const s of board.strings.list) out.strings += 40 + (s === undefined ? 0 : text(s));
      out.total = out.columns + out.points + out.strings + out.handles + out.loose + out.fixed;
      return out;
    }
    return {add, replace, release, releaseLater, bytes};
  }

  // An own-key test, for a view and a plain object alike.
  function has(row, key) {
    if (!Row.is(row)) return Object.hasOwn(row, key);
    const {rows, at} = Row.table(row);
    return rows ? Object.hasOwn(rows[Row.slot(row)], key) : at[places.get(key)] !== undefined;
  }
  // The row as a plain object; a plain row is itself.
  function plain(row) {
    if (!Row.is(row)) return row;
    const out = {}, table = Row.table(row), slot = Row.slot(row), held = table.rows?.[slot];
    const set = (key, value) => {
      if (key === "__proto__") Object.defineProperty(out, key, {value, writable: true, enumerable: true, configurable: true});
      else out[key] = value;
    };
    if (held) for (const key of Object.keys(held)) set(key, held[key]);
    else for (const c of table.columns) set(c.key, table.read(c, slot));
    return out;
  }
  // Page-thread coordinate packing: untouched plain board items keep their own object identity, key order,
  // structuredClone/postMessage and JSON.stringify behavior while storing `points` in one typed pool.
  // Installing the shared accessor on fresh objects at document load (`{fresh: true}`) keeps V8 fast
  // hidden-class mode (never triggering dictionary-mode NameDictionary bloat). Any JS read of `item.points`
  // materializes `PTS_LIVE` in place so mutations (`item.points[0][0] = v`, `item.points.push(...)`) never
  // lose edits; idle `packPoints(items)` re-packs `PTS_LIVE` back into a typed pool in place without
  // changing object identity or hidden class. `pointCount` and `readPoints` read directly from the pool
  // without unpacking.
  const PTS_POOL = Symbol("waffle.packedPoints"), PTS_SLOT = Symbol("waffle.packedPointsSlot"), PTS_LIVE = Symbol("waffle.packedPointsLive");
  function unpackItemPoints(item) {
    const pool = item[PTS_POOL], slot = item[PTS_SLOT];
    const start = pool.start[slot], len = pool.count[slot], out = new Array(len);
    if (pool.isWide[slot]) {
      const w = pool.wide;
      for (let i = 0, k = start * 2; i < len; i++, k += 2) out[i] = [w[k], w[k + 1]];
    } else {
      const g = pool.grid;
      for (let i = 0, k = start * 2; i < len; i++, k += 2) out[i] = [g[k] / GRID, g[k + 1] / GRID];
    }
    return out;
  }
  function getPackedPoints() {
    if (!Object.hasOwn(this, PTS_POOL)) {
      if (this[PTS_POOL] === null) return this[PTS_LIVE];
      return unpackItemPoints(this);
    }
    if (this[PTS_POOL] === null) return this[PTS_LIVE];
    const out = unpackItemPoints(this);
    const pd = Object.getOwnPropertyDescriptor(this, PTS_POOL), ld = Object.getOwnPropertyDescriptor(this, PTS_LIVE);
    if (pd?.writable && ld?.writable) {
      this[PTS_LIVE] = out;
      this[PTS_POOL] = null;
    }
    return out;
  }
  function setPackedPoints(v) {
    if (!Object.hasOwn(this, PTS_POOL)) {
      Object.defineProperty(this, "points", {value: v, writable: true, enumerable: true, configurable: true});
      return;
    }
    this[PTS_POOL] = null;
    this[PTS_LIVE] = v;
  }
  const PACKED_POINTS_DESC = {get: getPackedPoints, set: setPackedPoints, enumerable: true, configurable: true};
  function disarmPoints(row) {
    if (!row || typeof row !== "object" || Row.is(row) || !Object.hasOwn(row, PTS_POOL)) return;
    const pd = Object.getOwnPropertyDescriptor(row, PTS_POOL), ld = Object.getOwnPropertyDescriptor(row, PTS_LIVE);
    if (pd?.writable) row[PTS_POOL] = null;
    if (ld?.writable) row[PTS_LIVE] = null;
  }
  function hasPackedPoints(row) {
    if (!row || typeof row !== "object" || Row.is(row) || !Object.hasOwn(row, PTS_POOL)) return false;
    const d = Object.getOwnPropertyDescriptor(row, "points");
    if (d && d.get === getPackedPoints) return true;
    disarmPoints(row);
    return false;
  }
  function isPointsPacked(row) { return hasPackedPoints(row) && row[PTS_POOL] != null; }
  function fillPool(cand, candWide, exactPts, widePts, getPts) {
    const n = cand.length;
    const pool = {
      grid: exactPts ? new Int32Array(exactPts * 2) : null,
      wide: widePts ? new Float64Array(widePts * 2) : null,
      start: new Uint32Array(n),
      count: new Uint32Array(n),
      isWide: new Uint8Array(n),
    };
    let gCur = 0, wCur = 0;
    for (let s = 0; s < n; s++) {
      const pts = getPts(cand[s]), len = pts.length, wide = candWide[s];
      pool.count[s] = len;
      pool.isWide[s] = wide;
      if (wide) {
        pool.start[s] = wCur;
        const w = pool.wide;
        for (let j = 0, k = wCur * 2; j < len; j++, k += 2) { w[k] = pts[j][0]; w[k + 1] = pts[j][1]; }
        wCur += len;
      } else {
        pool.start[s] = gCur;
        const g = pool.grid;
        for (let j = 0, k = gCur * 2; j < len; j++, k += 2) { g[k] = Math.round(pts[j][0] * GRID); g[k + 1] = Math.round(pts[j][1] * GRID); }
        gCur += len;
      }
    }
    return pool;
  }
  function pointsAreWide(pts) {
    for (let j = 0; j < pts.length; j++) if (!onGrid(pts[j][0]) || !onGrid(pts[j][1])) return 1;
    return 0;
  }
  function packPoints(target, {minPoints = 1024, fresh = false, lists = false} = {}) {
    const groups = lists ? target : [target];
    if (!Array.isArray(groups) || !groups.length) return {packed: 0, points: 0};
    if (fresh) {
      const owners = [], idx = [], cand = [], candWide = [];
      let exactPts = 0, widePts = 0;
      for (let g = 0; g < groups.length; g++) {
        const items = groups[g];
        if (!Array.isArray(items) || !items.length) continue;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item || typeof item !== "object" || Row.is(item) || Object.getPrototypeOf(item) !== Object.prototype) continue;
          if (PTS_POOL in item) continue;
          const d = Object.getOwnPropertyDescriptor(item, "points");
          if (!d || !("value" in d) || !d.writable || !d.enumerable || !d.configurable) continue;
          if (Object.getOwnPropertySymbols(item).length) continue;
          const pts = d.value;
          if (!isPath(pts) || !pts.length) continue;
          const wide = pointsAreWide(pts);
          owners.push(items); idx.push(i); cand.push(item); candWide.push(wide);
          if (wide) widePts += pts.length; else exactPts += pts.length;
        }
      }
      const totalPts = exactPts + widePts;
      if (!cand.length || totalPts < minPoints) return {packed: 0, points: 0};
      const pool = fillPool(cand, candWide, exactPts, widePts, item => item.points);
      for (let s = 0; s < cand.length; s++) {
        const src = cand[s], o = {};
        for (const k of Object.keys(src)) {
          if (k === "points") Object.defineProperty(o, "points", PACKED_POINTS_DESC);
          else if (k === "__proto__") Object.defineProperty(o, k, {value: src[k], writable: true, enumerable: true, configurable: true});
          else o[k] = src[k];
        }
        Object.defineProperty(o, PTS_POOL, {value: pool, writable: true});
        Object.defineProperty(o, PTS_SLOT, {value: s, writable: true});
        Object.defineProperty(o, PTS_LIVE, {value: null, writable: true});
        owners[s][idx[s]] = o;
      }
      return {packed: cand.length, points: totalPts};
    }
    // Repack-in-place mode: only re-packs items that already have fast-mode slots installed (zero
    // identity changes, zero dictionary-mode transitions).
    const cand = [], candWide = [];
    let exactPts = 0, widePts = 0;
    for (let g = 0; g < groups.length; g++) {
      const items = groups[g];
      if (!Array.isArray(items) || !items.length) continue;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!hasPackedPoints(item) || item[PTS_POOL] !== null) continue;
        if (!Object.getOwnPropertyDescriptor(item, PTS_POOL)?.writable ||
            !Object.getOwnPropertyDescriptor(item, PTS_SLOT)?.writable ||
            !Object.getOwnPropertyDescriptor(item, PTS_LIVE)?.writable) continue;
        const pts = item[PTS_LIVE];
        if (!isPath(pts) || !pts.length) continue;
        const wide = pointsAreWide(pts);
        cand.push(item); candWide.push(wide);
        if (wide) widePts += pts.length; else exactPts += pts.length;
      }
    }
    const totalPts = exactPts + widePts;
    if (!cand.length || totalPts < minPoints) return {packed: 0, points: 0};
    const pool = fillPool(cand, candWide, exactPts, widePts, item => item[PTS_LIVE]);
    for (let s = 0; s < cand.length; s++) {
      const item = cand[s];
      item[PTS_POOL] = pool;
      item[PTS_SLOT] = s;
      item[PTS_LIVE] = null;
    }
    return {packed: cand.length, points: totalPts};
  }

  const pathOf = row => Row.is(row) ? Row.table(row).at[places.get("points")] : undefined;
  function pointCount(row) {
    if (!row || typeof row !== "object") return 0;
    if (hasPackedPoints(row) && row[PTS_POOL] != null) return row[PTS_POOL].count[row[PTS_SLOT]];
    const c = pathOf(row);
    return c?.type === POINTS ? c.count[Row.slot(row)] : Array.isArray(row.points) ? row.points.length : 0;
  }
  function readPoints(row, out) {
    if (!row || typeof row !== "object") return -1;
    if (hasPackedPoints(row) && row[PTS_POOL] != null) {
      const pool = row[PTS_POOL];
      const slot = row[PTS_SLOT], start = pool.start[slot], len = pool.count[slot];
      if (pool.isWide[slot]) {
        const w = pool.wide;
        for (let i = 0, k = start * 2; i < len * 2; i++, k++) out[i] = w[k];
      } else {
        const g = pool.grid;
        for (let i = 0, k = start * 2; i < len * 2; i++, k++) out[i] = g[k] / GRID;
      }
      return len;
    }
    const c = pathOf(row);
    if (c?.type !== POINTS) return -1;
    const table = Row.table(row), slot = Row.slot(row), n = c.count[slot];
    table.board.points.read(c.data[slot], n, table.exact, out);
    return n;
  }
  function ofKind(items, kind) {
    const out = [], place = placeOf("kind");
    // The page's rows are plain. There row.kind alone costs less than asking each row whether it is a view.
    if (!Row.is(items[0])) {
      for (const row of items) if (row.kind === kind) out.push(row);
      return out;
    }
    for (const row of items) if ((Row.is(row) ? Row.kind(row, place) : row.kind) === kind) out.push(row);
    return out;
  }
  return {make, is: Row.is, has, plain, pointCount, readPoints, ofKind, packPoints, isPointsPacked, disarmPoints};
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedBoard;
