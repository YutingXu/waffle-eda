"use strict";
if (!globalThis.WaffleSourceFile && typeof require === "function") require("../../kernel/format2/source-file.js");
// The records of an OrCAD Capture design (.DSN) or symbol library (.OLB): a compound file of streams, each a chain of framed records.
// Coordinates are in 1/100 inch with y down the page.
//
// Derived from OpenOrCadParser (MIT, Copyright (c) 2021 Dominik Wernberger; ./OpenOrCadParser-LICENSE) and
// universal-netlist (Apache-2.0, Copyright 2024-2026 Valentino Zegna; ./universal-netlist-LICENSE):
// the .DSN and .OLB record layouts were rewritten and adapted in JavaScript for Waffle EDA. See THIRD_PARTY_NOTICES.md.
globalThis.WaffleOrcadRecords = (() => {
  const PREAMBLE = 0x395ce4ff, WINDOWS_1252 = new TextDecoder("windows-1252");
  const damaged = (what, kind = "design") => Error("This OrCAD " + kind + " is damaged: " + what + ". Open it in OrCAD Capture, save it again, and import the new file.");

  // ------------------------------------------------------------ bytes
  class Cursor {
    constructor(bytes, at = 0, end = bytes.length, kind = "design") {
      this.bytes = bytes; this.at = at; this.end = end; this.kind = kind;
      this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    take(n) { const at = this.at; if (n < 0 || at + n > this.end) throw damaged("a record ends too early", this.kind); this.at = at + n; return at; }
    skip(n) { this.take(n); return this; }
    u8() { return this.view.getUint8(this.take(1)); }
    u16() { return this.view.getUint16(this.take(2), true); }
    i16() { return this.view.getInt16(this.take(2), true); }
    u32() { return this.view.getUint32(this.take(4), true); }
    i32() { return this.view.getInt32(this.take(4), true); }
    peek() { return this.at < this.end ? this.bytes[this.at] : -1; }
    text() {
      const n = this.u16(), at = this.take(n + 1);
      if (this.bytes[at + n]) throw damaged("a text has no end mark", this.kind);
      return WINDOWS_1252.decode(this.bytes.subarray(at, at + n));
    }
    times(n, read) { const out = []; for (let i = 0; i < n; i++) out.push(read(this)); return out; }
    point16() { const x = this.i16(); return [x, this.i16()]; }
    point32() { const x = this.i32(); return [x, this.i32()]; }
    points() { return this.times(this.u16(), c => { const y = c.i16(); return [c.i16(), y]; }); }
  }

  // ------------------------------------------------------------ record frame
  // A record opens with one 9-byte prefix per layer (type, length, zero), outermost first; then its properties
  // as string-table pairs and a preamble. The first prefix's length bounds the record.
  const NET = 52, NET_BUS = 53, VIEW = 24, PACKAGE = 31, CELL = 6, BLOCK = 12, BUS = 21, BUS_PIN = 27, UNFRAMED = new Set([NET, NET_BUS]);
  const GLOBAL = 33, PORT = 34, OFFPAGE = 35, TITLEBLOCK = 64, ERC = 75, BOOKMARK = 76, PINSHAPE = 98;
  function record(c, read) {
    const type = c.peek(); let stop = c.end, end = 0;
    while (c.peek() === type && c.end - c.at >= 9) {
      // A body that begins with an empty property reads like one more length. The last length ends after the body's marker.
      const at = c.at, to = at + 9 + c.view.getUint32(at + 1, true), marker = at + 3 + c.view.getUint16(at + 1, true) * 8;
      if (end && marker + 8 <= stop && c.view.getUint32(marker, true) === PREAMBLE && marker + 8 + c.view.getUint32(marker + 4, true) === stop) break;
      if (c.view.getUint32(at + 5, true) || to > stop) break;
      c.at += 9; stop = to; end ||= to;
      if (UNFRAMED.has(type)) break;
    }
    if (!end) throw damaged("a record has no length", c.kind);
    const body = new Cursor(c.bytes, c.at, end, c.kind), pairs = [];
    c.at = end;
    if (!UNFRAMED.has(type)) {
      if (body.u8() !== type) throw damaged("a record's type changes inside it", c.kind);
      for (let n = body.i16(); n > 0; n--) { const name = body.u32(); pairs.push([name, body.u32()]); }
      if (body.u32() !== PREAMBLE) throw damaged("a record has no preamble", c.kind);
      Object.assign(pairs, extension(body));
    }
    return read(body, type, pairs);
  }
  // What a record says besides its properties: a mark on its designator, and the point of a text's box that holds it (1 is its top left corner).
  function extension(c) {
    const out = {marked: false, hold: 0}, len = c.u32(), start = c.take(len), ext = new Cursor(c.bytes, start, start + len, c.kind);
    while (ext.at < ext.end) {
      const size = ext.u32(), kind = ext.u32(); ext.skip(4);
      const at = ext.take(size - 12), text = WINDOWS_1252.decode(ext.bytes.subarray(at, ext.at));
      if (kind === 2) out.marked = !!(Number(/^1 9 Reference (\d+) /.exec(text)?.[1]) & 0x80); else if (kind === 6) out.hold = parseInt(text, 10);
    }
    return out;
  }
  // Every record knows its own end, so one that cannot be read costs itself alone, and `lost` counts it.
  function attempt(c, lost, read) {
    const at = c.at;
    try { return record(c, read); }
    catch (error) { /* silent: probe (counted in lost, and the import report names it) */ if (c.at === at || error instanceof RangeError || error?.fatal) throw error; lost(); return null; }
  }
  function records(c, lost, read, tail) {
    const out = [];
    for (let n = c.u16(); n > 0; n--) {
      const item = attempt(c, lost, read), extra = tail?.(c);
      if (item) out.push(extra ? Object.assign(item, extra) : item);
    }
    return out;
  }

  // ------------------------------------------------------------ drawing primitives
  const KINDS = {40: "rect", 41: "line", 42: "arc", 43: "ellipse", 44: "polygon", 45: "polyline", 46: "text", 47: "bitmap", 87: "bezier", 90: "ole"};
  function primitiveBody(c, kind) {
    if (kind === "ole") return {kind};
    if (kind === "text") { const a = c.point32(), b = c.point32(), at = c.point32(), font = c.u32() & 0xffff; return {kind, a, b, at, font, text: c.text()}; }
    if (kind === "bitmap") {
      const a = c.point32(), b = c.point32(); c.skip(16);
      const n = c.u32(), at = c.take(n); return {kind, a, b, data: c.bytes.subarray(at, at + n)};
    }
    const boxed = kind === "rect" || kind === "ellipse" || kind === "line" || kind === "arc", out = {kind};
    if (boxed) { out.a = c.point32(); out.b = c.point32(); }
    if (kind === "arc") { out.start = c.point32(); out.stop = c.point32(); }
    out.style = c.u32(); out.width = c.u32();
    if (kind === "rect" || kind === "ellipse" || kind === "polygon") { out.fill = c.u32(); c.skip(4); }
    if (!boxed) out.points = c.points();
    return out;
  }
  // `lead` is the length of the kind code: one byte in a symbol's own list, two inside a group.
  function primitive(c, out, lead = 1) {
    const kind = c.peek();
    if (kind === 48 && lead === 1) {
      c.skip(1);
      record(c, body => {
        const at = body.point16(), group = [];
        for (let n = body.u16(); n > 0; n--) primitive(body, group, 2);
        for (const p of group) out.push(moved(p, at));
      });
      return;
    }
    c.skip(lead + 1);
    const start = c.at, end = start + 8 + c.u32(); c.skip(4);
    if (end > c.end) throw damaged("a drawing runs past its symbol", c.kind);
    out.push(Object.hasOwn(KINDS, kind) ? primitiveBody(new Cursor(c.bytes, c.at, end, c.kind), KINDS[kind]) : {kind: "unknown"});
    c.at = end;
  }
  const primitives = c => { const out = []; for (let n = c.u16(); n > 0; n--) primitive(c, out); return out; };
  function moved(p, [dx, dy]) {
    const shift = q => [q[0] + dx, q[1] + dy], out = {...p};
    for (const k of ["a", "b", "start", "stop", "at"]) if (out[k]) out[k] = shift(out[k]);
    if (out.points) out.points = out.points.map(shift);
    return out;
  }

  // ------------------------------------------------------------ library definitions
  const display = (c, type, {hold}) => ({name: c.u32(), at: c.point16(), ...fontWord(c.u16()), colour: c.u8(), mode: c.skip(1).u16(), hold});
  const fontWord = w => ({font: w & 0x3fff, turn: w >> 14});
  const displays = c => c.times(c.u16(), q => record(q, display));
  const pinDefinition = (c, type, pairs) => ({pairs, bus: type === BUS_PIN, name: c.text(), start: c.point32(), hot: c.point32(), shape: c.u16(), type: c.skip(2).u32(), displays: displays(c.skip(4))});
  // Types 24 (part view), 33 (power), 34 (port), 35 (off-page connector), 64 (title block), 75 (check marker), 76 (bookmark), 98 (pin shape).
  function symbol(c, type, pairs) {
    const out = {type, name: c.text(), library: c.text(), pairs, colour: c.u32()};
    out.primitives = primitives(c);
    out.box = [...c.point16(), ...c.point16()];
    // An empty slot is a zero byte. It keeps its position, which a placed pin refers to.
    out.pins = c.times(c.u16(), q => q.peek() === 0 ? (q.skip(1), null) : record(q, pinDefinition));
    out.displays = displays(c);
    if (type === VIEW) { c.text(); c.text(); out.prefix = c.text(); out.value = c.text(); out.flags = c.u16(); }
    return out;
  }
  const NO_GROUP = 0x7f;
  const device = c => ({unit: c.text(), cell: c.text(), pins: c.times(c.u16(), q => {
    if (q.at + 2 <= q.end && q.view.getInt16(q.at, true) === -1) { q.skip(2); return {number: "", ignored: true, group: NO_GROUP}; }
    const number = q.text(), word = q.u8();
    return {number, ignored: !!(word & 0x80), group: word & NO_GROUP};
  })});
  const packageOf = (c, type, pairs) => {
    if (type !== PACKAGE) throw damaged("a package record has the wrong type", c.kind);
    const out = {name: c.text(), library: c.text(), prefix: c.text(), pairs}; c.text(); out.footprint = c.text();
    out.devices = c.times(c.u16(), q => record(q, device)); return out;
  };
  const partCell = (c, type) => {
    if (type !== CELL) throw damaged("a part cell record has the wrong type", c.kind);
    return {name: c.text(), library: c.text(), views: c.times(c.u16(), q => q.text())};
  };
  function packageStream(bytes, lost) {
    const c = new Cursor(bytes, 0, bytes.length, "library"), cells = [], symbols = new Map(), views = [];
    for (let n = c.u16(); n > 0; n--) {
      const cell = attempt(c, lost, (q, type) => partCell(q, type));
      if (cell) cells.push(cell);
      for (let m = c.u16(); m > 0; m--) {
        const view = attempt(c, lost, (q, type, pairs) => {
          if (type !== VIEW) throw damaged("a part view record has the wrong type", q.kind);
          return symbol(q, type, pairs);
        });
        if (view) {
          views.push(view);
          const key = view.name.toUpperCase();
          if (!symbols.has(key)) symbols.set(key, view);
        }
      }
    }
    const pkg = attempt(c, lost, packageOf);
    return {cells, symbols, views, package: pkg};
  }
  const definitionKey = (library, name) => library.toUpperCase() + "\0" + name.toUpperCase();
  // The Cache is five tables of definitions: one variant of a name for each library that supplied it.
  function cache(bytes, lost) {
    const c = new Cursor(bytes), symbols = new Map(), packages = new Map();
    for (let table = 0; table < 5; table++) for (let groups = c.u16(); groups > 0; groups--) {
      const name = c.text();
      for (let n = c.u16(); n > 0; n--) {
        const library = c.text(); c.skip(8);
        const type = c.u16(), into = type === PACKAGE ? packages : symbols;
        if (type === CELL) { attempt(c, lost, () => null); continue; }
        const item = attempt(c, lost, type === PACKAGE ? packageOf : symbol);
        if (item) into.set(definitionKey(library, name), item);
      }
    }
    return {symbols, packages};
  }
  // ------------------------------------------------------------ pages
  // Bits 8-9 are quarter turns counterclockwise, applied after the mirror in bit 10.
  const transform = w => ({colour: w & 0xff, turns: w >> 8 & 3, mirror: !!(w & 0x400)});
  function base(c, type, pairs) {
    const out = /** @type {any} */ ({pairs, marked: pairs.marked, name: c.u32(), library: c.u32(), symbol: c.text(), id: c.u32()}), y1 = c.i16(), x1 = c.i16(), y2 = c.i16(), x2 = c.i16();
    Object.assign(out, {box: [x1, y1, x2, y2], at: c.point16()}, transform(c.u16())); c.skip(2);
    out.displays = displays(c);
    return out;
  }
  // The pin word counts pins from 1; a flagged pin stores the count as a negative number. `wire` is 0, a wire that ends at
  // the pin, or TOUCHED: a symbol or another pin is on it.
  const TOUCHED = 0xffffffff;
  const pin = (c, type, pairs) => { const word = c.i16(); return {pairs, index: Math.abs(word), flagged: word < 0, at: c.point16(), wire: c.u32(), net: c.u32(), displays: displays(c)}; };
  // The symbol's pins stand in the record in their order, so the place of a pin without a number (`unnumbered`) tells which
  // one it is. When another pin has that number, it is the first one that no pin has.
  function numbered(pins) {
    const taken = new Set(pins.map(p => p.index));
    return pins.map((p, n) => {
      if (p.index) return p;
      let index = n + 1; if (taken.has(index)) for (index = 1; taken.has(index);) index++;
      taken.add(index); return {...p, index, unnumbered: true};
    });
  }
  function part(c, type, pairs) {
    const out = /** @type {any} */ ({...base(c, type, pairs), block: null, pins: [], package: "", device: 0});
    c.skip(1);
    if (type === BLOCK) out.block = record(c, symbol);
    out.ref = c.text(); out.value = c.u32();
    // A block names its schematic, and the design file that holds it when that is another one.
    out.file = c.u32(); out.schematic = c.u32(); out.showsPower = c.u16() >> 15;
    out.pins = numbered(c.times(c.u16(), q => record(q, pin)));
    if (type !== BLOCK) { out.package = c.text(); out.device = c.u16(); }
    return out;
  }
  const alias = c => { const at = c.point32(), colour = c.u32(), turn = c.u32(), font = c.u32() & 0xffff; return {at, colour, turn, font, text: c.text()}; };
  const wire = (c, type, pairs) => ({pairs, bus: type === BUS, id: c.u32(), net: c.u32(), colour: c.u32(), a: c.point32(), b: c.point32(), dots: c.u8(), aliases: c.times(c.u16(), q => record(q, alias)), displays: displays(c), width: c.u32(), style: c.u32()});
  const port = (c, type, pairs) => { const out = base(c, type, pairs); c.skip(1); out.wire = c.u32(); c.skip(1); out.type = c.u32(); return out; };
  const checkMark = (c, type, pairs) => { const out = base(c, type, pairs); c.skip(1); out.message = c.text(); return out; };
  const connectorTail = c => { const id = c.u32(); c.skip(1); return {wire: id}; };
  const titleBlock = (c, type, pairs) => { const out = /** @type {any} */ base(c, type, pairs); c.skip(5); out.count = c.u32(); out.number = c.u32(); return out; };
  const busEntry = c => ({colour: c.u32(), a: c.point32(), b: c.point32()});
  // A drawing on the page: the base of a placed object, then one primitive in page coordinates.
  const graphic = (c, type, pairs) => { const {turns, colour} = base(c, type, pairs); c.skip(1);
    return record(c, q => { q.text(); q.text(); q.skip(4); const [p, ...more] = primitives(q); if (!p || more.length) throw damaged("a drawing is not one shape"); return {...p, turns, colour}; }); };
  function pageSettings(c) {
    const at = c.take(156), word = n => c.view.getUint32(at + n, true), perInch = word(0x7c) ? 25400 : 1000;
    const dim = (n, fallback) => { const v = word(n) / perInch * 25.4; return Number.isFinite(v) && v > 0 && v < 1e6 ? v : fallback; };
    return {created: word(0), modified: word(4), width: dim(0x18, 297), height: dim(0x1c, 210),
      // Its zone letters and numbers, its title block, and whether all else is as Capture makes a page: one border line, and the same on paper as on screen.
      zones: !!word(0x88), titled: !!word(0x90), plain: word(0x34) === DEFAULT_COLOUR && [0x3c, 0x40, 0x60].every(n => !word(n)) && [0x5c, 0x80, 0x84, 0x94].every(n => word(n)) && word(0x88) === word(0x8c) && Math.abs(word(0x20) / perInch - .1) < 1e-9};
  }
  function page(bytes, lost) {
    return record(new Cursor(bytes), c => {
      const out = /** @type {any} */ ({name: c.text(), sizeName: c.text(), ...pageSettings(c), nets: new Map()});
      out.titleBlocks = records(c, lost, titleBlock);
      records(c, lost, () => null);
      records(c, lost, () => null, q => { q.skip(q.u16() * 4); });
      for (let n = c.u16(); n > 0; n--) { const name = c.text(), id = c.u32(); if (!out.nets.has(id)) out.nets.set(id, []); out.nets.get(id).push(name); }
      out.wires = records(c, lost, wire);
      out.parts = records(c, lost, part);
      out.ports = records(c, lost, port);
      out.globals = records(c, lost, base, connectorTail);
      out.offPage = records(c, lost, base, connectorTail);
      out.checkMarks = records(c, lost, checkMark);
      out.busEntries = records(c, lost, busEntry);
      out.graphics = records(c, lost, graphic);
      // Two empty lists end a page. Anything else is a list that is not read here.
      if (c.end - c.at !== 4 || c.u32()) lost();
      return out;
    });
  }

  // ------------------------------------------------------------ occurrences
  // The root schematic's Hierarchy stream says what Capture shows where the pages can say something else: one node for the
  // root, and one for each placement of a part or a block. `of` is the id of its record on the page, `ref` the designator
  // it has there, `values` its properties there, without the results that PSpice writes, `numbers` those of its pins by
  // their place in the record, and `pinNames` the names of other properties of its pins. A property without a value is
  // one that was cleared. `children` are the placements inside it, `objects` the title blocks and connectors, by id, and
  // `named` its ports and nets.
  const properties = c => record(c, (_, type, pairs) => pairs);
  const pastLists = c => { const at = c.at; c.skip(1); const end = at + 9 + c.u32(); c.skip(4); return end; };
  function occurrences(bytes, text) {
    const MAX_DEPTH = 256;
    const values = c => properties(c).map(([k, v]) => [text(k), text(v).trim()]).filter(([k]) => !k.startsWith("BiasValue "));
    const named = (c, kind) => c.times(c.u16(), q => { const own = values(q); return {kind, values: own, name: q.skip(4).text()}; });
    const objects = (c, count) => c.times(count, q => { const own = values(q); return [q.skip(4).u32(), {values: own}]; });
    const lists = (c, ports) => ({named: [...ports, ...named(c, "Net")], objects: new Map([...objects(c, c.u16()), ...objects(c, c.u32())])});
    const read = (c, depth) => {
      if (depth > MAX_DEPTH) throw damaged("its hierarchy is too deep");
      const own = values(c), of = c.skip(4).u32(), end = pastLists(c), numbers = new Map(), pinNames = []; c.text();
      const drawn = c.text(), changed = c.u32();
      c.times(c.u16(), q => { const pairs = values(q), at = q.skip(4).u16(); for (const [k, v] of pairs) if (k !== "Number") pinNames.push(k); else if (v) numbers.set(at, v); });
      const out = {of, ref: changed ? text(changed) : drawn, values: own, numbers, pinNames, ...lists(c, [])};
      c.skip(end - c.at);
      return {...out, children: c.times(c.u16(), q => read(q, depth + 1))};
    };
    const c = new Cursor(bytes), end = pastLists(c); c.text(); c.skip(7);
    const out = lists(c, named(c, "Port")); c.skip(end - c.at);
    return {...out, children: c.times(c.u16(), q => read(q, 1))};
  }

  // ------------------------------------------------------------ the design
  // The colours a file names by number. The default is the one the designer's own Capture is set to.
  const DEFAULT_COLOUR = 48, PALETTE = ("ff8080 ffff80 80ff80 00ff80 80ffff 0080ff ff80c0 ff80ff ff0000 ffff00 80ff00 00ff40 00ffff 0080c0 8080c0 ff00ff 804040 ff8040 00ff00 008080 004080 8080ff 800040 ff0080 " +
    "800000 ff8000 008000 008040 0000ff 0000a0 800080 8000ff 400000 804000 004000 004040 000080 000040 400040 400080 000000 808000 808040 808080 408080 c0c0c0 400040 ffffff").split(" ");
  const colour = index => PALETTE[index] ? "#" + PALETTE[index] : null;
  const INTRODUCTION = "OrCAD Windows ";
  // A Windows LOGFONT.
  function font(c) {
    const raw = Math.abs(c.i32()), size = raw > 0 && raw < 1e4 ? raw : 9;
    const at = c.skip(12).at, face = WINDOWS_1252.decode(c.bytes.subarray(at + 12, at + 44)).split("\0")[0];
    const out = {size, family: face || "Arial", bold: c.i32() >= 600, italic: !!c.u8(), underline: !!c.u8(), struck: !!c.u8()}; c.skip(37);
    return out;
  }
  function library(bytes, wantKind = "design") {
    const wantLabel = wantKind === "library" ? "library" : "design";
    const c = new Cursor(bytes, 0, bytes.length, wantLabel), head = new TextDecoder("latin1").decode(bytes.subarray(0, 32));
    if (head.startsWith("FILE_FMT_SYENCRYPT") || head.slice(22).startsWith("FILE_FMT_S")) throw Error("This OrCAD " + wantLabel + " is protected by a password. Remove the password in OrCAD Capture, save the " + wantLabel + ", and import it again.");
    if (!head.startsWith(INTRODUCTION)) throw Error("This is not an OrCAD Capture " + wantLabel + ".");
    const kind = head.startsWith(INTRODUCTION + "Design") ? "design" : head.startsWith(INTRODUCTION + "Library") ? "library" : "";
    if (!kind) throw Error("This is not an OrCAD Capture " + wantLabel + ".");
    if (wantKind === "design" && kind === "library") throw Error("This is an OrCAD library (.olb), not a design.");
    if (wantKind === "library" && kind === "design") throw Error("This is an OrCAD design (.dsn), not a library.");
    c.skip(32);
    const out = {kind, version: [c.u16(), c.u16()], created: 0, fonts: [], slots: [], strings: [], aliases: [], root: ""};
    if (out.version[0] < 3) throw Error("This " + kind + " was saved by an old version of OrCAD Capture (file format " + out.version.join(".") + "). Open it in OrCAD Capture 10 or later, save it, and import it again.");
    if (out.version[0] > 3) c.skip(2);
    out.created = c.u32(); c.skip(8);
    out.fonts = c.times(Math.max(0, c.u16() - 1), font);
    out.slots = c.times(c.u16(), q => q.u16()); c.skip(8);
    c.times(8, q => q.text());
    c.skip(156);
    const count = c.u32(); if (count > (c.end - c.at) / 3) throw damaged("its text table is too long", kind);
    out.strings = c.times(count, q => q.text());
    const aliasCount = c.u16(); if (aliasCount > (c.end - c.at) / 6) throw damaged("its alias table is too long", kind);
    out.aliases = c.times(aliasCount, q => [q.text(), q.text()]);
    if (kind === "design") { c.skip(8); out.root = c.text(); }
    return out;
  }
  // A folder's stream lists its pages in their order.
  const folder = bytes => { const c = new Cursor(bytes); record(c, () => null); const name = c.text(); c.skip(4); return {name, pages: c.times(c.u16(), q => q.text())}; };
  // Stream names hold "/" and ":" as control characters.
  const streamName = s => s.replaceAll("/", "\x02").replaceAll(":", "\x03");
  const unescapeStreamName = s => s.replaceAll("\x02", "/").replaceAll("\x03", ":");
  const CFB_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const NOT_ORCAD = "This is not an OrCAD Capture design. Other programs, such as Specctra autorouters, also write files named .dsn.";
  const NOT_ORCAD_LIB = "This is not an OrCAD Capture library (.olb).";
  const hasCfbSig = bytes => bytes && bytes.length >= 8 && CFB_SIG.every((b, i) => bytes[i] === b);

  function openCfb(bytes, notOrcad, kind = "design") {
    if (!hasCfbSig(bytes)) throw Error(notOrcad);
    let file;
    try { file = globalThis.WaffleSourceFile.open(bytes); }
    catch (error) {
      const msg = error?.message || "";
      if (msg === "Invalid compound file: signature") throw Error(notOrcad);
      if (msg.startsWith("Invalid compound file:")) throw damaged(msg.slice("Invalid compound file: ".length), kind);
      throw error;
    }
    if (!file.has("Library")) throw Error("This is not an OrCAD Capture " + kind + ".");
    return file;
  }

  function peekKind(bytes) {
    if (!hasCfbSig(bytes)) return null;
    try {
      const file = globalThis.WaffleSourceFile.open(bytes);
      if (!file.has("Library")) return null;
      const head = new TextDecoder("latin1").decode(file.read("Library").subarray(0, 32));
      if (head.startsWith(INTRODUCTION + "Library")) return "library";
      if (head.startsWith(INTRODUCTION + "Design")) return "design";
      return null;
    } catch (error) {
      /* silent: probe (caller reports the real open error on unreadable containers) */
      if (error instanceof RangeError || error?.fatal) throw error;
      return null;
    }
  }

  // Opens a design. Pages and occurrences are read when asked for. `lost` is called for each record that cannot be read.
  function open(bytes, lost = () => {}) {
    const file = openCfb(bytes, NOT_ORCAD, "design");
    const head = library(file.read("Library"), "design");
    const text = index => head.strings[index] ?? "", folders = new Map();
    for (const path of file.paths()) {
      const m = /^Views\/([^/]+)\/Schematic$/i.exec(path);
      if (m) { const f = folder(file.read(path)); folders.set(f.name.toUpperCase(), {...f, path: "Views/" + m[1] + "/"}); }
    }
    const root = folders.get(head.root.toUpperCase()) || [...folders.values()][0];
    if (!root) throw damaged("it has no schematic");
    const defs = file.has("Cache") && file.size("Cache") ? cache(file.read("Cache"), lost) : {symbols: new Map(), packages: new Map()};
    const pageIndex = new Map();
    function pagePath(f, name) {
      const prefix = f.path + "Pages/", expected = prefix + streamName(name);
      if (file.has(expected)) return expected;
      let byName = pageIndex.get(prefix);
      if (!byName) {
        byName = new Map(); pageIndex.set(prefix, byName);
        const low = prefix.toLowerCase();
        for (const p of file.paths()) {
          if (!p.toLowerCase().startsWith(low) || p.indexOf("/", prefix.length) >= 0) continue;
          try { const logical = record(new Cursor(file.read(p)), c => c.text()); byName.set(logical.toUpperCase(), p); }
          catch (error) { /* silent: probe (corrupt sibling page stream is skipped during fallback lookup) */ if (error instanceof RangeError || error?.fatal) throw error; }
        }
      }
      const found = byName.get(name.toUpperCase());
      if (!found) throw damaged("a page is missing: " + name);
      return found;
    }
    return {version: head.version, created: head.created, fonts: head.fonts, slots: head.slots, text, root, folders, page: (f, name, lost) => page(file.read(pagePath(f, name)), lost),
      occurrences: () => occurrences(file.read(root.path + "Hierarchy/Hierarchy"), text),
      symbol: (index, name) => defs.symbols.get(definitionKey(text(index), name)) || null,
      package: (index, name) => defs.packages.get(definitionKey(text(index), name)) || null};
  }

  // Opens an OrCAD Capture symbol library (.OLB). `lost` is called for each unreadable record or stream.
  function openLibrary(bytes, lost = (_where = "") => {}) {
    const file = openCfb(bytes, NOT_ORCAD_LIB, "library");
    const head = library(file.read("Library"), "library");
    const text = index => head.strings[index] ?? "";
    const paths = [...file.paths()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const packages = [], symbols = [];
    for (const path of paths) {
      let m = /^Packages\/([^/]+)$/i.exec(path);
      if (m) {
        const rawName = m[1];
        if (/_pDboPackage_Copy_/i.test(rawName)) continue;
        const stream = unescapeStreamName(rawName), lose = () => lost(path);
        try {
          const parsed = packageStream(file.read(path), lose);
          if (parsed.package) packages.push({streamName: stream, name: parsed.package.name || stream, ...parsed});
        } catch (error) {
          /* silent: probe (counted in lost, and the import report names it) */
          if (error instanceof RangeError || error?.fatal) throw error;
          lose();
        }
        continue;
      }
      m = /^Symbols\/([^/]+)$/i.exec(path);
      if (m) {
        const rawName = m[1];
        if (rawName.toUpperCase() === "$TYPES$") continue;
        const stream = unescapeStreamName(rawName), lose = () => lost(path);
        try {
          const data = file.read(path);
          const sym = attempt(new Cursor(data, 0, data.length, "library"), lose, (q, type, pairs) => {
            if (UNFRAMED.has(type) || type === PACKAGE || type === CELL) throw damaged("a symbol record has the wrong type", q.kind);
            return symbol(q, type, pairs);
          });
          if (sym) symbols.push({streamName: stream, ...sym, name: sym.name || stream});
        } catch (error) {
          /* silent: probe (counted in lost, and the import report names it) */
          if (error instanceof RangeError || error?.fatal) throw error;
          lose();
        }
      }
    }
    const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.streamName < b.streamName ? -1 : a.streamName > b.streamName ? 1 : 0;
    packages.sort(byName);
    symbols.sort(byName);
    return {kind: "library", version: head.version, created: head.created, fonts: head.fonts, slots: head.slots, text, aliases: head.aliases, packages, symbols};
  }
  return {open, openLibrary, peekKind, unescapeStreamName, NEWEST: 4, TOUCHED, NO_GROUP, colour, VIEW, PACKAGE, CELL, GLOBAL, PORT, OFFPAGE, TITLEBLOCK, ERC, BOOKMARK, PINSHAPE};
})();
