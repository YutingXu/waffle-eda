"use strict";
// Reads every byte of an OrCAD Capture design (.DSN) or library (.OLB) for census-orcad.cjs. No app code but the vendored compound-file
// library, so the census cannot share a blind spot with app/packages/import-export-orcad/.
//
// Derived from universal-netlist (Apache-2.0, Copyright 2024-2026 Valentino Zegna; docs/cadence-dsn-format.md at a02ddfd0,
// app/packages/import-export-orcad/universal-netlist-LICENSE) and OpenOrCadParser (MIT, Copyright (c) 2021 Dominik Wernberger;
// app/packages/import-export-orcad/OpenOrCadParser-LICENSE): the .DSN and .OLB record layouts were rewritten and adapted in JavaScript
// for Waffle EDA (see THIRD_PARTY_NOTICES.md). The CIS/VariantStore and CIS/CISSchematicStore stream layouts were implemented
// independently against Seeed-Studio/OSHW-Jetson-Series (47824234, Apache-2.0) design files (see THIRD_PARTY_NOTICES.md). Nothing
// is skipped: each read names a field, each stream must end at its last byte, and each record at the boundary its prefix gives.
// Unknown bytes start with "unknown", zero words with "reserved".
const CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const text1252 = new TextDecoder("windows-1252"), MARK = 0x395ce4ff;

// ------------------------------------------------------------------ bytes
const SIZE = {u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4};
class Bytes {
  constructor(bytes, name) { this.b = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length); this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length); this.at = 0; this.name = name; }
  fail(why) { throw Error(this.name + " at byte " + this.at + ": " + why); }
  get(type) {
    if (type === "str") { const n = this.get("u16"), s = text1252.decode(this.raw(n)); if (this.get("u8")) this.fail("a text has no end mark"); return s; }
    if (type === "time") { this.at += 8; return String(this.view.getBigUint64(this.at - 8, true)); }
    const n = SIZE[type], at = this.at;
    if (!n || at + n > this.b.length) this.fail("no room for " + type);
    this.at += n;
    return this.view[(type[0] === "u" ? "getUint" : "getInt") + n * 8](at, true);
  }
  raw(n) { if (n < 0 || this.at + n > this.b.length) this.fail("no room for " + n + " bytes"); this.at += n; return this.b.subarray(this.at - n, this.at); }
  // "u32 name library str symbol" reads two u32 and a text into `into`.
  read(layout, into = {}) { let type; for (const word of layout.split(" ")) if (SIZE[word] || word === "str" || word === "time") type = word; else into[word] = this.get(type); return into; }
  list(count, each) { return Array.from({length: typeof count === "string" ? this.get(count) : count}, (_, n) => each(n)); }
  done() { if (this.at !== this.b.length) this.fail((this.b.length - this.at) + " bytes are left"); }
  stop(at, what) { if (this.at !== at) this.fail(what + " should end at " + at); }
}

// ------------------------------------------------------------------ record frame
// How many 9-byte prefixes a record of each type has, and which types have no property list.
const PREFIXES = {2: 3, 4: 1, 6: 3, 9: 1, 10: 2, 12: 3, 13: 4, 16: 2, 17: 2, 20: 2, 21: 2, 23: 3, 24: 5, 26: 2, 27: 2, 29: 2, 31: 3, 32: 2, 33: 4, 34: 4, 35: 4, 37: 2, 38: 2, 39: 2,
  48: 2, 49: 2, 52: 1, 53: 1, 55: 2, 56: 2, 57: 2, 58: 2, 59: 2, 60: 2, 61: 2, 62: 2, 64: 4, 65: 3, 66: 1, 67: 1, 68: 1, 69: 1, 75: 4, 76: 4, 77: 3, 82: 1, 88: 2, 89: 2, 91: 1, 98: 4};
// -> {type, stops: outermost first, pairs: [[name, value]] as text numbers, extension: bytes}
function frame(c, {bare = false} = {}) {
  const type = c.b[c.at], stops = [];
  if (!PREFIXES[type]) c.fail("a record of the unknown type " + type);
  for (let n = 0; n < PREFIXES[type]; n++) {
    if (c.get("u8") !== type) c.fail("a prefix of another type");
    const length = c.get("u32"); if (c.get("u32")) c.fail("a prefix without its zero word");
    stops.push(c.at + length);
  }
  const out = {type, stops, pairs: [], extension: null};
  if (bare) return out;
  if (c.get("u8") !== type) c.fail("a property list of another type");
  out.pairs = c.list(Math.max(0, c.get("i16")), () => [c.get("u32"), c.get("u32")]);
  out.extension = wrapper(c);
  c.stop(stops.at(-1), "the preamble");
  return out;
}
function wrapper(c) { if (c.get("u32") !== MARK) c.fail("no preamble"); return c.raw(c.get("u32")); }

// ------------------------------------------------------------------ the design
const PRIMITIVE = {40: "rectangle", 41: "line", 42: "arc", 43: "ellipse", 44: "polygon", 45: "polyline", 46: "text", 47: "picture", 87: "bezier", 90: "embedded object"};
const SYMBOL = {24: "part view", 33: "power symbol", 34: "port symbol", 35: "off-page symbol", 64: "title block symbol", 75: "check mark symbol", 76: "bookmark symbol", 98: "pin shape symbol"};
const ERROR = "Unread stream";

// -> entries: [{kind, id, fields, extra: {stream, parent, children..., raw facts}}]; parent is another entry.
function readDesign(bytes, file) {
  const entries = [], streams = new Map(), counts = new Map();
  const cfb = CFB.read(Buffer.from(bytes), {type: "buffer"});
  cfb.FullPaths.forEach((path, i) => { if (cfb.FileIndex[i].type === 2) streams.set(path.split("/").slice(1).join("/"), Buffer.from(cfb.FileIndex[i].content || [])); });
  const strings = [], used = new Set();
  // A number that names a text of the Library stream. 0 is no text.
  const str = index => { used.add(index); return strings[index] ?? (index === 0xffffffff ? "" : "#" + index); };
  function add(kind, parent, fields = {}, extra = {}) {
    const n = counts.get(kind) || 0; counts.set(kind, n + 1);
    const e = {kind, id: kind + "#" + n, fields, extra: {file, parent, kids: [], ...extra}};
    parent?.extra.kids.push(e); entries.push(e);
    return e;
  }
  // The properties of a record, one entry each, and what its preamble holds besides.
  function properties(parent, {pairs, extension}) {
    parent.extra.props = new Map();
    for (const [name, value] of pairs) { const e = add(parent.kind + "/property", parent, {name: str(name), value: str(value)}); parent.extra.props.set(e.fields.name, e.fields.value); }
    for (const sub of subRecords(extension)) add(parent.kind + "/extension " + sub.kind, parent, {text: sub.text, unknownWord: sub.unknownWord});
  }
  function subRecords(b) {
    const out = [];
    const c = new Bytes(b || new Uint8Array(0), "an extension");
    while (c.at < c.b.length) { const n = c.get("u32"), kind = c.get("u32"), unknownWord = c.get("u32"); out.push({kind, unknownWord, text: text1252.decode(c.raw(n - 12)).replace(/\0+$/, "")}); }
    return out;
  }
  const names = (fields, ...keys) => { for (const k of keys) fields[k] = str(fields[k]); return fields; };

  // ---------------------------------------------------------------- shared records
  function displays(c, parent) {
    c.list("u16", () => {
      const f = frame(c), e = add(parent.kind + "/display", parent, names(c.read("u32 name i16 x y u16 font u8 color unknownByte u16 mode"), "name"));
      e.fields.rotation = e.fields.font >> 14; e.fields.font &= 0x3fff;
      properties(e, f); c.stop(f.stops[0], "a display");
    });
  }
  function primitive(c, parent, child) {
    const code = child ? c.get("u16") : c.b[c.at];
    if (code === 48) return vector(c, parent);
    if (!child) c.at++;
    if (c.get("u8") !== code || !PRIMITIVE[code]) c.fail("a drawing of the unknown kind " + code);
    const start = c.at, end = start + 8 + c.get("u32"), e = add(parent.kind + "/" + PRIMITIVE[code], parent, {}, {drawing: PRIMITIVE[code]}), F = e.fields;
    if (c.get("u32")) c.fail("a drawing without its zero word");
    if (code <= 43) c.read("i32 x1 y1 x2 y2", F);
    if (code === 42) c.read("i32 startX startY stopX stopY", F);
    if (code <= 45 || code === 87) c.read("u32 style width", F);
    if (code === 40 || code === 43 || code === 44) c.read("u32 fill i32 hatch", F);
    if (code === 44 || code === 45 || code === 87) F.points = c.list("u16", () => { const y = c.get("i16"); return [c.get("i16"), y]; });
    if (code === 46) { c.read("i32 x1 y1 x2 y2 x y u16 font unknownHighFont str text", F); }
    if (code === 47) { c.read("i32 x1 y1 x2 y2 rasterX rasterY u32 pixelWidth pixelHeight", F); F.data = c.raw(c.get("u32")); }
    if (code === 90) { c.read("i32 x1 y1 x2 y2 u32 unknownA unknownB unknownC unknownD", F); F.data = c.raw(c.get("u32")); }
    // Files of version 3.2 may leave the closing mark out.
    if (c.at < end || code === 46 && c.at !== end) for (const sub of subRecords(wrapper(c))) add(e.kind + "/extension " + sub.kind, e, {text: sub.text, unknownWord: sub.unknownWord});
    c.stop(end, "a drawing");
  }
  function vector(c, parent) {
    c.at++;
    const f = frame(c), e = add(parent.kind + "/group", parent, c.read("i16 x y"), {drawing: "group"});
    properties(e, f);
    c.list("u16", () => primitive(c, e, true));
    c.read("str name", e.fields); c.stop(f.stops[0], "a group");
  }
  // A symbol of the cache, the symbol of a block, or the drawing object inside a page graphic (type 2).
  function symbol(c, parent, kind, extra = {}) {
    const f = frame(c), e = add(kind, parent, c.read("str name library u32 color"), {type: f.type, ...extra});
    properties(e, f);
    c.list("u16", () => primitive(c, e));
    c.read("i16 x1 y1 x2 y2", e.fields);
    if (f.type !== 2) {
      e.extra.pins = c.list("u16", n => {
        if (c.b[c.at] === 0) { c.at++; add(kind + "/empty pin", e, {position: n + 1}); return null; }
        const pf = frame(c), pin = add(kind + "/pin", e, c.read("str name i32 startX startY hotX hotY u16 shape unknownWord u32 type u8 typeEcho unknownA unknownB unknownC"), {position: n + 1}); pin.fields.bus = pf.type === 27 ? 1 : 0;
        properties(pin, pf); displays(c, pin); c.stop(pf.stops[0], "a pin");
        return pin;
      });
      displays(c, e);
      if (f.type === 24) { const F = c.read("str contentsLibrary contentsView prefix value u16 flags", e.fields); F.unknownFlags = F.flags >> 3; F.flags &= 7; }
    }
    c.stop(f.stops[0], "a symbol");
    return e;
  }

  // ---------------------------------------------------------------- Library
  const PAGE_SETTINGS = "u32 created modified outerMarginX outerMarginY innerMarginX innerMarginY width height pinToPin u16 reserved zonesX zonesY unknownWord u32 bandWidthX bandWidthY color labelColor " +
    "outerLineStyle outerLineWidth innerLineStyle innerLineWidth styleX separatorWidthX styleY separatorWidthY outerBorderVisible innerBorderVisible lettersX visibleX ascendingX lettersY visibleY ascendingY " +
    "metric borderDisplayed borderPrinted gridDisplayed gridPrinted titleBlockDisplayed titleBlockPrinted ansiGrid";
  function library(c) {
    const introduction = text1252.decode(c.raw(32)).split("\0")[0].trim();
    const isLibrary = introduction.startsWith("OrCAD Windows Library");
    const e = add("Design", null, {introduction}, {kind: isLibrary ? "library" : "design"});
    c.read("u16 major minor", e.fields);
    if (e.fields.major !== 3) c.fail("file format " + e.fields.major + " is not read by the census");
    c.read("u32 created modified reserved", e.fields);
    c.list(c.get("u16") - 1, n => {
      const font = add("Font", e, c.read("i32 height width escapement orientation weight u8 italic underline strikeOut charSet outPrecision clipPrecision quality pitchAndFamily"), {number: n + 1}), face = c.raw(32);
      font.fields.face = text1252.decode(face.subarray(0, face.indexOf(0))); font.fields.unknownAfterFace = face.subarray(face.indexOf(0) + 1).some(v => v);
    });
    c.list("u16", n => add("Default font", e, {slot: n, font: c.get("u16")}));
    c.read("u32 defaultDrawnPrimitive defaultPlacedPrimitive", e.fields);
    c.list(8, n => add("Part field", e, {name: c.get("str")}));
    add("Default page", e, c.read(PAGE_SETTINGS));
    c.list("u32", n => strings.push(c.get("str")));
    c.list("u16", () => add("Part alias", e, c.read("str alias package")));
    if (!isLibrary) c.read("u32 reservedSuffix highestOccurrence str root", e.fields);
    return e;
  }

  // ---------------------------------------------------------------- Cache
  const TABLES = [null, "symbol", "part view", "part cell", "package"];
  function cache(c) {
    for (const table of TABLES) c.list("u16", () => {
      const name = c.get("str"), variants = c.get("u16");
      if (!variants) add("Cache/name without a definition", null, {name, table});
      c.list(variants, () => {
        const extra = {library: c.get("str"), stamp: c.read("u32 id copy")}, type = c.get("u16");
        if (extra.stamp.id !== extra.stamp.copy || type !== c.b[c.at]) c.fail("a cached definition of two kinds");
        const e = type === 31 ? packageOf(c, extra) : type === 6 ? cell(c, extra) : SYMBOL[type] ? symbol(c, null, "Cache/" + SYMBOL[type], extra) : c.fail("a cached definition of type " + type);
        e.fields.id = extra.stamp.id;
        if (e.fields.name !== name || e.fields.library !== extra.library) c.fail("a cached definition under another name");
      });
    });
  }
  function cell(c, extra, kind = "Cache/part cell", parent = null) {
    const f = frame(c), e = add(kind, parent, c.read("str name library"), extra);
    properties(e, f); e.fields.views = c.list("u16", () => c.get("str")); c.stop(f.stops[0], "a part cell");
    return e;
  }
  function packageOf(c, extra, kind = "Cache/package", parent = null) {
    const f = frame(c), e = add(kind, parent, c.read("str name library prefix pcbLibrary footprint"), extra);
    properties(e, f);
    e.extra.devices = c.list("u16", n => {
      const df = frame(c), d = add(kind + "/section", e, c.read("str unit cell"), {index: n});
      properties(d, df);
      d.extra.pins = c.list("u16", k => {
        if (c.at + 2 <= c.b.length && c.view.getInt16(c.at, true) === -1) { c.at += 2; return add(kind + "/section/pin", d, {number: "", group: 0x7f, ignored: 1}, {position: k + 1}); }
        const p = add(kind + "/section/pin", d, c.read("str number u8 flag"), {position: k + 1}); p.fields.group = p.fields.flag & 0x7f; p.fields.ignored = p.fields.flag >> 7; delete p.fields.flag; return p;
      });
      c.stop(df.stops[0], "a section");
      return d;
    });
    c.stop(f.stops[0], "a package");
    return e;
  }

  // ---------------------------------------------------------------- pages
  // The start that all placed objects share.
  function placed(c, page, kind, f) {
    const e = add(kind, page, names(c.read("u32 name library str symbol u32 id i16 y1 x1 y2 x2 x y u16 transform u8 typeEcho unknownByte"), "name", "library"), {type: f.type}), F = e.fields;
    F.color = F.transform & 0xff; F.rotation = F.transform >> 8 & 3; F.mirror = F.transform >> 10 & 1; F.unusedTransform = F.transform >> 11; delete F.transform;
    properties(e, f); displays(c, e); c.read("u8 symbolKind", F);
    return e;
  }
  const pinsOf = (c, e) => c.list("u16", n => {
    const f = frame(c), pin = add(e.kind + "/pin", e, c.read("i16 word x y u32 wire net"), {position: n + 1}); pin.fields.bus = f.type === 17 ? 1 : 0;
    pin.fields.ordinal = Math.abs(pin.fields.word); pin.fields.flagged = pin.fields.word < 0 ? 1 : 0; delete pin.fields.word;
    properties(pin, f); displays(c, pin); c.stop(f.stops[0], "a placed pin");
    return pin;
  });
  const LISTS = [
    (c, page, f) => c.read("u32 keepInCorner pageCount pageNumber", placed(c, page, "Page/title block", f).fields),
    (c, page, f) => net(c, page, "Page/net", f),
    (c, page, f) => { const e = net(c, page, "Page/bus net", f); c.stop(f.stops[0], "a net"); e.fields.members = c.list("u16", () => c.get("u32")); f.stops[0] = c.at; },
    null,
    (c, page, f) => {
      const e = add(f.type === 21 ? "Page/bus" : "Page/wire", page, c.read("u32 id net color i32 x1 y1 x2 y2 u8 dots"));
      properties(e, f);
      c.list("u16", () => { const af = frame(c), a = add(e.kind + "/label", e, c.read("i32 x y u32 color rotation u16 font unknownHighFont str text")); properties(a, af); c.stop(af.stops[0], "a label"); });
      displays(c, e); c.read("u32 width style", e.fields);
    },
    (c, page, f) => {
      const block = f.type === 12, e = placed(c, page, block ? "Page/block" : "Page/part", f);
      if (block) symbol(c, e, "Page/block/symbol");
      names(c.read("str reference u32 value contentsLibrary contentsView u16 primitiveWord", e.fields), "value", "contentsLibrary", "contentsView");
      e.extra.pins = pinsOf(c, e);
      if (!block) c.read("str package u16 section", e.fields);
    },
    (c, page, f) => c.read("u32 wire u8 onBus u32 type", placed(c, page, "Page/port", f).fields),
    (c, page, f) => tail(c, f, placed(c, page, "Page/power symbol", f)),
    (c, page, f) => tail(c, f, placed(c, page, "Page/off-page connector", f)),
    (c, page, f) => c.read("str message detail location", placed(c, page, "Page/check mark", f).fields),
    (c, page, f) => properties(add("Page/bus entry", page, c.read("u32 color i32 x1 y1 x2 y2 u32 reservedA reservedB")), f),
    (c, page, f) => symbol(c, placed(c, page, "Page/graphic", f), "Page/graphic/object"),
    c => c.fail("a record of the unknown list 13"),
    c => c.fail("a record of the unknown list 14")
  ];
  function net(c, page, kind, f) { return add(kind, page, c.read("u32 id str name u32 reserved color style width"), {type: f.type}); }
  function tail(c, f, e) { c.stop(f.stops[0], "a connector"); c.read("u32 wire u8 onBus", e.fields); f.stops[0] = c.at; }
  function page(c, folder) {
    const f = frame(c), e = add("Page", null, c.read("str name sizeName " + PAGE_SETTINGS), {folder});
    properties(e, f);
    for (const list of LISTS) c.list("u16", () => {
      if (!list) return add("Page/net name", e, c.read("str name u32 net"));
      const rf = frame(c, {bare: list === LISTS[1] || list === LISTS[2]});
      list(c, e, rf); c.stop(rf.stops[0], "a page record");
    });
    c.stop(f.stops[0], "the page");
  }

  // ---------------------------------------------------------------- Schematic and Hierarchy
  function folder(c, path) {
    const f = frame(c), e = add("Schematic", null, c.read("str name u32 highestId"), {folder: path});
    properties(e, f);
    e.extra.pages = c.list("u16", n => add("Schematic/page", e, {name: c.get("str"), position: n + 1}).fields.name);
    e.fields.objectIds = c.list("u16", () => c.get("u32")).length;
    c.list("u16", () => add("Schematic/next number", e, {initial: String.fromCharCode(c.get("u8")), number: c.get("u32")}));
    c.read("u32 reserved", e.fields);
  }
  function scope(c, e, top) {
    if (top) c.list("u16", () => { const f = frame(c); properties(add("Occurrences/port", e, c.read("u32 id str name")), f); });
    c.list("u16", () => { const f = frame(c); properties(add("Occurrences/net", e, c.read("u32 id str name")), f); });
    c.list("u16", () => { const f = frame(c); properties(add("Occurrences/title block", e, c.read("u32 id object")), f); });
    c.list("u32", () => { const f = frame(c); properties(add("Occurrences/off-page connector", e, c.read("u32 id object")), f); });
  }
  function hierarchy(c, path) {
    const root = frame(c, {bare: true}), e = add("Occurrences", null, c.read("str name u32 reservedA u16 reservedB u8 reservedC"), {folder: path});
    scope(c, e, true);
    if (c.at < root.stops[0]) for (const sub of subRecords(wrapper(c))) add("Occurrences/extension " + sub.kind, e, {text: sub.text, unknownWord: sub.unknownWord});
    c.stop(root.stops[0], "the root of the occurrences");
    const occurrence = parent => {
      const f = frame(c), o = add("Occurrences/part", parent, c.read("u32 id object"));
      properties(o, f);
      const own = frame(c, {bare: true});
      names(c.read("str contents reference u32 designator", o.fields), "designator");
      c.list("u16", () => { const pf = frame(c); properties(add("Occurrences/part/pin", o, c.read("u32 id u16 position")), pf); });
      scope(c, o, false); c.stop(own.stops[0], "an occurrence");
      c.list("u16", () => occurrence(o));
    };
    c.list("u16", () => occurrence(e));
  }

  // ---------------------------------------------------------------- CIS variant store
  const unescapeStream = s => s.replaceAll("\x02", "/").replaceAll("\x03", ":");
  const unescapePath = s => s.split("/").map(unescapeStream).join("/");
  function cisUint(s, c, why) {
    if (!/^\d+$/.test(s)) c.fail(why);
    const n = Number(s);
    if (!Number.isSafeInteger(n)) c.fail(why);
    return n;
  }
  function splitBytes(buf, sep) {
    const out = [];
    let start = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === sep) { out.push(buf.subarray(start, i)); start = i + 1; }
    out.push(buf.subarray(start));
    return out;
  }
  function cisF9List(c) {
    const raw = c.raw(c.get("u32"));
    if (!raw.length || raw.length === 1 && raw[0] === 0xfb) return [];
    const parts = splitBytes(raw, 0xf9).map(b => text1252.decode(b));
    if (parts.length > 1 && parts.at(-1) === "") parts.pop();
    const count = cisUint(parts[0], c, "malformed CIS 0xF9 list");
    if (parts.length !== count + 1) c.fail("malformed CIS 0xF9 list");
    return parts.slice(1);
  }
  function cisGroupList(c) {
    const raw = c.raw(c.get("u32"));
    if (!raw.length || raw.length === 1 && raw[0] === 0xfb) return [];
    const tokens = splitBytes(raw, 0xb0).map(b => text1252.decode(b));
    if (tokens.length === 1 && tokens[0] === "0") return [];
    const groups = [];
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i] === "") { i++; continue; }
      const name = tokens[i++];
      if (i >= tokens.length) c.fail("CIS group list missing subgroup count for " + name);
      const subCount = cisUint(tokens[i++], c, "CIS group list bad subgroup count for " + name);
      if (i + subCount > tokens.length) c.fail("CIS group list bad subgroup count for " + name);
      groups.push({name, subgroups: tokens.slice(i, i + subCount)});
      i += subCount;
    }
    return groups;
  }
  function cisGroup(c) {
    const raw = c.raw(c.get("u32"));
    if (!raw.length || raw.length === 1 && raw[0] === 0xfb) return {hasUpdate: 0, section0: [], section1: []};
    const tokens = splitBytes(raw, 0xb0).map(b => text1252.decode(b));
    if (tokens[0] !== "0" && tokens[0] !== "1") c.fail("CIS group invalid update flag: " + tokens[0]);
    const hasUpdate = Number(tokens[0]);
    const sections = [[], []];
    let sec = 0;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === "") {
        if (sec === 0 && i < tokens.length - 1) sec = 1;
        continue;
      }
      const tilde = tok.indexOf("~");
      if (tilde < 0) c.fail("CIS group entry missing ~: " + tok);
      const occId = cisUint(tok.slice(0, tilde), c, "CIS group entry not numeric: " + tok);
      const subIndex = cisUint(tok.slice(tilde + 1), c, "CIS group entry not numeric: " + tok);
      sections[sec].push({occId, subIndex});
    }
    return {hasUpdate, section0: sections[0], section1: sections[1]};
  }
  function cisGroupUpdates(c) {
    const raw = c.raw(c.get("u32"));
    if (!raw.length || raw.length === 1 && raw[0] === 0xfb) return [];
    const out = [];
    for (const chunk of splitBytes(raw, 0x7e)) {
      if (!chunk.length) continue;
      const b0 = chunk.indexOf(0xb0);
      if (b0 < 0) c.fail("CIS group update missing 0xB0 separator");
      const occId = cisUint(text1252.decode(chunk.subarray(0, b0)), c, "CIS group update occId not numeric");
      const rest = chunk.subarray(b0 + 1), c0 = rest.indexOf(0xc0);
      if (c0 < 0) c.fail("CIS group update missing 0xC0 separator");
      const keys = splitBytes(rest.subarray(0, c0), 0x5e).map(b => text1252.decode(b));
      const values = splitBytes(rest.subarray(c0 + 1), 0x5e).map(b => text1252.decode(b));
      if (keys.length && keys.at(-1) === "" && values.length && values.at(-1) === "") { keys.pop(); values.pop(); }
      out.push({occId, keys, values});
    }
    return out;
  }
  function cisSchematicInfo(c) {
    return c.list("u32", () => ({
      partId: c.get("u32"),
      groups: c.list("u32", () => c.get("str")),
      states: c.list("u32", () => c.get("str")),
      properties: c.list("u32", () => ({
        keys: c.list("u32", () => c.get("str")),
        values: c.list("u32", () => c.get("str")),
        linked: c.get("u32")
      }))
    }));
  }

  // ---------------------------------------------------------------- the other streams
  const directory = kind => c => { const e = add(kind, null, {saved: c.get("u32")}); c.list("u16", () => add(kind + "/entry", e, c.read("str name u16 type time created modified u16 unknownVersionA unknownVersionB"))); };
  const typeList = kind => c => { while (c.at < c.b.length) add(kind, null, c.read("str name u16 type")); };
  const STREAMS = [
    [/^Library$/, library], [/^Cache$/, cache],
    [/^Views\/([^/]+)\/Schematic$/, folder], [/^Views\/([^/]+)\/Pages\/[^/]+$/, page], [/^Views\/([^/]+)\/Hierarchy\/Hierarchy$/, hierarchy],
    [/^Views\/([^/]+)\/CISSchematic\/VariantOCCStorage\/VariantOCCStream$/, (c, sch) => add("CIS/variant occ", null, {schematic: unescapeStream(sch), countA: c.get("u32"), countB: c.get("u32")}, {stream: c.name})],
    [/^Views\/([^/]+)\/CISSchematic\/SchematicInfoStorage\/SchematicInfoStream$/, (c, sch) => add("CIS/schematic info list", null, {schematic: unescapeStream(sch), pages: c.list("u32", () => c.get("str"))}, {stream: c.name})],
    [/^Views\/([^/]+)\/CISSchematic\/SchematicInfoStorage\/([^/]+)$/, (c, sch, pg) => add("CIS/schematic info", null, {schematic: unescapeStream(sch), page: unescapeStream(pg), entries: cisSchematicInfo(c)}, {stream: c.name})],
    [/^(Views|Symbols|Packages|Cells|Parts|ExportBlocks|Graphics) Directory$/, c => directory(c.name)(c)],
    [/^(Symbols|Graphics)\/\$Types\$$/, c => typeList(c.name)(c)],
    [/^Symbols\/[^/]+$/, c => symbol(c, null, "Symbols/" + (SYMBOL[c.b[0]] || c.fail("a symbol of the unknown type " + c.b[0])))],
    [/^Packages\/.*_pDboPackage_Copy_/i, c => add("Packages/copy", null, {stream: c.name, bytes: c.raw(c.b.length)})],
    [/^Packages\/[^/]+$/, c => {
      const e = add("Packages", null, {stream: c.name});
      c.list("u16", () => { cell(c, {copy: true}, "Packages/part cell", e); c.list("u16", () => symbol(c, e, "Packages/part view")); });
      packageOf(c, {copy: true}, "Packages/package", e);
    }],
    [/^DsnStream$/, c => { const f = frame(c); properties(add("Design properties", null), f); }],
    [/^AdminData$/, c => add("AdminData", null, c.read("u8 unknownFlag u32 reservedA u8 reservedB"))],
    [/^HSObjects$/, c => add("HSObjects", null, c.read("u32 named detailed reservedA reservedB"))],
    [/^CIS\/VariantStore\/VariantNames$/, c => add("CIS/variant names", null, {magic: c.get("u32"), names: c.list("u32", () => c.get("str")), active: c.get("str")}, {stream: c.name})],
    [/^CIS\/VariantStore\/BOM\/BOMDataStream$/, c => add("CIS/BOM list", null, {boms: cisF9List(c)}, {stream: c.name})],
    [/^CIS\/VariantStore\/BOM\/([^/]+)\/BOMAmbug(?:i|ui)ty$/, (c, name) => add("CIS/BOM ambiguity", null, {variant: unescapeStream(name), data: c.raw(c.get("u32"))}, {stream: c.name})],
    [/^CIS\/VariantStore\/BOM\/([^/]+)\/BOMPartData$/, (c, name) => add("CIS/BOM part data", null, {variant: unescapeStream(name), occIds: cisF9List(c).map(s => /^\d+$/.test(s) ? Number(s) : s)}, {stream: c.name})],
    [/^CIS\/VariantStore\/BOM\/([^/]+)\/([^/]+)$/, (c, dir, leaf) => {
      if (dir.toLowerCase() !== leaf.toLowerCase()) c.fail("unknown CIS BOM stream " + leaf);
      return add("CIS/BOM variant", null, {name: unescapeStream(dir), groups: cisF9List(c)}, {stream: c.name});
    }],
    [/^CIS\/VariantStore\/Groups\/GroupsDataStream$/, c => add("CIS/group list", null, {groups: cisGroupList(c)}, {stream: c.name})],
    [/^CIS\/VariantStore\/Groups\/(.+?)(?:\/UpdateStorage)?\/UpdateStorageGroupDataStream$/, (c, dir) => add("CIS/group update", null, {group: unescapePath(dir), updates: cisGroupUpdates(c)}, {stream: c.name})],
    [/^CIS\/VariantStore\/Groups\/(.+)\/([^/]+)$/, (c, dir, leaf) => {
      const segs = dir.split("/");
      if (segs.at(-1).toLowerCase() !== leaf.toLowerCase()) c.fail("unknown CIS group stream " + leaf);
      return add("CIS/group", null, {name: segs.map(unescapeStream).join("/"), ...cisGroup(c)}, {stream: c.name});
    }],
    [/^CIS\/CISSchematicStore\/CISSchematicStream$/, c => add("CIS/schematic store", null, {schematics: c.list("u32", () => c.get("str"))}, {stream: c.name})],
    [/^NetBundleMapData$/, c => { const e = add("Net bundles", null, {version: c.get("u16"), count: c.get("u16")}); if (e.fields.count) c.fail("net bundles are not read by the census"); }]
  ];
  // The Library stream first: the others name their texts by its table.
  for (const [path, data] of [...streams].sort(([a], [b]) => (b === "Library") - (a === "Library"))) {
    const c = new Bytes(data, path), found = STREAMS.find(([test]) => test.test(path)), before = entries.length;
    try {
      if (!found) c.fail("nothing is known about this stream");
      found[1](c, ...found[0].exec(path).slice(1)); c.done();
    } catch (error) { add(ERROR, null, {stream: path, bytes: data.length, why: String(error.message)}); entries.splice(before, entries.length - before - 1); }
  }
  strings.forEach((text, n) => add("Text", null, {text}, {used: used.has(n)}));
  return entries;
}

module.exports = {readDesign, PRIMITIVE, ERROR};
