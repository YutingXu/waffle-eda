"use strict";
// WafflePackedBoard: a board's rows (its items) held as typed columns, for a mirror that keeps a whole
// board. A row is read through a small view with the row's own field names, one view for the row's life,
// so lists, Maps and === work on it as on the plain object. Every value reads back bit for bit, in the
// row's key order (plain). Not WafflePackedStore, which holds what is derived from the items.
//
// Tables. One per kind, exact key order, value type of each key, and whether every number of the row is on
// the grid (whole 1e-6 mm within Int32). A field is one column:
//   number     Int32 on the grid, else Float64 (-0, NaN and infinities too)
//   string     Uint32 index into the board's counted strings; the id, unique, is kept as it is
//   boolean    Uint8
//   points     start and count in the board's one pool of points, two Int32 or two Float64 each
//   null, undefined and the kind are the table's; anything else is kept by reference and must not be edited
//
// Views. A view cannot be written: assigning to it throws. Its fields are not own properties, so a
// whole-row expression ({...row}, Object.keys, JSON.stringify) needs plain(row), and an own-key test has().
//   make() -> a board's tables:
//     add(row) -> its view
//     replace(view, row) -> a view of the row as it was; view is the row as it is now
//     release(view)   its slot may be reused, and any later read of the view throws
//     releaseLater(view)   the same once nothing holds the view any more; until then it reads as before. For
//                          a mirror whose replaced rows may still be held by code it does not own. Without
//                          FinalizationRegistry the slot is never reused
//     bytes() -> {columns, points, strings, handles, total, tables, rows, leaving}   leaving: of the rows,
//                          those waiting for releaseLater
//   is(row), has(row, key), plain(row), pointCount(row): a view or a plain row alike
//   readPoints(row, out): a view's points as x, y, x, y… into out, and how many. -1 for a plain row and for
//     points that are no list of number pairs: row.points is then the list itself, and makes nothing
globalThis.WafflePackedBoard = (() => {
  const GRID = 1e6, LIMIT = 2147483647;
  const INT = 0, FLOAT = 1, STRING = 2, FLAG = 3, POINTS = 4, HANDLE = 5, ID = 6, SAME = 7;
  const COLUMN = {[INT]: Int32Array, [FLOAT]: Float64Array, [STRING]: Uint32Array, [FLAG]: Uint8Array, [POINTS]: Uint32Array};
  // Field name -> its place in every table's `at`.
  const places = new Map();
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
  const released = () => { throw Error("A packed row was read after its release."); };

  // A view: its table (null once released) and its slot there.
  class Row {
    #table; #slot;
    constructor(table, slot) { this.#table = table; this.#slot = slot; Object.preventExtensions(this); }
    static is = v => typeof v === "object" && v !== null && #table in v;
    static table = view => view.#table ?? released();
    static slot = view => view.#slot;
    static move(view, table, slot) { view.#table = table; view.#slot = slot; }
    static field(key, place) {
      const absent = Object.prototype[key];
      Object.defineProperty(Row.prototype, key, {configurable: true, enumerable: true, get() {
        const table = this.#table ?? released(), column = table.at[place];
        return column === undefined ? absent : table.read(column, this.#slot);
      }});
    }
    toJSON() { throw Error("A packed row has no JSON of its own: use WafflePackedBoard.plain(row)."); }
  }

  class Table {
    constructor(board, row, exact) {
      this.board = board; this.exact = exact; this.capacity = 0; this.end = 0; this.free = [];
      this.at = [];
      this.columns = Object.keys(row).map(key => {
        let place = places.get(key), type = typeOf(key, row[key]);
        if (place === undefined) { places.set(key, place = places.size); Row.field(key, place); }
        if (type === FLOAT && exact) type = INT;
        const column = {key, type, data: type === SAME ? row[key] : COLUMN[type] ? new COLUMN[type](0) : [], count: type === POINTS ? new Uint32Array(0) : null};
        return this.at[place] = column;
      });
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
        case POINTS: {
          const flat = [], out = [];
          this.board.points.read(c.data[slot], c.count[slot], this.exact, flat);
          for (let i = 0; i < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
          return out;
        }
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
    read(start, count, exact, out) {
      if (exact) for (let i = 0, k = 2 * start; i < 2 * count; i++, k++) out[i] = this.grid[k] / GRID;
      else for (let i = 0; i < 2 * count; i++) out[i] = this.wide[start + i];
    }
  }

  // Told when a view given to releaseLater has been collected.
  const gone = typeof FinalizationRegistry === "function" ? new FinalizationRegistry(({table, slot}) => { table.clear(slot); table.board.leaving--; }) : null;

  function make() {
    const tables = [], board = {strings: new Strings(), points: new Points(tables), leaving: 0}, root = new Map();
    // The row's table, by a walk over its keys and the type of each value.
    function tableOf(row) {
      let node = root, exact = true;
      for (const key of Object.keys(row)) {
        const v = row[key], type = typeOf(key, v), mark = type === SAME ? v : type;
        if (type === FLOAT) exact &&= onGrid(v);
        else if (type === POINTS) exact &&= v.every(([x, y]) => onGrid(x) && onGrid(y));
        let next = node.get(key);
        if (!next) node.set(key, next = new Map());
        node = next.get(mark);
        if (!node) next.set(mark, node = new Map());
      }
      let table = node.get(exact);
      if (!table) { node.set(exact, table = new Table(board, row, exact)); tables.push(table); }
      return table;
    }
    const add = row => { const table = tableOf(row); return new Row(table, table.put(row)); };
    function replace(view, row) {
      const past = new Row(Row.table(view), Row.slot(view)), table = tableOf(row);
      Row.move(view, table, table.put(row));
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
    // What the tables hold: their arrays with the spare room, eight bytes an entry of a list, and a string as
    // sixteen bytes and its characters. Values kept by reference count as their entry only.
    function bytes() {
      const out = {columns: 0, points: board.points.wide.byteLength, strings: 0, handles: 0, total: 0, tables: tables.length, rows: 0, leaving: board.leaving};
      const text = s => { let wide = 1; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) wide = 2; return 16 + wide * s.length; };
      for (const t of tables) {
        out.rows += t.end - t.free.length;
        for (const c of t.columns) {
          if (COLUMN[c.type]) out.columns += c.data.byteLength + (c.count ? c.count.byteLength : 0);
          else if (c.type === ID) for (const id of c.data) out.strings += 8 + (id === undefined ? 0 : text(id));
          else if (c.type === HANDLE) out.handles += 8 * c.data.length;
        }
      }
      // An entry of the list, its count, and its entry in the map from string to index.
      for (const s of board.strings.list) out.strings += 40 + (s === undefined ? 0 : text(s));
      out.total = out.columns + out.points + out.strings + out.handles;
      return out;
    }
    return {add, replace, release, releaseLater, bytes};
  }

  // An own-key test, for a view and a plain object alike.
  const has = (row, key) => Row.is(row) ? Row.table(row).at[places.get(key)] !== undefined : Object.hasOwn(row, key);
  // The row as a plain object; a plain row is itself.
  function plain(row) {
    if (!Row.is(row)) return row;
    const out = {}, table = Row.table(row), slot = Row.slot(row);
    for (const c of table.columns) {
      const value = table.read(c, slot);
      if (c.key === "__proto__") Object.defineProperty(out, c.key, {value, writable: true, enumerable: true, configurable: true});
      else out[c.key] = value;
    }
    return out;
  }
  const pathOf = row => Row.is(row) ? Row.table(row).at[places.get("points")] : undefined;
  const pointCount = row => { const c = pathOf(row); return c?.type === POINTS ? c.count[Row.slot(row)] : Array.isArray(row.points) ? row.points.length : 0; };
  function readPoints(row, out) {
    const c = pathOf(row);
    if (c?.type !== POINTS) return -1;
    const table = Row.table(row), slot = Row.slot(row), n = c.count[slot];
    table.board.points.read(c.data[slot], n, table.exact, out);
    return n;
  }
  return {make, is: Row.is, has, plain, pointCount, readPoints};
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedBoard;
