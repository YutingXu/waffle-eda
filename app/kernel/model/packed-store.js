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
//   layer       Uint16   index into tables.layer: WaffleLayers.boardLayer
//   net         Uint32   index into tables.net (0: no net)
//   flags       Uint8    flags.box (box holds the extent), flags.keepout, flags.cutout, flags.beyond,
//                        flags.path (the points are a path, not a placement)
//   box         Int32 ×4 the physical extent [x0, y0, x1, y1], WaffleGeometryReceipts.boardItemBounds rounded outwards
//   start       Uint32   the row's points in coords: the path as WaffleGeometryCurves.pathPoints flattens
//   length      Uint32   it, else the placement [x, y]; x, y alternate (length counts both)
//   fstart      Uint32   the row's features (fcount of them) in the feature table
//   istart      Uint32   their ink (ilength values) in the ink pool
//   width       Int32    a path's stroke width: WafflePCBAppearance.boardStrokeWidth (0: none)
//   drill       Int32    a via's or pad's drill
//   generation  Uint32
// Lengths are integer nanometres (millimetres × 10^6, the grid Waffle.units snaps to). Int32 holds
// ±LIMIT nm (2.147 m) about the origin; the model accepts more. A box is clamped outwards to ±LIMIT: a
// query box within ±(LIMIT - 1) nm meets the clamped box exactly when it meets the true one (a box wholly
// beyond clamps onto the limit, which no such query reaches). A row whose points, width or drill do not
// fit has flags.beyond and no points, width or drill: a consumer that needs them asks the owner. Strings
// are interned per store in tables whose entry 0 is "" (see intern). A poured polygon has no extent of
// its own (its copper belongs to the board, whose pour state online DRC reads it from), so its row has
// no box flag. counts is the work done (rebuilds, rows derived, pool values moved), which tests measure
// cost by.
//
// Features. What an item makes, as resolved geometry resolves it (WaffleGeometryReceipts.boardItemGeometry:
// its features, then its bores), one feature row each, the rows of an item together:
//   role, layer, net, member  indices into tables of the same names (member: the feature's key member, as JSON)
//   meta     Uint32    index into tables.meta: JSON of what the ink does not hold (a text's placement; a
//                      bore's to, z, operation, plating, treatment and primary), "" for none. Its numbers
//                      are each a 0, the values at the head of the feature's ink: a move changes the ink,
//                      not the string. A key whose value is undefined is kept (as HOLE).
//   flags    Uint8     flags.clear: the feature clears (polarity "clear")
//   shape    Uint8     stroke, region or flash ink; a round or slot bore cutter
//   box      Int32 ×4  the feature's bounds rounded outwards and clamped, in nanometres
//   width    Float64   a stroke's width, a cutter's diameter
//   at, size Uint32    its ink: values [at, at + size) of the item's ink
// Ink and feature widths are exact (Float64, in millimetres), the one exception to nanometres: output
// formats print resolved geometry, and it is off the nanometre grid. Of the ink lengths on three imported
// boards, 1.5 % (BW1097), 2.2 % (iMX8M) and 4.8 % (ODrive v3) are a whole number of nanometres, and of
// stroke and cutter widths 69 %, 4 % and 40 % (imported units, rotated lands, text strokes); boxes, which
// queries read, are nanometres. A feature's ink is its meta's numbers, then its own. A path is its edge
// count and its edges: a line
// (op, a, b), a line from where the last one ended (op, b), an arc (op, center, radius, start, sweep and
// the end angle WaffleGeometryCurves.arcEndAngle gives), an elliptical arc (op, center, both axes, start,
// sweep). An area is its island count, and per island the hole count, the outer path and each hole's. A
// stroke is a path, a region an area, a flash its frame (at, clockwiseDegrees, mirrorLocalX) and the
// index of its aperture in tables.aperture (each an area, in the land's own frame, so every placement of
// one footprint's land shares it), a round cutter its centre, a slot cutter its centreline path. made()
// decodes them. The board's own features (its profile and poured copper) are not rows here.
//
// Following the journal. read() compares the journal's versions of the document (documentVersions) with
// those of the last read. Item records are applied row by row (recordedChanges); a library change derives
// again the parts of the definitions it names (libraryChanges, documentItems().uses); the objects whose
// text shows a field of an edited object follow it (WaffleNoteFields.shownIndex). What else the
// geometry reads rebuilds, as for resolved geometry (WaffleGeometryReceipts.geometryRebuilds: a new journal
// floor, a board field, the project or its parameters); a drag reads nothing (WaffleGeometryReceipts.liveDrag). A
// rebuild derives every item again but keeps each id's slot and logs only the rows that came out
// different, so a follower's delta still holds across it, unless it starts the tables afresh (see intern).
// An item's features are derived with its row. A read derives every row it will write before it writes
// any, so when an owner throws the store is as it was; when a write throws (an allocation failing) the
// store is dropped, and the next read returns a new one.
//
// Revisions. A read that changes a row is one revision. Revisions are counted across all stores, so a
// revision one store handed out is never another's: delta(r) answers null for a revision this store did
// not hand out or no longer logs (take a snapshot). The log holds (revision, slot and op) for each row
// written since floor, and is halved once it holds more than two entries per row. A delta folds it into
// added, changed and removed slots (a slot freed and taken again after r is in removed and in added:
// apply removed first).
//
// Pools. Coordinates, feature rows and ink are each one pool of runs, a run per item. A row whose run
// changes length takes a new run at the end and leaves its old one as garbage. When a pool is full and
// garbage is at least half of what it holds, the live runs are copied into a fresh pool; otherwise it
// grows by half. A copy moves no more values than the changes since the last one discarded, so a change
// costs amortised O(its size) (the dynamic-table argument, CLRS §17.4).
//
// Reading. The store's arrays are never handed out: a read reallocates a column or pool that grows and
// rewrites rows in place, so a held array would go stale without a sign. A reader in this thread asks for
// a row at a time (row, made, kind, generation, current), each answer a copy of the row as it is now; any
// other reader takes a message, whose buffer is its own. row() and made() decode a message's rows too.
// A handle (slot, generation) is good for the store that gave it; read() answers the store to use.
//
// Messages. snapshot() and delta() send one buffer and the lists of its columns ([name, type, byte offset,
// length], widest elements first so each is aligned): columns for the items (and a delta's added, changed
// and removed), features for the feature rows and ink. views({buffer, columns}) gives either as arrays.
// The buffer is a copy: the store goes on with its own. Shared memory (a SharedArrayBuffer read in place
// by workers) is not this: rows are written in place and slots reused, so a concurrent reader would see
// torn rows. It would take a publication protocol, double buffering with an atomic generation (a reader
// takes the published half and never waits on the writer); and WebKit under Waffle's custom scheme has no
// SharedArrayBuffer (issue 252; loopback has it).
globalThis.WafflePackedStore = (() => {
  const G = globalThis, NM = 1e6, LIMIT = 2147483647, TOLERANCE = .001;
  const BOX = 1, KEEPOUT = 2, CUTOUT = 4, BEYOND = 8, PATH = 16, CLEAR = 1, CHANGE = 0, ADD = 1, REMOVE = 2;
  const SHAPES = ["", "stroke", "region", "flash", "round", "slot"], LINE = 0, JOIN = 1, ARC = 2, ELLIPSE = 3;
  const COLUMNS = [["kind", Uint8Array, 1], ["layer", Uint16Array, 1], ["net", Uint32Array, 1], ["flags", Uint8Array, 1],
    ["box", Int32Array, 4], ["start", Uint32Array, 1], ["length", Uint32Array, 1], ["fstart", Uint32Array, 1],
    ["fcount", Uint32Array, 1], ["istart", Uint32Array, 1], ["ilength", Uint32Array, 1], ["width", Int32Array, 1],
    ["drill", Int32Array, 1], ["generation", Uint32Array, 1]];
  const FEATURES = [["role", Uint8Array, 1], ["layer", Uint16Array, 1], ["net", Uint32Array, 1], ["member", Uint32Array, 1],
    ["meta", Uint32Array, 1], ["flags", Uint8Array, 1], ["shape", Uint8Array, 1], ["box", Int32Array, 4],
    ["width", Float64Array, 1], ["at", Uint32Array, 1], ["size", Uint32Array, 1]];
  // Each pool's columns live with the item columns (cols) or the feature columns (fcols).
  const POOLS = [
    {name: "coords", into: "cols", start: "start", length: "length", columns: [["coords", Int32Array, 1]]},
    {name: "features", into: "fcols", start: "fstart", length: "fcount", columns: FEATURES},
    {name: "ink", into: "fcols", start: "istart", length: "ilength", columns: [["ink", Float64Array, 1]]}];
  // The string columns of a row and of a feature row: interned when the row is written.
  const ROW_STRINGS = ["kind", "layer", "net"], FEATURE_STRINGS = ["role", "layer", "net", "member", "meta"];
  const INTERNED = ["kind", "layer", "net", "role", "member", "meta", "aperture"];
  const BOUND = Object.fromEntries([...COLUMNS, ...FEATURES, ["aperture", Uint32Array]].filter(([name]) => INTERNED.includes(name))
    .map(([name, T]) => [name, 2 ** (8 * T.BYTES_PER_ELEMENT)]));
  const NONE = new Int32Array(0), RESTART = 64, stores = new WeakMap();
  let clock = 0;
  const fits = n => n >= -LIMIT && n <= LIMIT;
  const clamp = n => n < -LIMIT ? -LIMIT : n > LIMIT ? LIMIT : n;
  const outward = b => [clamp(Math.floor(b[0] * NM)), clamp(Math.floor(b[1] * NM)), clamp(Math.ceil(b[2] * NM)), clamp(Math.ceil(b[3] * NM))];
  // How many of the n entries of list (every stride-th value a revision, ascending) are at or before revision r.
  function upTo(list, stride, n, r) {
    let lo = 0, hi = n;
    while (lo < hi) { const m = lo + hi >> 1; if (list[m * stride] > r) hi = m; else lo = m + 1; }
    return lo;
  }

  function create(project, doc) {
    const s = {project, doc, v: null, resolve: null, defs: new Map(), rows: 0, count: 0, slots: new Map(), ids: [], free: [],
      cols: {}, fcols: {}, used: {}, garbage: {}, tables: {}, revision: 0, next: 0, floor: 0, log: new Uint32Array(2048), logged: 0,
      counts: {rebuilds: 0, derived: 0, moved: 0}, shown: G.WaffleNoteFields?.shownIndex() ?? null};
    for (const name of INTERNED) s.tables[name] = {list: [name === "aperture" ? new Float64Array(0) : ""], index: new Map([["", 0]]), at: [0]};
    s.lists = Object.fromEntries(INTERNED.map(name => [name, s.tables[name].list]));
    for (const P of POOLS) {
      s.used[P.name] = s.garbage[P.name] = 0;
      for (const [name, T, width] of P.columns) s[P.into][name] = new T(256 * width);
    }
    resize(s, 256);
    s.api = Object.freeze({
      get revision() { return s.revision; },
      // Slots below rows hold a row or are free (kind 0); live rows: count.
      get rows() { return s.rows; },
      get count() { return s.count; },
      // The bytes its typed arrays hold (columns, pools and log).
      get bytes() { return [...Object.values(s.cols), ...Object.values(s.fcols)].reduce((sum, column) => sum + column.byteLength, s.log.byteLength); },
      get counts() { return {...s.counts}; },
      slot: id => s.slots.get(id) ?? -1,
      id: slot => s.ids[slot],
      // Kind numbers are this store's own (the kernel has no one kind table yet): ask by name.
      kind: slot => s.lists.kind[s.cols.kind[slot]],
      row: slot => row(s.cols, s.lists, slot),
      made: slot => made(s.cols, s.fcols, s.lists, slot),
      generation: slot => s.cols.generation[slot],
      current: (slot, generation) => s.ids[slot] !== undefined && s.cols.generation[slot] === generation,
      snapshot: () => snapshot(s),
      delta: r => delta(s, r)
    });
    return s;
  }
  function resize(s, capacity) {
    const was = s.cols, cols = {coords: was.coords};
    for (const [name, T, width] of COLUMNS) {
      cols[name] = new T(capacity * width);
      if (was[name]) cols[name].set(was[name]);
    }
    s.cols = cols;
  }
  // Between rebuilds tables only grow: a receiver holds them by position and a delta sends only their
  // new tail, so dropping a string would renumber rows it holds. A rebuild starts them afresh once one
  // holds more than twice the values the board uses, plus RESTART (text since edited, nets since renamed,
  // apertures of rules since changed): it writes every row again and is a new floor, so followers take a
  // snapshot. A table holds at most that, plus the values new since the last rebuild.
  function intern(s, name, value, key = value) {
    const t = s.tables[name];
    let k = t.index.get(key);
    if (k === undefined) { k = t.list.length; t.list.push(value); t.at.push(s.next); t.index.set(key, k); }
    return k;
  }

  // Ink, encoded (see Features above) and decoded.
  function path(edges, out) {
    out.push(edges.length);
    let end = null;
    for (const e of edges) {
      if (e.kind === "line") {
        if (end && Object.is(end[0], e.a[0]) && Object.is(end[1], e.a[1])) out.push(JOIN, e.b[0], e.b[1]);
        else out.push(LINE, e.a[0], e.a[1], e.b[0], e.b[1]);
        end = e.b;
        continue;
      }
      if (e.kind === "arc") out.push(ARC, e.center[0], e.center[1], e.radius, e.start, e.sweep, G.WaffleGeometryCurves.arcEndAngle(e));
      else if (e.kind === "ellipseArc") out.push(ELLIPSE, ...e.center, ...e.cosineAxis, ...e.sineAxis, e.start, e.sweep);
      else throw TypeError("The packed store has no form for a " + e.kind + " edge");
      end = null;
    }
  }
  function area(islands, out) {
    out.push(islands.length);
    for (const {outer, holes} of islands) { out.push(holes.length); path(outer, out); for (const hole of holes) path(hole, out); }
  }
  function readPath(r) {
    const edges = [], n = r.ink[r.k++];
    let end = null;
    for (let e = 0; e < n; e++) {
      const op = r.ink[r.k++], take = () => r.ink[r.k++], xy = () => [take(), take()];
      if (op === LINE || op === JOIN) {
        const a = op === LINE ? xy() : end, b = xy();
        edges.push({kind: "line", a, b}); end = b;
        continue;
      }
      if (op === ARC) edges.push({kind: "arc", center: xy(), radius: take(), start: take(), sweep: take(), end: take()});
      else edges.push({kind: "ellipseArc", center: xy(), cosineAxis: xy(), sineAxis: xy(), start: take(), sweep: take()});
      end = null;
    }
    return edges;
  }
  function readArea(r) {
    const islands = [], n = r.ink[r.k++];
    for (let i = 0; i < n; i++) {
      const holes = r.ink[r.k++], outer = readPath(r);
      islands.push({outer, holes: Array.from({length: holes}, () => readPath(r))});
    }
    return islands;
  }
  // A feature's meta, as JSON with each number a 0 and its value pushed to the ink, exact; and back,
  // taking the numbers from reader r. JSON drops a key whose value is undefined: HOLE keeps it.
  const HOLE = "\u0000";
  const held = (value, ink) => JSON.stringify(value, (key, v) => typeof v === "number" ? (ink.push(v), 0) : v === undefined ? {[HOLE]: true} : v);
  function fill(v, r) {
    if (typeof v === "number") return r.ink[r.k++];
    if (v === null || typeof v !== "object") return v;
    if (Object.hasOwn(v, HOLE)) return undefined;
    for (const key in v) v[key] = fill(v[key], r);
    return v;
  }
  // An aperture's key: its bits, so that -0 and 0 stay apart.
  function bits(values) {
    const words = new Uint16Array(values.buffer);
    let key = "";
    for (let k = 0; k < words.length; k += 8192) key += String.fromCharCode(...words.subarray(k, k + 8192));
    return key;
  }
  // The feature rows and ink of what an item makes; their strings and apertures are interned when written.
  function features({features, bores}) {
    const n = features.length + bores.length, ink = [], apertures = [];
    const values = Object.fromEntries(FEATURES.filter(([name]) => !FEATURE_STRINGS.includes(name)).map(([name, T, width]) => [name, new T(n * width)]));
    const strings = Object.fromEntries(FEATURE_STRINGS.map(name => [name, []]));
    const row = (k, key, layer, net, meta, flags, shape, bounds, width) => {
      strings.role.push(key.role ?? "bore"); strings.layer.push(layer); strings.net.push(net ?? "");
      strings.member.push(JSON.stringify(key.member));
      values.flags[k] = flags; values.shape[k] = SHAPES.indexOf(shape);
      values.box.set(outward(bounds), 4 * k); values.width[k] = width; values.at[k] = ink.length;
      strings.meta.push(meta ? held(meta, ink) : "");
    };
    features.forEach((f, k) => {
      const {ink: i} = f;
      row(k, f.key, f.key.layer, f.net, f.text, f.polarity === "clear" ? CLEAR : 0, i.kind, f.bounds,
        i.kind === "stroke" ? i.width : 0);
      if (i.kind === "stroke") path(i.centerline, ink);
      else if (i.kind === "region") area(i.islands, ink);
      else {
        const aperture = [];
        area(i.aperture, aperture);
        const shape = Float64Array.from(aperture);
        ink.push(i.at[0], i.at[1], i.clockwiseDegrees, i.mirrorLocalX ? 1 : 0, 0);
        apertures.push({at: ink.length - 1, values: shape, key: bits(shape)});
      }
      values.size[k] = ink.length - values.at[k];
    });
    bores.forEach(({bore: b, bounds}, j) => {
      const k = features.length + j, {cutter} = b;
      row(k, b.key, b.from, null, {to: b.to, z: b.z, operation: b.operation, plated: b.plated, treatment: b.treatment,
        ...(b.primary ? {primary: b.primary.member} : null)}, 0, cutter.kind, bounds, cutter.diameter);
      if (cutter.kind === "round") ink.push(cutter.at[0], cutter.at[1]);
      else path(cutter.centerline, ink);
      values.size[k] = ink.length - values.at[k];
    });
    return {features: {length: n, values, strings}, ink: {length: ink.length, values: {ink: Float64Array.from(ink)}, apertures}};
  }
  // Row slot of item columns C (a store's, or a message's) with string tables T, decoded.
  function row(C, T, slot) {
    return {kind: T.kind[C.kind[slot]], layer: T.layer[C.layer[slot]], net: T.net[C.net[slot]], flags: C.flags[slot],
      box: Array.from(C.box.subarray(4 * slot, 4 * slot + 4)), xy: Array.from(C.coords.subarray(C.start[slot], C.start[slot] + C.length[slot])),
      width: C.width[slot], drill: C.drill[slot]};
  }
  // The features and bores of row slot of item columns C and feature columns F (a store's, or a
  // message's) with string tables T, decoded: what resolved geometry gave, but for the owner of each key
  // (the item's), bounds as the box in nanometres, and an arc's end angle as its end.
  function made(C, F, T, slot) {
    const out = {features: [], bores: []};
    for (let k = C.fstart[slot], last = k + C.fcount[slot]; k < last; k++) {
      const r = {ink: F.ink, k: C.istart[slot] + F.at[k]}, shape = SHAPES[F.shape[k]], meta = T.meta[F.meta[k]];
      const member = JSON.parse(T.member[F.member[k]]), layer = T.layer[F.layer[k]], box = Array.from(F.box.subarray(4 * k, 4 * k + 4));
      const extra = meta ? fill(JSON.parse(meta), r) : null;
      if (shape === "round" || shape === "slot") {
        const {to, ...rest} = extra;
        const cutter = shape === "round" ? {kind: shape, at: [F.ink[r.k], F.ink[r.k + 1]], diameter: F.width[k]} :
          {kind: shape, centerline: readPath(r), diameter: F.width[k]};
        out.bores.push({member, from: layer, to, ...rest, cutter, box});
        continue;
      }
      const ink = shape === "stroke" ? {kind: shape, centerline: readPath(r), width: F.width[k]} :
        shape === "region" ? {kind: shape, islands: readArea(r)} :
          {kind: shape, at: [r.ink[r.k++], r.ink[r.k++]], clockwiseDegrees: r.ink[r.k++], mirrorLocalX: r.ink[r.k++] === 1,
            aperture: readArea({ink: T.aperture[r.ink[r.k]], k: 0})};
      out.features.push({member, role: T.role[F.role[k]], layer, net: T.net[F.net[k]] || null,
        polarity: F.flags[k] & CLEAR ? "clear" : "add", ink, box, ...(extra ? {text: extra} : null)});
    }
    return out;
  }

  // The row of an item, from the owners of each derivation; its strings are interned when it is written.
  function derive(resolve, item) {
    const PCB = G.WafflePCBAppearance, isPath = Array.isArray(item.points), resolved = resolve(item), extent = resolved.bounds;
    const points = isPath ? G.WaffleGeometryCurves.pathPoints(item, TOLERANCE) :
      Number.isFinite(item.x) && Number.isFinite(item.y) ? [[item.x, item.y]] : [];
    let xy = new Int32Array(points.length * 2), beyond = false;
    for (let k = 0; k < points.length; k++) {
      const x = Math.round(points[k][0] * NM), y = Math.round(points[k][1] * NM);
      if (!fits(x) || !fits(y)) beyond = true;
      xy[2 * k] = x; xy[2 * k + 1] = y;
    }
    let width = isPath ? Math.round((PCB.boardStrokeWidth(item) ?? 0) * NM) : 0, drill = item.drill > 0 ? Math.round(item.drill * NM) : 0;
    if (beyond || !fits(width) || !fits(drill)) { beyond = true; xy = NONE; width = drill = 0; }
    return {kind: item.kind, layer: WaffleLayers.boardLayer(item), net: typeof item.net === "string" ? item.net : "",
      flags: (extent ? BOX : 0) | (item.keepout ? KEEPOUT : 0) | (item.cutout ? CUTOUT : 0) | (beyond ? BEYOND : 0) | (isPath ? PATH : 0),
      box: extent ? outward(extent) : [0, 0, 0, 0], width, drill,
      runs: {coords: {length: xy.length, values: {coords: xy}}, ...features(resolved)}};
  }
  // The distinct table keys of derived rows: {name: Set of keys}.
  function keys(rows) {
    const out = Object.fromEntries(INTERNED.map(name => [name, new Set()]));
    for (const row of rows) {
      if (!row) continue;
      for (const name of ROW_STRINGS) out[name].add(row[name]);
      for (const name of FEATURE_STRINGS) for (const value of row.runs.features.strings[name]) out[name].add(value);
      for (const {key} of row.runs.ink.apertures) out.aperture.add(key);
    }
    return out;
  }
  function same(s, slot, row) {
    const C = s.cols, T = s.tables;
    for (const name of ROW_STRINGS) if (C[name][slot] !== T[name].index.get(row[name])) return false;
    if (C.flags[slot] !== row.flags || C.width[slot] !== row.width || C.drill[slot] !== row.drill) return false;
    for (let k = 0; k < 4; k++) if (C.box[4 * slot + k] !== row.box[k]) return false;
    // A flash's aperture is the index it has; one not yet interned gets 0, which no aperture has.
    for (const a of row.runs.ink.apertures) row.runs.ink.values.ink[a.at] = T.aperture.index.get(a.key) ?? 0;
    for (const P of POOLS) {
      const run = row.runs[P.name], at = C[P.start][slot];
      if (C[P.length][slot] !== run.length) return false;
      for (const [name, , width] of P.columns) {
        const have = s[P.into][name], strings = run.strings?.[name];
        if (strings) { for (let k = 0; k < strings.length; k++) if (have[at + k] !== T[name].index.get(strings[k])) return false; continue; }
        const want = run.values[name];
        for (let k = 0; k < want.length; k++) if (!Object.is(have[at * width + k], want[k])) return false;
      }
    }
    return true;
  }
  function write(s, item, row) {
    let slot = s.slots.get(item.id), op = CHANGE;
    if (slot === undefined) { slot = take(s, item.id); op = ADD; }
    else if (same(s, slot, row)) return;
    const C = s.cols, {features, ink} = row.runs;
    for (const name of ROW_STRINGS) C[name][slot] = intern(s, name, row[name]);
    C.flags[slot] = row.flags; C.width[slot] = row.width; C.drill[slot] = row.drill;
    C.box.set(row.box, 4 * slot);
    for (const name of FEATURE_STRINGS) features.values[name] = Uint32Array.from(features.strings[name], value => intern(s, name, value));
    for (const a of ink.apertures) ink.values.ink[a.at] = intern(s, "aperture", a.values, a.key);
    for (const P of POOLS) place(s, P, slot, row.runs[P.name]);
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
    for (const P of POOLS) { s.garbage[P.name] += C[P.length][slot]; C[P.start][slot] = C[P.length][slot] = 0; }
    C.kind[slot] = 0; C.generation[slot]++;
    log(s, slot, REMOVE);
  }
  const capacity = (s, P) => s[P.into][P.columns[0][0]].length / P.columns[0][2];
  // The run of a pool's rows an item owns, rewritten; a run of another length goes at the pool's end.
  function place(s, P, slot, run) {
    const C = s.cols, into = s[P.into];
    if (C[P.length][slot] !== run.length) {
      s.garbage[P.name] += C[P.length][slot]; C[P.length][slot] = 0;
      if (s.used[P.name] + run.length > capacity(s, P)) room(s, P, run.length);
      C[P.start][slot] = s.used[P.name]; C[P.length][slot] = run.length; s.used[P.name] += run.length;
    }
    for (const [name, , width] of P.columns) into[name].set(run.values[name], C[P.start][slot] * width);
  }
  // A pool with room for n more rows: the live runs copied into a fresh one, or the pool grown by half.
  function room(s, P, n) {
    const C = s.cols, into = s[P.into], used = s.used[P.name], compact = 2 * s.garbage[P.name] >= used;
    const keep = compact ? used - s.garbage[P.name] : used, size = Math.max(capacity(s, P), Math.ceil(1.5 * (keep + n))), old = {};
    for (const [name, T, width] of P.columns) { old[name] = into[name]; into[name] = new T(size * width); }
    s.counts.moved += keep;
    if (!compact) { for (const [name, , width] of P.columns) into[name].set(old[name].subarray(0, used * width)); return; }
    let at = 0;
    for (let slot = 0; slot < s.rows; slot++) {
      const k = C[P.length][slot], from = C[P.start][slot];
      if (!k) continue;
      for (const [name, , width] of P.columns) into[name].set(old[name].subarray(from * width, (from + k) * width), at * width);
      C[P.start][slot] = at; at += k;
    }
    s.used[P.name] = at; s.garbage[P.name] = 0;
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
  // What a read must write, in order: [item] to derive and write, [undefined, slot] to remove; the
  // resolver to derive with, and whether this is a rebuild. Null: the geometry cannot be read now.
  function plan(s, U, was, v) {
    const whole = G.WaffleGeometryReceipts.geometryRebuilds(was, v);
    const defs = !whole && v.library !== was.library ? U.libraryChanges(was.library, v.library) : null;
    if (whole || v.library !== was.library && !defs) {
      define(s);
      const resolve = G.WaffleGeometryReceipts.boardItemGeometry(s.project, s.doc, s.defs);
      if (!resolve) return null;
      const seen = new Set(), ops = [];
      for (const item of s.doc.items) {
        if (seen.has(item.id)) throw Error("A board has duplicate authored item IDs");
        seen.add(item.id); ops.push([item]);
      }
      for (let slot = 0; slot < s.rows; slot++) if (s.ids[slot] !== undefined && !seen.has(s.ids[slot])) ops.push([undefined, slot]);
      return {resolve, ops, rebuild: true};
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
    // The objects whose text shows a field of an edited object (both its sides), or every such object after
    // a library change or another document's edit: the same index and rule as resolved geometry's.
    let every = !!defs?.size || v.others !== was.others;
    if (s.shown?.size && (change || every)) {
      const sides = [], queued = new Set(ops.map(([item, slot]) => item ? item.id : s.ids[slot]));
      // Each edited object as it was and is (WaffleEditSummary reads the facts of an object as it was).
      const edited = every ? null : G.WaffleEditSummary.of(s.doc, was.seq, {store: U, defs: s.defs});
      if (edited) for (const o of edited.objects.values()) sides.push(o.was?.item, o.now?.item);
      else every = true;
      for (const [id, item] of s.shown.dependents(sides, every)) if (!queued.has(id) && s.slots.has(id)) ops.push([item]);
    }
    return {resolve: s.resolve, ops, rebuild: false};
  }
  // The board's store, brought up to the journal; null when the journal cannot place the board now (an
  // edit not yet recorded, a drag in progress, a rule scope whose query module is not loaded), as
  // WaffleResolvedGeometry.readEditor.
  function read(project, doc) {
    const U = G.WaffleUndoStore;
    if (doc?.kind !== "pcb" || G.WaffleGeometryReceipts.liveDrag(project)) return null;
    const v = U.documentVersions(doc, project, true);
    if (!v) return null;
    let s = stores.get(doc);
    if (s?.project !== project) stores.set(doc, s = create(project, doc));
    const was = s.v, p = plan(s, U, was, v);
    if (!p) return null;
    const rows = p.ops.map(([item]) => item && derive(p.resolve, item)), T = s.tables, used = keys(rows);
    const restart = p.rebuild && !!was && INTERNED.some(name => T[name].list.length > 2 * used[name].size + RESTART);
    for (const name of INTERNED) {
      let size = restart ? 1 : T[name].list.length;
      for (const key of used[name]) if (restart || !T[name].index.has(key)) size++;
      if (size > BOUND[name]) throw RangeError("Too many distinct values of " + name + " for the packed store");
    }
    // Every row derived: now write. A throw here (an allocation failing) leaves rows half written, so the
    // store is dropped: the next read builds a new one, whose floor no follower holds (they take a snapshot).
    s.next = clock + 1;
    const logged = s.logged;
    try {
      if (p.rebuild) { s.counts.rebuilds++; s.shown?.clear(); if (s.doc.items.length > s.cols.kind.length) resize(s, s.doc.items.length); }
      if (restart) for (const t of Object.values(T)) { t.list.length = t.at.length = 1; t.index = new Map([["", 0]]); }
      p.ops.forEach(([item, slot], k) => {
        if (item) { s.counts.derived++; write(s, item, rows[k]); s.shown?.file(item, s.defs, s.doc); }
        else { s.shown?.drop(s.ids[slot]); remove(s, slot); }
      });
    } catch (error) {
      stores.delete(doc);
      throw error;
    }
    s.resolve = p.resolve; s.v = v;
    // The first build, and tables started afresh, are where followers start: no changes to report.
    const start = !was || restart;
    if (s.logged !== logged || start) clock = s.revision = s.next;
    if (start) { s.logged = 0; s.floor = s.revision; }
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
  // The rows of slots (in that order; all: every slot, from 0), each pool's runs rebased, and any lists,
  // in one buffer: {buffer, columns (the items' and the lists'), features (the feature rows' and ink)}.
  function pack(s, slots, lists, all = false) {
    const C = s.cols, sizes = {};
    for (const P of POOLS) { let n = 0; for (const slot of slots) n += C[P.length][slot]; sizes[P.name] = n; }
    const specs = [...COLUMNS.map(([name, T, width]) => ["columns", name, T, slots.length * width]),
      ...Object.entries(lists).map(([name, list]) => ["columns", name, list.constructor, list.length]),
      ...POOLS.flatMap(P => P.columns.map(([name, T, width]) => [P.into === "cols" ? "columns" : "features", name, T, sizes[P.name] * width]))]
      .sort((a, b) => b[2].BYTES_PER_ELEMENT - a[2].BYTES_PER_ELEMENT);
    const header = {columns: [], features: []};
    let bytes = 0;
    for (const [group, name, T, length] of specs) { header[group].push([name, T.name, bytes, length]); bytes += length * T.BYTES_PER_ELEMENT; }
    const buffer = new ArrayBuffer(bytes), out = {cols: views({buffer, columns: header.columns}), fcols: views({buffer, columns: header.features})};
    for (const [name, , width] of COLUMNS) {
      const to = out.cols[name], from = C[name];
      if (all) to.set(from.subarray(0, slots.length * width));
      else for (let k = 0; k < slots.length; k++) for (let j = 0; j < width; j++) to[k * width + j] = from[slots[k] * width + j];
    }
    for (const P of POOLS) for (let k = 0, at = 0; k < slots.length; k++) {
      const slot = slots[k], length = C[P.length][slot], from = C[P.start][slot];
      for (const [name, , width] of P.columns) out[P.into][name].set(s[P.into][name].subarray(from * width, (from + length) * width), at * width);
      out.cols[P.start][k] = at; at += length;
    }
    for (const [name, list] of Object.entries(lists)) out.cols[name].set(list);
    return {buffer, columns: header.columns, features: header.features};
  }
  // A message's columns (or features) as arrays over its buffer.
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
    const packed = pack(s, Array.from({length: s.rows}, (_, slot) => slot), {}, true);
    return {message: {revision: s.revision, rows: s.rows, ids: s.ids.slice(0, s.rows), tables: tables(s, -1), ...packed}, transfer: [packed.buffer]};
  }
  // The rows added and changed since revision r (the columns hold added then changed) with their
  // features, the ids of the added ones and the removed slots (columns added, changed and removed); null
  // when r is not a revision this store handed out and still logs.
  function delta(s, r) {
    if (!own(s, r)) return null;
    const c = changes(s, r), packed = pack(s, [...c.added, ...c.changed], c);
    return {message: {revision: s.revision, since: r, ids: Array.from(c.added, slot => s.ids[slot]), tables: tables(s, r), ...packed},
      transfer: [packed.buffer]};
  }

  return Object.freeze({read, views, row, made,
    flags: Object.freeze({box: BOX, keepout: KEEPOUT, cutout: CUTOUT, beyond: BEYOND, path: PATH, clear: CLEAR})});
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePackedStore;
