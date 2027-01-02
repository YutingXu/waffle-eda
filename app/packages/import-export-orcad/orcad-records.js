"use strict";
if (!globalThis.WaffleSourceFile && typeof require === "function") require("../../kernel/format2/source-file.js");
// The records of an OrCAD Capture design (.DSN) or symbol library (.OLB): a compound file of streams, each a chain of framed records.
// Coordinates are in 1/100 inch with y down the page.
//
// Derived from OpenOrCadParser (MIT, Copyright (c) 2021 Dominik Wernberger; ./OpenOrCadParser-LICENSE) and
// universal-netlist (Apache-2.0, Copyright 2024-2026 Valentino Zegna; ./universal-netlist-LICENSE):
// the .DSN and .OLB record layouts were rewritten and adapted in JavaScript for Waffle EDA. See THIRD_PARTY_NOTICES.md.
// CIS/VariantStore and CIS/CISSchematicStore stream layouts were implemented independently against Seeed-Studio/OSHW-Jetson-Series (47824234, Apache-2.0) design files (see THIRD_PARTY_NOTICES.md).
globalThis.WaffleOrcadRecords = (() => {
  const PREAMBLE = 0x395ce4ff, WINDOWS_1252 = new TextDecoder("windows-1252"), LATIN1 = new TextDecoder("latin1");
  const EMPTY_PAIRS = /** @type {any} */ (Object.freeze(Object.assign([], {marked: false, hold: 0})));
  const damaged = (what, kind = "design") => Error("This OrCAD " + kind + " is damaged: " + what + ". Open it in OrCAD Capture, save it again, and import the new file.");

  // ------------------------------------------------------------ bytes
  class Cursor {
    constructor(bytes, at = 0, end = bytes.length, kind = "design", view = null) {
      this.bytes = bytes; this.at = at; this.end = end; this.kind = kind;
      this.view = view || new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    sub(at, end) { return new Cursor(this.bytes, at, end, this.kind, this.view); }
    take(n) { const at = this.at; if (n < 0 || at + n > this.end) throw damaged("a record ends too early", this.kind); this.at = at + n; return at; }
    skip(n) { this.take(n); return this; }
    u8() { return this.view.getUint8(this.take(1)); }
    u16() { return this.view.getUint16(this.take(2), true); }
    i16() { return this.view.getInt16(this.take(2), true); }
    u32() { return this.view.getUint32(this.take(4), true); }
    i32() { return this.view.getInt32(this.take(4), true); }
    peek() { return this.at < this.end ? this.bytes[this.at] : -1; }
    text() {
      const n = this.u16(), at = this.take(n + 1), b = this.bytes;
      if (b[at + n]) throw damaged("a text has no end mark", this.kind);
      if (!n) return "";
      if (n <= 64) {
        let s = "", i = 0;
        for (; i < n; i++) { const ch = b[at + i]; if (ch >= 0x80) break; s += String.fromCharCode(ch); }
        if (i === n) return s;
      }
      return WINDOWS_1252.decode(b.subarray(at, at + n));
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
    const body = c.sub(c.at, end);
    c.at = end;
    let pairs = EMPTY_PAIRS;
    if (!UNFRAMED.has(type)) {
      if (body.u8() !== type) throw damaged("a record's type changes inside it", c.kind);
      const n = body.i16();
      if (n > 0) {
        pairs = [];
        for (let i = 0; i < n; i++) { const name = body.u32(); pairs.push([name, body.u32()]); }
      }
      if (body.u32() !== PREAMBLE) throw damaged("a record has no preamble", c.kind);
      const ext = extension(body);
      if (ext) pairs = pairs === EMPTY_PAIRS ? Object.assign([], ext) : Object.assign(pairs, ext);
    }
    return read(body, type, pairs);
  }
  // What a record says besides its properties: a mark on its designator, and the point of a text's box that holds it (1 is its top left corner).
  function extension(c) {
    const len = c.u32();
    if (!len) return null;
    const out = {marked: false, hold: 0}, start = c.take(len), ext = c.sub(start, start + len);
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
      const n = c.u32(), at = c.take(n); return {kind, a, b, data: c.bytes.slice(at, at + n)};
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
    out.push(Object.hasOwn(KINDS, kind) ? primitiveBody(c.sub(c.at, end), KINDS[kind]) : {kind: "unknown"});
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
  const display = (c, type, {hold = 0}) => ({name: c.u32(), at: c.point16(), ...fontWord(c.u16()), colour: c.u8(), mode: c.skip(1).u16(), hold});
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
  };
  function packageStream(bytes, lost) {
    const c = new Cursor(bytes, 0, bytes.length, "library"), symbols = new Map();
    for (let n = c.u16(); n > 0; n--) {
      attempt(c, lost, partCell);
      for (let m = c.u16(); m > 0; m--) {
        const view = attempt(c, lost, (q, type, pairs) => {
          if (type !== VIEW) throw damaged("a part view record has the wrong type", q.kind);
          return symbol(q, type, pairs);
        });
        if (view) {
          const key = view.name.toUpperCase();
          if (!symbols.has(key)) symbols.set(key, view);
        }
      }
    }
    return {symbols, package: attempt(c, lost, packageOf)};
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
    const out = /** @type {any} */ ({pairs, marked: !!pairs.marked, name: c.u32(), library: c.u32(), symbol: c.text(), id: c.u32()}), y1 = c.i16(), x1 = c.i16(), y2 = c.i16(), x2 = c.i16();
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
  // root, and one for each placement of a part or a block. `id` is the occurrence's own id, `of` is the id of its record
  // on the page, `ref` the designator it has there, `values` its properties there, without the results that PSpice writes,
  // `numbers` those of its pins by their place in the record, and `pinNames` the names of other properties of its pins.
  // A property without a value is one that was cleared. `children` are the placements inside it, `objects` the title blocks
  // and connectors, by id, and `named` its ports and nets.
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
      const own = values(c), id = c.u32(), of = c.u32(), end = pastLists(c), numbers = new Map(), pinNames = []; c.text();
      const drawn = c.text(), changed = c.u32();
      c.times(c.u16(), q => { const pairs = values(q), at = q.skip(4).u16(); for (const [k, v] of pairs) if (k !== "Number") pinNames.push(k); else if (v) numbers.set(at, v); });
      const out = {id, of, ref: changed ? text(changed) : drawn, values: own, numbers, pinNames, ...lists(c, [])};
      c.skip(end - c.at);
      return {...out, children: c.times(c.u16(), q => read(q, depth + 1))};
    };
    const c = new Cursor(bytes), end = pastLists(c); c.text(); c.skip(7);
    const out = lists(c, named(c, "Port")); c.skip(end - c.at);
    return {...out, children: c.times(c.u16(), q => read(q, 1))};
  }

  // ------------------------------------------------------------ CIS variant store
  const EMPTY_PROPS = new Map();
  function readTextList(c, label, expected = -1) {
    const n = c.u32();
    if (expected >= 0 && n !== expected) throw damaged(label + " count does not match");
    if (n > (c.end - c.at) / 3) throw damaged(label + " is too long");
    return c.times(n, q => q.text());
  }
  function readCisBlob(bytes) {
    const c = new Cursor(bytes), n = c.u32();
    if (n > c.end - c.at) throw damaged("a CIS stream ends too early");
    if (!n || (n === 1 && c.bytes[c.at] === 0xfb)) return "";
    return WINDOWS_1252.decode(c.bytes.subarray(c.at, c.at + n));
  }
  function parseUint(s, label, from = 0, to = s.length) {
    if (from >= to) throw damaged(label + " is invalid");
    let n = 0;
    for (let i = from; i < to; i++) {
      const d = s.charCodeAt(i) - 48;
      if (d < 0 || d > 9) throw damaged(label + " is invalid");
      n = n * 10 + d;
    }
    return n;
  }
  const uniqueEsc = (seen, name) => {
    const esc = streamName(name), key = esc.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    return esc;
  };
  function splitF9List(text) {
    if (!text) return [];
    const parts = text.split("\xF9");
    if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
    const count = parseUint(parts[0], "a CIS list count"), names = parts.slice(1);
    if (names.length !== count || names.some(s => !s)) throw damaged("a CIS list count does not match its entries");
    return names;
  }
  function parseGroupsData(text) {
    if (!text || text === "0") return [];
    const parts = text.split("\xB0"), out = [];
    if (parts.pop() !== "") throw damaged("a CIS groups list is truncated");
    for (let i = 0; i < parts.length;) {
      const name = parts[i++];
      if (!name) throw damaged("a CIS group has no name");
      if (i >= parts.length) throw damaged("a CIS group count is truncated");
      const subCount = parseUint(parts[i++], "a CIS subgroup count");
      if (subCount > parts.length - i) throw damaged("a CIS subgroup list is truncated");
      const subgroups = parts.slice(i, i += subCount);
      if (i >= parts.length || parts[i++] !== "") throw damaged("a CIS group record is not terminated");
      out.push({name, subgroups});
    }
    return out;
  }
  function parseOccToken(tok) {
    const sep = tok.indexOf("~");
    if (sep < 0) return {occId: parseUint(tok, "a CIS occurrence entry"), subIndex: 0};
    return {occId: parseUint(tok, "a CIS occurrence entry", 0, sep), subIndex: parseUint(tok, "a CIS occurrence entry", sep + 1)};
  }
  function parseGroupStream(text) {
    if (!text) return {hasUpdate: false, notPresent: [], present: []};
    const tokens = text.split("\xB0");
    if (tokens[0] !== "0" && tokens[0] !== "1") throw damaged("a CIS group update flag is invalid");
    const hasUpdate = tokens[0] === "1", notPresent = [], present = [];
    let inPresent = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) { inPresent = true; continue; }
      (inPresent ? present : notPresent).push(parseOccToken(tok));
    }
    return {hasUpdate, notPresent, present};
  }
  function parseUpdateStorage(text) {
    if (!text) return [];
    const out = [];
    for (const rec of text.split("~")) {
      if (!rec) continue;
      const sep = rec.indexOf("\xB0");
      if (sep < 0) throw damaged("a CIS update record is truncated");
      const occId = parseUint(rec, "a CIS update occurrence id", 0, sep);
      const split = rec.indexOf("\xC0", sep + 1);
      if (split < 0) throw damaged("a CIS update property list is truncated");
      const keyPart = rec.slice(sep + 1, split), valPart = rec.slice(split + 1);
      const keys = keyPart ? keyPart.split("^") : [], vals = valPart ? valPart.split("^") : [];
      let props = EMPTY_PROPS;
      for (let i = 0; i < keys.length; i++) if (keys[i]) {
        if (props === EMPTY_PROPS) props = new Map();
        props.set(keys[i], vals[i] ?? "");
      }
      out.push({occId, props});
    }
    return out;
  }
  function parsePageInfoStream(bytes) {
    const c = new Cursor(bytes), entryCount = c.u32();
    if (entryCount > (c.end - c.at) / 16) throw damaged("the CIS page info list is too long");
    const entries = [];
    for (let e = 0; e < entryCount; e++) {
      const partId = c.u32();
      const gNames = readTextList(c, "a CIS group list");
      const states = readTextList(c, "a CIS state list", gNames.length);
      const pCount = c.u32();
      if (pCount !== 0 && pCount !== gNames.length) throw damaged("a CIS property set count does not match its group list");
      if (pCount > (c.end - c.at) / 12) throw damaged("a CIS property set list is too long");
      const items = [];
      for (let i = 0; i < gNames.length; i++) {
        let props = EMPTY_PROPS, linked = 0;
        if (i < pCount) {
          const keys = readTextList(c, "a CIS property key list");
          const vals = readTextList(c, "a CIS property value list", keys.length);
          linked = c.u32();
          for (let j = 0; j < keys.length; j++) if (keys[j]) {
            if (props === EMPTY_PROPS) props = new Map();
            props.set(keys[j], vals[j] ?? "");
          }
        }
        items.push({group: gNames[i], state: states[i] ?? "", props, linked});
      }
      entries.push({partId, items});
    }
    return entries;
  }
  function cis(file, lost, bomPartDirs) {
    const tryCis = fn => {
      try { return fn(); }
      catch (error) {
        /* silent: probe (counted in lost, and the import report names it) */
        if (error instanceof RangeError || error?.fatal) throw error;
        lost?.("CIS");
        return null;
      }
    };
    let variantNames = [], activeVariant = "";
    const vnPath = "CIS/VariantStore/VariantNames";
    if (file.has(vnPath)) tryCis(() => {
      const c = new Cursor(file.read(vnPath, true));
      if (c.u32() !== 900) throw damaged("unexpected CIS VariantNames header");
      const names = readTextList(c, "the CIS variant list");
      const active = c.at < c.end ? c.text() : "";
      variantNames = names;
      activeVariant = active;
    });
    const boms = [], seenBoms = new Set(), bomListPath = "CIS/VariantStore/BOM/BOMDataStream";
    const bomNames = file.has(bomListPath) && tryCis(() => splitF9List(readCisBlob(file.read(bomListPath, true)))) || [];
    for (const bomName of bomNames) {
      const esc = uniqueEsc(seenBoms, bomName);
      if (esc === null) continue;
      const bPath = "CIS/VariantStore/BOM/" + esc + "/" + esc;
      if (!file.has(bPath)) { lost?.("CIS"); continue; }
      const groupsList = tryCis(() => splitF9List(readCisBlob(file.read(bPath, true))));
      if (groupsList) boms.push({name: bomName, groups: groupsList, hasPartData: Boolean(bomPartDirs?.has(esc.toLowerCase()))});
    }
    const groups = new Map(), seenGroups = new Set(), groupsListPath = "CIS/VariantStore/Groups/GroupsDataStream";
    const groupEntries = file.has(groupsListPath) && tryCis(() => parseGroupsData(readCisBlob(file.read(groupsListPath, true)))) || [];
    for (const {name: gName, subgroups} of groupEntries) {
      const esc = uniqueEsc(seenGroups, gName);
      if (esc === null) continue;
      const gDir = "CIS/VariantStore/Groups/" + esc + "/", gPath = gDir + esc;
      if (!file.has(gPath)) { lost?.("CIS"); continue; }
      const parsed = tryCis(() => parseGroupStream(readCisBlob(file.read(gPath, true))));
      if (!parsed) continue;
      const uPath = file.has(gDir + "UpdateStorageGroupDataStream") ? gDir + "UpdateStorageGroupDataStream"
        : file.has(gDir + "UpdateStorage/UpdateStorageGroupDataStream") ? gDir + "UpdateStorage/UpdateStorageGroupDataStream" : null;
      const updates = uPath && tryCis(() => parseUpdateStorage(readCisBlob(file.read(uPath, true)))) || [];
      groups.set(gName, {name: gName, subgroups, ...parsed, updates});
    }
    const pageInfos = new Map(), seenSch = new Set(), schListPath = "CIS/CISSchematicStore/CISSchematicStream";
    const schematicNames = file.has(schListPath) && tryCis(() => readTextList(new Cursor(file.read(schListPath, true)), "the CIS schematic list")) || [];
    for (const sch of schematicNames) {
      const schEsc = uniqueEsc(seenSch, sch);
      if (schEsc === null) continue;
      const dir = "Views/" + schEsc + "/CISSchematic/SchematicInfoStorage/", infoPath = dir + "SchematicInfoStream";
      if (!file.has(infoPath)) continue;
      const pageNames = tryCis(() => readTextList(new Cursor(file.read(infoPath, true)), "the CIS page list")) || [];
      const seenPages = new Set();
      for (const pName of pageNames) {
        const pEsc = uniqueEsc(seenPages, pName);
        if (pEsc === null) continue;
        const pPath = dir + pEsc;
        if (!file.has(pPath)) continue;
        const entries = tryCis(() => parsePageInfoStream(file.read(pPath, true)));
        if (!entries) continue;
        for (const {partId, items} of entries) {
          const list = pageInfos.get(partId);
          if (list) for (const item of items) list.push(item);
          else pageInfos.set(partId, items);
        }
      }
    }
    return {variantNames, activeVariant, boms, groups, pageInfos};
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
  const headerKind = head => head.startsWith(INTRODUCTION + "Design") ? "design" : head.startsWith(INTRODUCTION + "Library") ? "library" : "";
  function library(bytes, wantKind = "design") {
    const wantLabel = wantKind === "library" ? "library" : "design";
    const c = new Cursor(bytes, 0, bytes.length, wantLabel), head = LATIN1.decode(bytes.subarray(0, 32));
    if (head.startsWith("FILE_FMT_SYENCRYPT") || head.slice(22).startsWith("FILE_FMT_S")) throw Error("This OrCAD " + wantLabel + " is protected by a password. Remove the password in OrCAD Capture, save the " + wantLabel + ", and import it again.");
    const kind = headerKind(head);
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
  const NOT_ORCAD = "This is not an OrCAD Capture design. Other programs, such as Specctra autorouters, also write files named .dsn.";
  const NOT_ORCAD_LIB = "This is not an OrCAD Capture library (.olb).";

  function openHeader(bytes, kind = "design") {
    const notOrcad = kind === "library" ? NOT_ORCAD_LIB : NOT_ORCAD;
    if (!globalThis.WaffleSourceFile.isCompound(bytes)) throw Error(notOrcad);
    let file;
    try { file = globalThis.WaffleSourceFile.open(bytes); }
    catch (error) {
      const msg = error?.message || "";
      if (msg === "Invalid compound file: signature") throw Error(notOrcad);
      if (msg.startsWith("Invalid compound file:")) throw damaged(msg.slice("Invalid compound file: ".length), kind);
      throw error;
    }
    if (!file.has("Library")) throw Error("This is not an OrCAD Capture " + kind + ".");
    const head = library(file.read("Library", true), kind);
    return {file, head, text: index => head.strings[index] ?? ""};
  }

  function peekKind(bytes) {
    if (!globalThis.WaffleSourceFile.isCompound(bytes)) return null;
    try {
      const file = globalThis.WaffleSourceFile.open(bytes);
      return file.has("Library") ? headerKind(LATIN1.decode(file.read("Library", true).subarray(0, 32))) || null : null;
    } catch (error) {
      /* silent: probe (caller reports the real open error on unreadable containers) */
      if (error instanceof RangeError || error?.fatal) throw error;
      return null;
    }
  }

  // Opens a design. Pages and occurrences are read when asked for. `lost` is called for each record that cannot be read.
  function open(bytes, lost = (_where = "") => {}) {
    const {file, head, text} = openHeader(bytes, "design"), folders = new Map();
    let hasCis = false, bomPartDirs = null;
    for (const path of file.paths()) {
      const m = /^Views\/([^/]+)\/Schematic$/i.exec(path);
      if (m) { const f = folder(file.read(path, true)); folders.set(f.name.toUpperCase(), {...f, path: "Views/" + m[1] + "/"}); continue; }
      if (/^cis\//i.test(path)) {
        hasCis = true;
        const bm = /^cis\/variantstore\/bom\/([^/]+)\/bompartdata(?:\/|$)/i.exec(path);
        if (bm) (bomPartDirs || (bomPartDirs = new Set())).add(bm[1].toLowerCase());
      }
    }
    const root = folders.get(head.root.toUpperCase()) || [...folders.values()][0];
    if (!root) throw damaged("it has no schematic");
    const defs = file.has("Cache") && file.size("Cache") ? cache(file.read("Cache", true), lost) : {symbols: new Map(), packages: new Map()};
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
          try { const logical = record(new Cursor(file.read(p, true)), c => c.text()); byName.set(logical.toUpperCase(), p); }
          catch (error) { /* silent: probe (corrupt sibling page stream is skipped during fallback lookup) */ if (error instanceof RangeError || error?.fatal) throw error; }
        }
      }
      const found = byName.get(name.toUpperCase());
      if (!found) throw damaged("a page is missing: " + name);
      return found;
    }
    let cisCache;
    const readCis = () => (cisCache === undefined ? (cisCache = hasCis ? cis(file, lost, bomPartDirs) : null) : cisCache);
    return {version: head.version, created: head.created, fonts: head.fonts, slots: head.slots, text, root, folders, hasCis,
      page: (f, name, lost) => page(file.read(pagePath(f, name), true), lost),
      occurrences: () => occurrences(file.read(root.path + "Hierarchy/Hierarchy", true), text),
      cis: readCis,
      symbol: (index, name) => defs.symbols.get(definitionKey(text(index), name)) || null,
      package: (index, name) => defs.packages.get(definitionKey(text(index), name)) || null};
  }

  // Opens an OrCAD Capture symbol library (.OLB). `lost` is called for each unreadable record or stream.
  // Pass `{lazy: true}` to stream entries via `eachPackage`/`eachSymbol` without holding all ASTs in memory at once.
  function openLibrary(bytes, lostOrOpts = (_where = "") => {}, maybeOpts = null) {
    const opts = typeof lostOrOpts === "function" ? (maybeOpts || {}) : (lostOrOpts || {});
    const lost = typeof lostOrOpts === "function" ? lostOrOpts : (opts.lost || ((_where = "") => {}));
    const {file, head, text} = openHeader(bytes, "library");
    const pkgPaths = [], symPaths = [];
    for (const path of file.paths()) {
      let m = /^Packages\/([^/]+)$/i.exec(path);
      if (m) { if (!/_pDboPackage_Copy_/i.test(m[1])) pkgPaths.push([path, unescapeStreamName(m[1])]); continue; }
      m = /^Symbols\/([^/]+)$/i.exec(path);
      if (m && m[1].toUpperCase() !== "$TYPES$") symPaths.push([path, unescapeStreamName(m[1])]);
    }
    const byStream = (a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    pkgPaths.sort(byStream); symPaths.sort(byStream);
    function readStream(path, parse) {
      const lose = () => lost(path);
      try { return parse(file.read(path, true), lose); }
      catch (error) {
        /* silent: probe (counted in lost, and the import report names it) */
        if (error instanceof RangeError || error?.fatal) throw error;
        lose(); return null;
      }
    }
    const eachPackage = cb => {
      for (const [path, stream] of pkgPaths) {
        const parsed = readStream(path, packageStream);
        if (parsed?.package) cb({streamName: stream, name: parsed.package.name || stream, ...parsed});
      }
    };
    const eachSymbol = cb => {
      for (const [path, stream] of symPaths) {
        const sym = readStream(path, data => record(new Cursor(data, 0, data.length, "library"), (q, type, pairs) => {
          if (UNFRAMED.has(type) || type === PACKAGE || type === CELL) throw damaged("a symbol record has the wrong type", q.kind);
          return symbol(q, type, pairs);
        }));
        if (sym) cb({streamName: stream, ...sym, name: sym.name || stream});
      }
    };
    const base = {kind: "library", version: head.version, created: head.created, fonts: head.fonts, slots: head.slots, text, aliases: head.aliases, eachPackage, eachSymbol};
    if (opts.lazy) return base;
    const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.streamName < b.streamName ? -1 : a.streamName > b.streamName ? 1 : 0;
    const packages = [], symbols = [];
    eachPackage(p => packages.push(p));
    eachSymbol(s => symbols.push(s));
    packages.sort(byName); symbols.sort(byName);
    return {...base, packages, symbols};
  }
  return {open, openLibrary, peekKind, unescapeStreamName, NEWEST: 4, TOUCHED, NO_GROUP, colour, VIEW, GLOBAL, PORT, OFFPAGE, TITLEBLOCK, ERC, BOOKMARK, PINSHAPE};
})();
