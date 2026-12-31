"use strict";
// WafflePackedBoard: typed-column board row storage behind stable read-only views (Row).
globalThis.WafflePackedBoard = (() => {
  const GRID = 1e6, LIMIT = 2147483647, TABLE = 500, COLUMN_OWN = 280, MANY = 64;
  const INT = 0, FLOAT = 1, STRING = 2, FLAG = 3, POINTS = 4, HANDLE = 5, ID = 6, SAME = 7;
  const COLUMN = {[INT]: Int32Array, [FLOAT]: Float64Array, [STRING]: Uint32Array, [FLAG]: Uint8Array, [POINTS]: Uint32Array};
  const places = new Map(), shape = {keys: [], types: [], exact: true, hash: 0}, marks = new Map();
  const larger = n => n + (n >> 3) + 8, released = () => { throw Error("A packed row was read after its release."); };
  const placeOf = key => { let p = places.get(key); if (p === undefined) { places.set(key, p = places.size); Row.field(key, p); } return p; };
  const onGrid = v => { const n = Math.round(v * GRID); return n >= -LIMIT && n <= LIMIT && n / GRID === v && (v !== 0 || 1 / v > 0); };
  function isPath(v) {
    if (!Array.isArray(v) || Object.keys(v).length !== v.length) return false;
    for (let i = 0; i < v.length; i++) {
      const q = v[i];
      if (!Array.isArray(q) || q.length !== 2 || typeof q[0] !== "number" || typeof q[1] !== "number" || Object.keys(q).length !== 2) return false;
    }
    return true;
  }
  const typeOf = (key, v) => typeof v === "number" ? FLOAT : typeof v === "boolean" ? FLAG : v === undefined || v === null ? SAME :
    typeof v === "string" ? (key === "id" ? ID : key === "kind" ? SAME : STRING) : key === "points" && isPath(v) ? POINTS : HANDLE;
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
    mix(exact ? 1 : 0); shape.keys = keys; shape.exact = exact;
    return shape.hash = hash >>> 2;
  }

  class Row {
    #table; #slot;
    constructor(table, slot) { this.#table = table; this.#slot = slot; Object.preventExtensions(this); }
    static is = v => typeof v === "object" && v !== null && #table in v;
    static table = view => view.#table ?? released();
    static slot = view => view.#slot;
    static kind(view, place) { const t = view.#table ?? released(), c = t.at[place]; return c?.type === SAME ? c.data : view.kind; }
    static move(view, table, slot) { view.#table = table; view.#slot = slot; }
    static field(key, place) {
      const absent = Object.prototype[key];
      Object.defineProperty(Row.prototype, key, {configurable: true, enumerable: true, get() {
        const table = this.#table ?? released(), c = table.at[place];
        return c === undefined ? table.rows ? table.rows[this.#slot][key] : absent : table.read(c, this.#slot);
      }});
    }
    toJSON() { throw Error("A packed row has no JSON of its own: use WafflePackedBoard.plain(row)."); }
  }

  class Table {
    constructor(board, row, next) {
      const {exact} = shape;
      this.board = board; this.exact = exact; this.capacity = 0; this.end = 0; this.free = []; this.next = next; this.at = [];
      this.columns = shape.keys.map((key, k) => {
        const type = shape.types[k] === FLOAT && exact ? INT : shape.types[k];
        return this.at[placeOf(key)] = {key, type, data: type === SAME ? row[key] : COLUMN[type] ? new COLUMN[type](0) : [], count: type === POINTS ? new Uint32Array(0) : null};
      });
    }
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
      for (const c of this.columns) { if (COLUMN[c.type]) c.data = wider(c.data); if (c.count) c.count = wider(c.count); }
    }
    put(row) {
      const slot = this.free.length ? this.free.pop() : this.end++;
      if (slot >= this.capacity) this.grow();
      for (const c of this.columns) {
        const v = row[c.key];
        if (c.type === INT) c.data[slot] = Math.round(v * GRID);
        else if (c.type === STRING) c.data[slot] = this.board.strings.take(v);
        else if (c.type === POINTS) { c.data[slot] = this.board.points.put(v, this.exact); c.count[slot] = v.length; }
        else if (c.type !== SAME) c.data[slot] = v;
      }
      return slot;
    }
    read(c, slot) {
      switch (c.type) {
        case INT: return c.data[slot] / GRID;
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
      this.rows[slot] = undefined; this.free.push(slot);
    }
  }

  class Strings {
    constructor() { this.list = []; this.uses = []; this.ids = new Map(); this.free = []; }
    take(s) {
      let id = this.ids.get(s);
      if (id === undefined) { id = this.free.length ? this.free.pop() : this.list.length; this.list[id] = s; this.uses[id] = 0; this.ids.set(s, id); }
      this.uses[id]++; return id;
    }
    drop(id) { if (!--this.uses[id]) { this.ids.delete(this.list[id]); this.list[id] = undefined; this.free.push(id); } }
  }

  class Points {
    constructor(tables) { this.tables = tables; this.end = 0; this.garbage = 0; this.hold(0); }
    hold(cells) { this.wide = new Float64Array(cells); this.grid = new Int32Array(this.wide.buffer); }
    room(cells) {
      if (this.end + cells <= this.wide.length) return;
      const from = this.wide;
      if (this.garbage * 2 < this.end) { this.hold(larger(this.end + cells)); this.wide.set(from); return; }
      this.hold(larger(this.end - this.garbage + cells)); this.end = this.garbage = 0;
      for (const t of this.tables) for (const c of t.columns) if (c.type === POINTS) for (let slot = 0; slot < t.end; slot++) {
        const n = t.exact ? c.count[slot] : 2 * c.count[slot];
        new Int32Array(this.wide.buffer, 8 * this.end, 2 * n).set(new Int32Array(from.buffer, 8 * c.data[slot], 2 * n));
        c.data[slot] = this.end; this.end += n;
      }
    }
    put(points, exact) {
      const cells = exact ? points.length : 2 * points.length;
      this.room(cells);
      const start = this.end; this.end += cells;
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

  const gone = typeof FinalizationRegistry === "function" ? new FinalizationRegistry(({table, slot}) => { table.clear(slot); table.board.leaving--; }) : null;
  function make(many = MANY) {
    const tables = [], board = {strings: new Strings(), points: new Points(tables), leaving: 0}, byShape = new Map(), loose = new Loose(board);
    const tableOf = row => {
      const hash = shapeOf(row), first = byShape.get(hash);
      for (let t = first; t; t = t.next) if (t.fits(row)) return t;
      if ((loose.count.get(hash) ?? 0) < many - 1) return loose;
      const t = new Table(board, row, first); byShape.set(hash, t); tables.push(t); return t;
    };
    const add = source => { const row = plain(source), t = tableOf(row); return new Row(t, t.put(row)); };
    const replace = (view, source) => { const row = plain(source), past = new Row(Row.table(view), Row.slot(view)), t = tableOf(row); Row.move(view, t, t.put(row)); return past; };
    const release = view => { Row.table(view).clear(Row.slot(view)); Row.move(view, null, 0); };
    const releaseLater = view => { board.leaving++; gone?.register(view, {table: Row.table(view), slot: Row.slot(view)}); };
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
      for (const s of board.strings.list) out.strings += 40 + (s === undefined ? 0 : text(s));
      out.total = out.columns + out.points + out.strings + out.handles + out.loose + out.fixed;
      return out;
    }
    return {add, replace, release, releaseLater, bytes};
  }
  const has = (row, key) => !Row.is(row) ? Object.hasOwn(row, key) : (({rows, at}) => rows ? Object.hasOwn(rows[Row.slot(row)], key) : at[places.get(key)] !== undefined)(Row.table(row));
  const own = (out, k, v) => Object.defineProperty(out, k, {value: v, writable: true, enumerable: true, configurable: true});
  const set = (out, k, v) => k === "__proto__" ? own(out, k, v) : (out[k] = v);
  function plain(row) {
    if (!Row.is(row)) return row;
    const out = {}, table = Row.table(row), slot = Row.slot(row), held = table.rows?.[slot];
    if (held) for (const k of Object.keys(held)) set(out, k, held[k]);
    else for (const c of table.columns) set(out, c.key, table.read(c, slot));
    return out;
  }

  // The page's own items stay ordinary objects that are edited in place; only their `points` wait in a pool. A read of
  // item.points puts live arrays back on the item, so an edit of them is never lost, and the next packPoints() packs
  // them again. pointCount() and readPoints() read the pool and leave the item packed.
  const POOL = Symbol("points pool"), SLOT = Symbol("points slot"), LIVE = Symbol("points live");
  const POOLED = {enumerable: true, configurable: true,
    get() {
      const pool = this[POOL]; if (!pool) return this[LIVE];
      const at = this[SLOT], out = pool.points.list(pool.start[at], pool.count[at], pool.exact[at]);
      if (Object.hasOwn(this, POOL) && !Object.isFrozen(this)) { this[LIVE] = out; this[POOL] = null; }
      return out;
    },
    set(v) { if (Object.hasOwn(this, POOL)) { this[POOL] = null; this[LIVE] = v; } else own(this, "points", v); }};
  // Once `points` was deleted or defined anew, what the item's slots hold is no longer its path.
  const isPooled = row => !Row.is(row) && row[POOL] !== undefined && Object.getOwnPropertyDescriptor(row, "points")?.get === POOLED.get;
  const isPointsPacked = row => isPooled(row) && row[POOL] !== null;
  function poolable(item) {
    if (!item || typeof item !== "object" || Object.getPrototypeOf(item) !== Object.prototype || Object.getOwnPropertySymbols(item).length) return null;
    const d = Object.getOwnPropertyDescriptor(item, "points");
    return d?.writable && d.enumerable && d.configurable ? d.value : null;
  }
  function pooled(plainItem) {
    const out = {};
    for (const k of Object.keys(plainItem)) if (k === "points") Object.defineProperty(out, k, POOLED); else set(out, k, plainItem[k]);
    for (const k of [POOL, SLOT, LIVE]) Object.defineProperty(out, k, {value: null, writable: true});
    return out;
  }
  // fresh: the lists are of a project nothing refers to yet, and each item with a path is replaced by one that can be
  // packed. Without it only such items are packed again, in place.
  function packPoints(target, {minPoints = 1024, fresh = false, lists = false} = {}) {
    const found = [], none = {packed: 0, points: 0}; let points = 0, cells = 0;
    for (const list of lists ? target : [target]) for (let k = 0; k < list.length; k++) {
      const item = list[k], path = fresh ? poolable(item) : item && isPooled(item) && item[POOL] === null && !Object.isFrozen(item) ? item[LIVE] : null;
      if (!path?.length || !isPath(path)) continue;
      const exact = path.every(([x, y]) => onGrid(x) && onGrid(y));
      found.push({list, k, path, exact}); points += path.length; cells += exact ? path.length : 2 * path.length;
    }
    if (!found.length || points < minPoints) return none;
    const n = found.length, pool = {points: new Points([]), start: new Uint32Array(n), count: new Uint32Array(n), exact: new Uint8Array(n)};
    pool.points.hold(cells);
    found.forEach(({list, k, path, exact}, at) => {
      const item = fresh ? list[k] = pooled(list[k]) : list[k];
      pool.start[at] = pool.points.put(path, exact); pool.count[at] = path.length; pool.exact[at] = +exact;
      item[POOL] = pool; item[SLOT] = at; item[LIVE] = null;
    });
    return {packed: n, points};
  }
  const pathOf = row => Row.is(row) ? Row.table(row).at[places.get("points")] : undefined;
  function pointCount(row) {
    if (isPointsPacked(row)) return row[POOL].count[row[SLOT]];
    const c = pathOf(row); return c?.type === POINTS ? c.count[Row.slot(row)] : Array.isArray(row.points) ? row.points.length : 0;
  }
  function readPoints(row, out) {
    if (isPointsPacked(row)) { const pool = row[POOL], at = row[SLOT], n = pool.count[at]; pool.points.read(pool.start[at], n, pool.exact[at], out); return n; }
    const c = pathOf(row); if (c?.type !== POINTS) return -1;
    const table = Row.table(row), slot = Row.slot(row), n = c.count[slot];
    table.board.points.read(c.data[slot], n, table.exact, out); return n;
  }
  function ofKind(items, kind) {
    const out = [], place = placeOf("kind");
    if (!Row.is(items[0])) { for (const row of items) if (row.kind === kind) out.push(row); return out; }
    for (const row of items) if ((Row.is(row) ? Row.kind(row, place) : row.kind) === kind) out.push(row);
    return out;
  }
  return {make, is: Row.is, has, plain, pointCount, readPoints, ofKind, packPoints, isPointsPacked};
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedBoard;
