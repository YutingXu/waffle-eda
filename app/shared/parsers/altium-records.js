"use strict";
// Shared bidirectional Altium record codec and schema tables.
// Used by importers (sch-import.js, pcb-import.js, altium-rules.js),
// exporters (altium-export.js, altium-library-export.js) and binary source-copy
// patchers (sch-patch.js, pcb-patch.js) so wire encodings, unit math, layer
// mappings and enums stay mirrored in one place.
//
// Framing: low 24 bits are payload length. A 4-byte head carries a high-byte
// flag (0 = text, 1 = binary pin). Rules6 uses a 6-byte head (u16 kind + 4-byte
// length) and rejects an empty payload. Text is Windows-1252 with %UTF8% fields
// for characters outside that code page. CFB remains the outer container.
if (!globalThis.WaffleGeometry && typeof require === "function") require("../geometry-graphics/geometry.js");
globalThis.WaffleAltiumRecords = (() => {
  const MIL = 0.0254, DXP = 0.254, TICK = 0.00000254; // 127/50 nm per tick
  // Square ticks (a polygon's AREATHRESHOLD) both ways through one constant, so an area keeps its value.
  const TICK_SQ = TICK * TICK;
  const cp1252 = new TextDecoder("windows-1252"), utf8 = new TextDecoder(), utf8Enc = new TextEncoder();

  const dict = obj => Object.freeze(Object.assign(Object.create(null), obj));
  // The options that read a source again as the import of this design did (the stamps on it, docs/format-versioning.md).
  function readOptions(doc) {
    const kind=doc.kind, drawing=kind==="pcb"?doc.pcbDrawing:doc.schDrawing;
    return {kind,appearance:!!drawing,drillDrawing:!!doc.sourceDrillDrawing,textPlacement:drawing?.textPlacement||false,nativeText:!!drawing?.nativeText,
      legacyArcPaths:doc.sourceArcVersion!==1,locks:doc.sourceLockVersion===1,unions:doc.sourceUnionVersion===1,smartUnions:doc.sourceMeanderVersion===1,
      rigidFlex:doc.sourceFlexVersion===1,highLayers:doc.sourceLayerVersion===1,legacySheet:!doc.sourceSheetVersion,detail:doc.sourceDetailVersion===1,fullRecords:doc.sourceRecordVersion||0,
      bodyGeometry:!!doc.bodyModelVersion,hasOrigin:kind!=="pcb"||Object.hasOwn(doc,"origin")};
  }
  // Windows-1252 0x80..0x9F Unicode codepoints.
  const CP1252 = dict({
    0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88,
    0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b, 0x152: 0x8c, 0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
    0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99, 0x161: 0x9a, 0x203a: 0x9b,
    0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f
  });
  const UNDEFINED_CP1252 = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);
  const BYTE_CHAR = new Map(Object.entries(CP1252).map(([c, b]) => [b, String.fromCharCode(+c)]));
  const utf8Fatal = new TextDecoder("utf-8", {fatal: true});
  const isCp1252Char = c => c < 0x80 || (c >= 0xa0 && c <= 0xff) || CP1252[c] != null;

  function decodeCp1252(bytes) { return cp1252.decode(bytes); }
  function encodeCp1252(text, allowRawBytes = false) {
    const s = String(text ?? ""), out = new Uint8Array(s.length);
    // Most of a whole file is ASCII, whose UTF-8 bytes are the same ones. Any other character takes more bytes than units.
    const step = 1024;
    for (let i = 0; i < s.length; i++) {
      if (i % step === 0 && s.length - i >= step && utf8Enc.encodeInto(s.slice(i, i + step), out.subarray(i, i + step)).read === step) { i += step - 1; continue; }
      const c = s.charCodeAt(i);
      out[i] = c < 0x80 || (c >= 0xa0 && c <= 0xff) || (allowRawBytes && UNDEFINED_CP1252.has(c)) ? c : CP1252[c] ?? 0x3f;
    }
    return out;
  }
  // An ASCII file is read as Windows-1252, so a %UTF8% value arrives as its UTF-8 bytes, one
  // character per byte: map the characters back to those bytes and decode them as UTF-8.
  function decodeUtf8Field(v) {
    if (typeof v !== "string" || !/[^\x00-\x7f]/.test(v)) return v;
    const b = new Uint8Array(v.length);
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i), x = c < 0x100 ? c : CP1252[c];
      if (x == null) return v;
      b[i] = x;
    }
    try { return utf8Fatal.decode(b); } catch { return v; }
  }

  // ---------------------------------------------------------------- units & numbers
  const mod = (a, m) => ((a % m) + m) % m;
  const n4 = v => String(Math.round(v * 1e4) / 1e4 + 0);
  const tickMM = t => t * 127 / 50000000;
  // The tick as an import's source grid (format-2-units.js exactWriter): 127/50 nm.
  const TICK_GRID = Object.freeze({unit: "nm", numerator: 127, denominator: 50});
  const ticks = mm => Math.max(-2147483648, Math.min(2147483647, Math.round((Number(mm) || 0) / TICK)));
  const mil = mm => n4((Number(mm) || 0) / MIL) + "mil";
  // Delphi Round: ties go to the even integer, as Altium turns its double coordinates into ticks.
  const roundEven = v => { const r = Math.round(v); return r - v === .5 && r % 2 ? r - 1 : r; };
  const T = b => b ? "T" : "F";
  const TRUE = b => b ? "TRUE" : "FALSE";

  function dxp(key, mm) {
    const total = Math.round((Number(mm) || 0) / TICK);
    const whole = Math.trunc(total / 100000), frac = total - whole * 100000;
    return frac ? [[key, whole], [key + "_FRAC", frac]] : [[key, whole]];
  }
  function dxpTicks(whole, frac) {
    const t = whole * 100000 + frac;
    if (Number.isInteger(whole) && Number.isInteger(frac) && Number.isSafeInteger(t * 127)) return tickMM(t);
    return whole * DXP + frac * TICK;
  }
  // Delphi scientific float format used by Components6 ROTATION (" 1.80000000000000E+0002").
  function delphiFloat(v) {
    if (!Number.isFinite(v) || v === 0) return " 0.00000000000000E+0000";
    const [m, exp] = Math.abs(v).toExponential(14).split("e");
    const e = Number(exp);
    return (v < 0 ? "-" : " ") + m + "E" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(4, "0");
  }

  // ---------------------------------------------------------------- text records (read & write)
  function frame(bytes, at, head, messages) {
    if (at + head > bytes.length) throw Error(messages[0]);
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = data.getUint32(at + (head === 6 ? 2 : 0), true);
    const size = word & 0xffffff, end = at + head + size;
    if ((head === 6 && !size) || end > bytes.length) throw Error(messages[1]);
    return {
      flag: head === 4 ? word >>> 24 : 0,
      kind: head === 6 ? data.getUint16(at, true) : 0,
      start: at + head, end, size, payload: bytes.subarray(at + head, end)
    };
  }
  function properties(text, stripNul, trimValue) {
    const fields = Object.create(null);
    for (const pair of (stripNul ? text.replace(/\0+$/, "") : text).split("|")) {
      const at = pair.indexOf("=");
      if (at > 0) fields[pair.slice(0, at).trim().toUpperCase()] = trimValue ? pair.slice(at + 1).trim() : pair.slice(at + 1);
    }
    return fields;
  }
  function propertyRecord(bytes, stripNul, trimValue) {
    const rec = properties(cp1252.decode(bytes), stripNul, trimValue);
    if (Object.keys(rec).some(key => key.startsWith("%UTF8%"))) {
      for (const [key, value] of Object.entries(properties(utf8.decode(bytes), stripNul, trimValue))) {
        if (key.startsWith("%UTF8%")) { rec[key] = value; rec[key.slice(6)] = value; }
      }
    }
    return rec;
  }
  function asciiPropertyRecord(line, stripNul, trimValue) {
    // Parse untrimmed first so a trailing UTF-8 continuation byte 0xA0 (NBSP in Win-1252)
    // is not stripped by String.prototype.trim() before UTF-8 decoding.
    const rec = properties(line, stripNul, false);
    for (const k of Object.keys(rec)) {
      if (k.startsWith("%UTF8%")) {
        const decoded = decodeUtf8Field(rec[k]);
        rec[k] = decoded;
        rec[k.slice(6)] = decoded;
      }
    }
    if (trimValue) {
      for (const k of Object.keys(rec)) rec[k] = rec[k].trim();
    }
    return rec;
  }
  function decodeAsciiUtf8Line(line) {
    if (!line || !/%utf8%/i.test(line)) return line;
    return line.split("|").map(field => {
      const at = field.indexOf("=");
      if (at <= 0 || !/^%UTF8%/i.test(field.slice(0, at).trim())) return field;
      return field.slice(0, at + 1) + decodeUtf8Field(field.slice(at + 1));
    }).join("|");
  }
  function textLine(bytes, trimKey) {
    let line = cp1252.decode(bytes).replace(/\0+$/, "").replace(/^\|/, "");
    if (/%utf8%/i.test(line)) {
      const encoded = properties(utf8.decode(bytes), true, true);
      line = line.split("|").map(field => {
        const at = field.indexOf("=");
        if (at <= 0) return field;
        // Rules6 keys are exact: " %UTF8%NAME" is not the %UTF8% form of NAME.
        const key = (trimKey ? field.slice(0, at).trim() : field.slice(0, at)).toUpperCase();
        return key.startsWith("%UTF8%") && Object.hasOwn(encoded, key) ? field.slice(0, at + 1) + encoded[key] : field;
      }).join("|");
    }
    return line;
  }
  const cleanField = s => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\|/g, "\u00a6").replace(/[\x00-\x1f]/g, " ");
  const PLAIN_TEXT = /^[ -{}~]*$/; // printable ASCII without "|": cleanField and Windows-1252 leave it as it is
  function record(fields, report) {
    const out = [];
    for (const [k, raw] of fields) {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string" || PLAIN_TEXT.test(raw)) { out.push(k + "=" + raw); continue; }
      const v = cleanField(raw);
      if (v !== raw) report?.("Text with a line break, a tab or a | was changed, as an Altium record cannot hold them: a space or a \u00a6 is written instead.");
      if (Array.from(v).every(ch => isCp1252Char(ch.codePointAt(0)))) { out.push(k + "=" + v); continue; }
      out.push(k + "=" + Array.from(v, ch => isCp1252Char(ch.codePointAt(0)) ? ch : "?").join(""));
      out.push("%UTF8%" + k + "=" + Array.from(utf8Enc.encode(v), b => b < 0x80 || b >= 0xa0 ? String.fromCharCode(b) : BYTE_CHAR.get(b) ?? String.fromCharCode(b)).join(""));
      report?.("Text outside the Windows-1252 code page is written as %UTF8% fields, with \"?\" in the plain field.");
    }
    return "|" + out.join("|");
  }
  // A text with "?" for each character outside Windows-1252, as an 8-bit field has it.
  const plainText = s => decodeCp1252(encodeCp1252(s));
  // A property row of a binary PCB file. Altium ends one that has text beyond ASCII with the character codes of each such
  // field (UNICODE__<key>) and UNICODE=EXISTS. KiCad takes the name of a net and a footprint's description from the %UTF8% form instead.
  function pcbRecord(fields, report) {
    const wide = fields.filter(([, v]) => typeof v === "string" && /[^\x00-\x7e]/.test(v));
    if (!wide.length) return record(fields, report);
    return record([...fields.map(([k, v]) => [k, typeof v !== "string" || k === "NAME" || k === "DESCRIPTION" ? v : plainText(v)]),
      ...wide.map(([k, v]) => ["UNICODE__" + k, encodeWideText(cleanField(v))]), ["UNICODE", "EXISTS"]], report);
  }
  // A footprint library names its patterns in Windows-1252 only, and a reader finds the footprint by that name. Any
  // other character is written there as its code point (U+57FA), and the name itself stands first in the description.
  const plainChar = ch => isCp1252Char(ch.codePointAt(0)) ? ch : "U+" + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
  // A library holds a name in at most 255 bytes. A longer one keeps its start and ends in a code of the whole name, with
  // room for the number that keeps two footprints apart and for the ending of the file KiCad makes of each.
  const NAME_LENGTH = 220, nameStem = NAME_LENGTH - 9;
  function plainName(name) {
    const own = cleanField(name).trim(), plain = Array.from(own, plainChar).join("").trim();
    return plain.length > NAME_LENGTH ? plain.slice(0, nameStem) + "_" + uniqueId(own) : plain;
  }
  // The full name of a footprint written as `pattern` (plainName), with the number that keeps two apart.
  const numberedName = (name, pattern) => cleanField(name).trim() + pattern.slice(plainName(name).length);
  const nameFirst = (name, description) => !description ? name : (description + ": ").startsWith(name + ": ") ? description : name + ": " + description;
  // The name that plainName wrote as `plain`, from its description; `plain` itself where that does not start with it.
  function fullName(plain, description) {
    const text = String(description ?? "");
    if (/U\+[0-9A-F]{4}/.test(plain)) {
      let name = "", spelled = "";
      for (const ch of text) {
        name += ch; spelled += plainChar(ch);
        if (spelled === plain) return name;
        if (!plain.startsWith(spelled)) break;
      }
    }
    const [, stem, number = ""] = /^(.*_[A-Z]{8})(_\d+)?$/.exec(plain) || [];
    // Names of more than a thousand characters are not looked for: each ": " of the text can end the name.
    if (stem?.length === NAME_LENGTH) for (let end = text.indexOf(": "); ; end = text.indexOf(": ", end + 1)) {
      const name = end < 0 ? text : text.slice(0, end);
      if (name.length > 1024) break;
      if (name.endsWith(number) && plainName(name.slice(0, name.length - number.length)) === stem) return name;
      if (end < 0) break;
    }
    return plain;
  }
  function encodeWideText(s) {
    const str = String(s ?? ""), out = new Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
    return out.join(",");
  }
  // WideStrings6: the exact text of each Texts6 row that names its number. A row is its number (its own place in the stream),
  // its length in bytes with the closing zero, and the UTF-16 text; an empty text has the length 2 and no bytes.
  // Where each text is, or null for another framing.
  function wideStringRows(bytes) {
    const rows = [];
    if (!bytes?.length) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let pos = 0; pos < bytes.length;) {
      if (pos + 8 > bytes.length || v.getUint32(pos, true) !== rows.length) return null;
      const size = v.getUint32(pos + 4, true), length = size > 2 ? size : 0;
      pos += 8;
      if (size & 1 || pos + length > bytes.length) return null;
      rows.push({pos, size, length});
      pos += length;
    }
    return rows;
  }
  function wideStrings(bytes) {
    const rows = wideStringRows(bytes), v = rows && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return rows && new Map(rows.map(({pos, length}, i) => {
      const codes = Array.from({length: length / 2}, (_, k) => v.getUint16(pos + 2 * k, true)), end = codes.indexOf(0);
      if (end >= 0) codes.length = end;
      let text = "";
      for (let k = 0; k < codes.length; k += 8192) text += String.fromCharCode(...codes.slice(k, k + 8192));
      return [i, text];
    }));
  }
  function decodeWideText(raw) {
    if (!raw || !/^(?:\d{1,5},)*\d{1,5}$/.test(raw)) return null;
    const codes = raw.split(",").map(Number);
    if (!codes.every(n => n <= 65535)) return null;
    let out = "";
    for (let i = 0; i < codes.length; i += 8192) out += String.fromCharCode(...codes.slice(i, i + 8192));
    return out;
  }

  // ---------------------------------------------------------------- binary framing
  function concatBytes(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.length; }
    return out;
  }
  function u32Bytes(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, true);
    return b;
  }
  function binaryFrame(payload, flag = 0) {
    if (payload.length > 0xffffff) throw RangeError("Altium binary frame exceeds 16 MiB limit.");
    const out = new Uint8Array(4 + payload.length);
    new DataView(out.buffer).setUint32(0, (payload.length & 0xffffff) | ((flag & 0xff) << 24), true);
    out.set(payload, 4);
    return out;
  }
  function textBlock(str) {
    const body = encodeCp1252(str, true);
    const payload = new Uint8Array(body.length + 1);
    payload.set(body, 0);
    return binaryFrame(payload, 0);
  }
  function shortStringBytes(str) {
    const raw = encodeCp1252(String(str ?? ""));
    const len = Math.min(255, raw.length);
    const out = new Uint8Array(1 + len);
    out[0] = len;
    out.set(raw.subarray(0, len), 1);
    return out;
  }
  const shortStringBlock = str => binaryFrame(shortStringBytes(str), 0);
  function readShortString(bytes) {
    return bytes && bytes.length ? cp1252.decode(bytes.subarray(1, 1 + Math.min(bytes[0], bytes.length - 1))) : "";
  }
  // Parse and format Altium SWAPIDPART ("GROUP¦&¦SEQUENCE", where "¦" U+00A6 or "Ž" 0x8E
  // escapes "|" in text records, and "|" is used directly in binary SchLib TPin records).
  // An empty or "0" group means the pin belongs to no part-swap group.
  const SWAP_PART_SEP = /[\u00a6\u017d|]&[\u00a6\u017d|]/;
  function parseSwapIdPart(raw) {
    if (raw == null) return null;
    const s = String(raw).trim();
    if (!s) return null;
    const [rawGroup = "", rawSeq = ""] = s.split(SWAP_PART_SEP);
    const group = rawGroup.trim();
    if (!group || group === "0") return null;
    const rawS = rawSeq.trim();
    const seq = rawS && rawS !== "0" ? rawS : "";
    return {group, seq};
  }
  function formatSwapIdPart(group, seq, sep = "\u00a6") {
    const g = group == null ? "" : cleanField(group).trim();
    if (!g || g === "0") return "";
    const rawQ = seq == null ? "" : cleanField(seq).trim();
    const q = rawQ && rawQ !== "0" ? rawQ : "";
    return g + sep + "&" + sep + q;
  }
  // A pin's record lists all its functions. Its name shows some of them, joined with "/"; the others are its alternates.
  const pinAlternates = (r, name) => [...new Set(Object.keys(r).filter(k => /^PINDEFINEDFUNCTION\d+$/.test(k)).map(k => r[k]))].filter(f => f && !name.split("/").includes(f));
  function pinFunctions({name, alternates}) {
    if (!alternates?.length) return [];
    const all = [...new Set([...String(name || "").split("/"), ...alternates])].filter(Boolean);
    return [["PINDEFINEDFUNCTIONSCOUNT", all.length], ...all.map((f, i) => ["PINDEFINEDFUNCTION" + (i + 1), cleanField(f)])];
  }

  // Bidirectional binary SchLib TPin (RECORD=2, flag=1) codec.
  function readBinaryPin(bytes) {
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const fail = () => { throw Error("Invalid binary pin record."); };
    if (bytes.length < 26 || d.getInt32(0, true) !== 2) fail();
    let p = 12;
    function string() {
      if (p >= bytes.length) fail();
      const end = p + 1 + bytes[p];
      if (end > bytes.length) fail();
      const value = cp1252.decode(bytes.subarray(p + 1, end));
      p = end;
      return value;
    }
    const description = string(); // It precedes all pin geometry, after the four pin symbols.
    if (p + 13 > bytes.length) fail();
    const r = {
      RECORD: "2", OWNERPARTID: d.getInt16(5, true), OWNERPARTDISPLAYMODE: bytes[7],
      ELECTRICAL: bytes[p + 1], PINCONGLOMERATE: bytes[p + 2], PINLENGTH: d.getInt16(p + 3, true),
      "LOCATION.X": d.getInt16(p + 5, true), "LOCATION.Y": d.getInt16(p + 7, true), COLOR: d.getUint32(p + 9, true)
    };
    ["SYMBOL_INNEREDGE", "SYMBOL_OUTEREDGE", "SYMBOL_INNER", "SYMBOL_OUTER"].forEach((key, k) => { if (bytes[8 + k]) r[key] = bytes[8 + k]; });
    if (description) r.DESCRIPTION = description;
    p += 13;
    r.NAME = string();
    r.DESIGNATOR = string();
    if (p < bytes.length) {
      try {
        const swPin = string();
        if (swPin && swPin !== "0") r.SWAPIDPIN = swPin;
        if (p < bytes.length) {
          const swPart = string();
          if (parseSwapIdPart(swPart)) r.SWAPIDPART = swPart;
        }
      } catch { /* trailing optional fields */ }
    }
    return r;
  }
  function writeBinaryPin({ownerPartId, displayMode, electrical, conglomerate, lengthDxp, xDxp, yDxp, color, name, designator, swapIdPin, swapIdPart}) {
    const head = new Uint8Array(12), hdv = new DataView(head.buffer);
    hdv.setInt32(0, 2, true);
    hdv.setInt16(5, ownerPartId, true);
    head[7] = displayMode & 0xff;
    const descB = shortStringBytes("");
    const mid = new Uint8Array(13), mdv = new DataView(mid.buffer);
    mid[0] = 1; // formalType
    mid[1] = electrical & 0xff;
    mid[2] = conglomerate & 0xff;
    mdv.setInt16(3, Math.round(lengthDxp), true);
    mdv.setInt16(5, Math.round(xDxp), true);
    mdv.setInt16(7, Math.round(yDxp), true);
    mdv.setUint32(9, (color || 0) >>> 0, true);
    const empty = new Uint8Array([0]);
    return concatBytes([head, descB, mid, shortStringBytes(name), shortStringBytes(designator), shortStringBytes(swapIdPin || ""), shortStringBytes(swapIdPart || ""), empty]);
  }
  // A component's implementation list (record 44): its footprints and other models (45), each with its
  // pin-to-pad map (46, 47) and parameters (48, 41), as sch-import.js reads them. One writer for the
  // SchDoc export, the SchLib export and the SchDoc patch. `push(owner, fields)` appends a text record
  // owned by record `owner` and returns its OWNERINDEX. `footprints` lists [{name, pinMap, description}]
  // candidates, the current one first; blank and repeated names (any case) are skipped.
  function modelRecords(push, owner, def, footprints) {
    const models = (Array.isArray(def.models) ? def.models : []).filter(m => m && typeof m === "object");
    const named = new Map(), described = new Map();
    for (const fm of def.footprintModels || []) if (fm?.name && fm.description) described.set(String(fm.name).trim().toLowerCase(), fm.description);
    for (const fp of footprints) {
      const name = fp?.fullName ? fp.name : plainName(fp?.name ?? ""), lower = name.toLowerCase();
      if (!name || named.has(lower)) continue;
      const full = fp.fullName || cleanField(fp.name).trim(), description = fp.description || described.get(full.toLowerCase());
      named.set(lower, {name, pinMap: fp.pinMap || null, description: full === name ? description || name : nameFirst(full, description)});
    }
    if (!named.size && !models.length && !def.spiceModel && !def.ibisModel) return;
    const list = push(owner, [["RECORD", 44]]);
    const pinLists = map => Object.entries(map && typeof map === "object" ? map : {}).map(([k, v]) => [k, Array.isArray(v) ? v : [String(v)]]).filter(([k, v]) => k && v.length);
    const files = list => list.length ? [["DATAFILECOUNT", list.length], ...list.flatMap(([entity, kind], n) => [["MODELDATAFILEENTITY" + n, entity], ["MODELDATAFILEKIND" + n, kind]])] : [];
    function model(fields, current, pinMap, params) {
      const impl = push(list, [["RECORD", 45], ...fields, ...(current ? [["ISCURRENT", "T"]] : [])]);
      const pins = pinLists(pinMap);
      if (pins.length) {
        const maps = push(impl, [["RECORD", 46]]);
        for (const [pin, pads] of pins) push(maps, [["RECORD", 47], ["DESINTF", pin], ["DESIMPCOUNT", pads.length], ...pads.map((pad, n) => ["DESIMP" + n, String(pad)])]);
      }
      const values = Object.entries(params && typeof params === "object" ? params : {}).filter(([k, v]) => k && v != null);
      if (values.length) {
        const set = push(impl, [["RECORD", 48]]);
        for (const [k, v] of values) push(set, [["RECORD", 41], ["NAME", k], ["TEXT", encodeParamText(v)]]);
      }
    }
    [...named.values()].forEach((fp, n) => model([["DESCRIPTION", fp.description], ["MODELNAME", fp.name], ["MODELTYPE", "PCBLIB"], ...files([[fp.name, "PCBLib"]])],
      n === 0, fp.pinMap || (n ? null : def.pinMap)));
    for (const m of models) model([...(m.description ? [["DESCRIPTION", m.description]] : []), ["MODELNAME", m.name || ""], ["MODELTYPE", String(m.type || "SIM").toUpperCase()],
      ...files((Array.isArray(m.dataFiles) ? m.dataFiles : []).map(df => [df.entity || "", df.kind || ""]))], !!m.current, m.pinMap, m.parameters);
    const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k]).map(k => [k, o[k]]));
    if (def.spiceModel && !models.some(m => /^sim$/i.test(m.type || ""))) {
      const sp = typeof def.spiceModel === "object" ? def.spiceModel : {name: String(def.spiceModel)};
      model([["MODELNAME", sp.name || sp.subckt || "SPICE"], ["MODELTYPE", "SIM"], ...files(sp.file ? [[sp.file, sp.kind === "subckt" ? "CKT" : "MDL"]] : [])], true, sp.pinMap, pick(sp, ["kind", "subckt", "file", "modelText"]));
    }
    if (def.ibisModel && !models.some(m => /^si$/i.test(m.type || ""))) {
      const ib = typeof def.ibisModel === "object" ? def.ibisModel : {file: String(def.ibisModel)};
      model([["MODELNAME", ib.model || ib.component || ib.file || "IBIS"], ["MODELTYPE", "SI"], ...files(ib.file ? [[ib.file, "IBIS"]] : [])], true, ib.pinMap, pick(ib, ["file", "component", "model", "text"]));
    }
  }
  // A component's value as Waffle reads it from its parameters (`get` finds one in any case): Value,
  // else Comment, else Part Number, else the library reference. "=Name" names another parameter.
  function componentValue(get, name) {
    const fallback = () => get("Part Number") || name || "";
    const value = get("Value") || get("Comment") || fallback();
    return value.startsWith("=") ? get(globalThis.Waffle?.fieldReference?.(value)?.name ?? value.slice(1)) || fallback() : value;
  }
  // A component's parameter records (41), the inverse of componentValue: the definition's parameters,
  // then the placed part's, each name once (first spelling); empty ones too, as Altium keeps them.
  // A value that differs from the one the parameters give replaces Value (unless that names another
  // parameter) or Comment. Comment is added when missing. The field that shows the value, `shown`,
  // comes first: Comment or Value, whichever shows the value and is not one of the part's own
  // captions (item.paramShow); else Comment unless it is a caption; else none.
  function componentParameters(def, item, value) {
    const fields = [], index = new Map();
    const put = (name, text) => {
      const key = name.toUpperCase();
      if (index.has(key)) fields[index.get(key)].text = text;
      else { index.set(key, fields.length); fields.push({name, text}); }
    };
    for (const params of [def?.parameters, item?.parameters]) for (const [k, v] of Object.entries(params && typeof params === "object" ? params : {}))
      if (k && !/^designator$/i.test(k) && v != null && typeof v !== "object") put(k, String(v));
    const get = name => fields[index.get(name.toUpperCase())]?.text;
    const resolve = name => { const text = get(name); return text?.startsWith("=") ? get(globalThis.Waffle?.fieldReference?.(text)?.name ?? text.slice(1)) : text; };
    if (value != null && String(value) !== componentValue(get, def?.name)) { const v = get("Value"); put(v && !v.startsWith("=") ? "Value" : "Comment", String(value)); }
    if (!index.has("COMMENT")) put("Comment", String(value ?? "*"));
    const shown = componentValue(get, def?.name);
    const caption = name => Object.entries(item?.paramShow || {}).some(([k, on]) => on && k.toUpperCase() === name);
    const first = fields[index.get(["COMMENT", "VALUE"].find(name => index.has(name) && resolve(name) === shown && !caption(name)) ?? (caption("COMMENT") ? "" : "COMMENT"))];
    return first ? [{...first, shown: true}, ...fields.filter(f => f !== first)] : fields;
  }
  // The part a placed component shows and the PARTCOUNT it is written with (one more than its parts:
  // Altium counts part zero, the common graphics). A gate imported from a multi-part Altium
  // component keeps only its own symbol; its part number (schPaint.designatorUnit) stays the shown
  // part, so the copy prints U1B again and does not repeat U1's first part.
  function placedPart(parts, item) {
    if (parts > 1) return {part: Number.isInteger(item.unit) && item.unit > 0 ? item.unit : Number.isInteger(item.part) && item.part > 0 ? item.part : 1, partCount: parts + 1};
    const unit = item.schPaint?.designatorUnit;
    return Number.isInteger(unit) && unit > 0 ? {part: unit, partCount: Math.max(unit + 1, 3)} : {part: 1, partCount: 2};
  }
  // Two-point open strokes of a symbol by their end points (Waffle.pointKey): the candidate pin
  // leads at a pin's connection point, in shape order, found without scanning every stroke per pin.
  function pinLeads(shapes) {
    const key = globalThis.Waffle.pointKey, ends = new Map();
    shapes.forEach((s, k) => {
      if (s.kind !== "path" || s.arc || s.closed || s.fill || s.points?.length !== 2) return;
      const a = key(s.points[0]), b = key(s.points[1]);
      if (a === b) return;
      for (const end of [a, b]) { const list = ends.get(end); if (list) list.push(k); else ends.set(end, [k]); }
    });
    return p => ends.get(key(p)) || [];
  }
  // "#rrggbb" of an Altium colour (0x00BBGGRR), null when it is none, and back.
  const colorHex = v => { const n = v === "" ? NaN : Number(v); return Number.isInteger(n) && n >= 0 && n <= 0xffffff ? "#" + [n, n >> 8, n >> 16].map(c => (c & 255).toString(16).padStart(2, "0")).join("") : null; };
  // The same of a colour as Altium's project file writes it: $00BBGGRR, a number, or the name of a Delphi colour.
  const NAMED = {black: 0, maroon: 0x80, green: 0x8000, olive: 0x8080, navy: 0x800000, purple: 0x800080, teal: 0x808000, gray: 0x808080, silver: 0xc0c0c0, red: 0xff, lime: 0xff00,
    yellow: 0xffff, blue: 0xff0000, fuchsia: 0xff00ff, aqua: 0xffff00, white: 0xffffff, moneygreen: 0xc0dcc0, skyblue: 0xf0caa6, cream: 0xf0fbff, medgray: 0xa4a0a0};
  const colorText = text => { const [, hex, number, name] = /^(?:\$([0-9a-f]{1,8})|(\d+)|cl([a-z]+))$/i.exec(text.trim()) || [];
    return colorHex(hex ? parseInt(hex, 16) : number ?? NAMED[name?.toLowerCase()] ?? ""); };
  function colorRef(hex, fallback) {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    return m ? parseInt(m[1], 16) | parseInt(m[2], 16) << 8 | parseInt(m[3], 16) << 16 : fallback;
  }
  // How a schematic object is drawn (schPaint) as record fields; without a paint, Altium's own defaults.
  function lineWidthCode(w) {
    if (!Number.isFinite(w) || w <= 0) return 1;
    const pens = [0.10, 0.254, 0.508, 0.762];
    return pens.reduce((best, p, i) => Math.abs(p - w) < Math.abs(pens[best] - w) ? i : best, 1);
  }
  function justCode(paint, mirror = false) {
    const align = paint?.align || "left", col = align === "center" ? 1 : (align === "right") !== mirror ? 2 : 0;
    return (paint?.baseline === "middle" ? 3 : paint?.baseline === "top" ? 6 : 0) + col;
  }
  const textOrient = (paint, angle) => (4 - Math.round(mod((paint?.angle || 0) + (angle || 0), 360) / 90) % 4) % 4;
  const strokeFields = (paint, ink = 128) => [["LINEWIDTH", lineWidthCode(paint?.width)], ["COLOR", colorRef(paint?.ink, ink)]];
  const fillFields = s => [["AREACOLOR", colorRef(s.schPaint?.fill, 11599871)], ["ISSOLID", T(!!s.fill)]];
  // The fonts a sheet uses, numbered as its texts ask for them. The first is Altium's default.
  function fontTable() {
    const fonts = [{family: "Times New Roman", size: 2.032}], ids = new Map();
    const key = f => JSON.stringify([f.family, Math.round(f.size / 0.2032), !!f.bold, !!f.italic, !!f.underline]);
    ids.set(key(fonts[0]), 1);
    const id = paint => {
      if (!paint?.family || !(paint.size > 0)) return 1;
      const k = key(paint);
      if (!ids.has(k)) ids.set(k, fonts.push(paint));
      return ids.get(k);
    };
    // angle: that of the object the text belongs to, beside the paint's own.
    const text = (paint, ink = 8388608, angle = 0, mirror = false) => {
      const just = paint ? justCode(paint, mirror) : 0, turn = textOrient(paint, angle);
      return [["COLOR", colorRef(paint?.ink, ink)], ["FONTID", id(paint)], ...(just ? [["JUSTIFICATION", just]] : []), ...(turn ? [["ORIENTATION", turn]] : [])];
    };
    const fields = () => [["FONTIDCOUNT", fonts.length], ...fonts.flatMap((f, n) => [["SIZE" + (n + 1), Math.max(1, Math.round(f.size / 0.2032))], ["FONTNAME" + (n + 1), f.family],
      ...["bold", "italic", "underline"].filter(k => f[k]).map(k => [k.toUpperCase() + (n + 1), "T"])])];
    return {id, text, fields};
  }
  // SchLib SectionKeys: text property record |KEYCOUNT=n|LIBREF0=...|SECTIONKEY0=...|.
  function schLibSectionKeys(pairs, report) {
    const fields = [["KEYCOUNT", pairs.length]];
    pairs.forEach(([name, key], i) => { fields.push(["LIBREF" + i, name], ["SECTIONKEY" + i, key]); });
    return textBlock(record(fields, report));
  }
  // PcbLib SectionKeys: binary [u32 count][(shortStringBlock(pattern), shortStringBlock(key))...].
  function pcbLibSectionKeys(pairs) {
    const chunks = [u32Bytes(pairs.length)];
    for (const [pattern, key] of pairs) chunks.push(shortStringBlock(pattern), shortStringBlock(key));
    return concatBytes(chunks);
  }

  // ---------------------------------------------------------------- IDs & GUIDs
  function uniqueId(key) {
    const [a, b] = WaffleGeometry.fnvDjb2(String(key ?? ""));
    let s = "", x = a * 4294967296 + b;
    for (let i = 0; i < 8; i++) { s += String.fromCharCode(65 + (x % 26)); x = Math.floor(x / 26); }
    return s;
  }
  // Deterministic 36-char RFC 4122-shaped GUID ({XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}) for Delphi StringToGUID.
  function guid(key) {
    const k = String(key ?? "");
    const hex = seed => WaffleGeometry.fnv1a(k, seed).toString(16).toUpperCase().padStart(8, "0");
    const a = hex(2166136261), b = hex(2654435761), c = hex(374761393), d = hex(668265263);
    return "{" + a + "-" + b.slice(0, 4) + "-" + b.slice(4) + "-" + c.slice(0, 4) + "-" + c.slice(4) + d + "}";
  }

  // ---------------------------------------------------------------- bidirectional layer & enum tables
  const LAYER_BY_BYTE = dict({
    1: "Top", 32: "Bottom", 33: "Silk", 34: "Bottom silk", 35: "Top paste", 36: "Bottom paste",
    37: "Top mask", 38: "Bottom mask", 55: "Drill guide", 56: "Keepout", 57: "Mechanical",
    73: "Drill drawing", 74: "Multi"
  });
  const LAYER_TO_NAME = dict({
    Top: "TOP", Bottom: "BOTTOM", Silk: "TOPOVERLAY", "Bottom silk": "BOTTOMOVERLAY",
    "Top paste": "TOPPASTE", "Bottom paste": "BOTTOMPASTE", "Top mask": "TOPSOLDER", "Bottom mask": "BOTTOMSOLDER",
    "Drill guide": "DRILLGUIDE", Keepout: "KEEPOUT", "Drill drawing": "DRILLDRAWING", Multi: "MULTILAYER",
    Board: "MECHANICAL1", "Edge.Cuts": "MECHANICAL1", Mechanical: "MECHANICAL1",
    Fab: "MECHANICAL13", Assembly: "MECHANICAL13", Courtyard: "MECHANICAL15"
  });
  const LAYER_TO_BYTE = dict({
    Top: 1, Bottom: 32, Silk: 33, "Bottom silk": 34, "Top paste": 35, "Bottom paste": 36,
    "Top mask": 37, "Bottom mask": 38, "Drill guide": 55, Keepout: 56, "Drill drawing": 73, Multi: 74,
    Board: 57, "Edge.Cuts": 57, Mechanical: 57, Fab: 69, Assembly: 69, Courtyard: 71
  });
  const LAYER_FROM_NAME = dict({
    TOP: "Top", TOPLAYER: "Top", BOTTOM: "Bottom", BOTTOMLAYER: "Bottom",
    TOPOVERLAY: "Silk", BOTTOMOVERLAY: "Bottom silk", MULTILAYER: "Multi",
    KEEPOUT: "Keepout", KEEPOUTLAYER: "Keepout",
    TOPSOLDER: "Top mask", BOTTOMSOLDER: "Bottom mask", TOPPASTE: "Top paste", BOTTOMPASTE: "Bottom paste",
    DRILLGUIDE: "Drill guide", DRILLDRAWING: "Drill drawing", MECHANICAL1: "Mechanical"
  });
  // Altium V7 extended layer IDs (verified across pcb-import.js, pcb-patch.js, and real binary files).
  const V7_LAYER_BY_BYTE = dict({
    1: 0x01000001, 32: 0x0100ffff, 33: 0x01030006, 34: 0x01030007,
    35: 0x01030008, 36: 0x01030009, 37: 0x0103000a, 38: 0x0103000b,
    55: 0x0103000c, 56: 0x0103000d, 73: 0x0103000e, 74: 0x0103000f
  });
  // An object's own solder and paste mask expansions, under the property names Altium writes.
  function expansionFields(o) {
    return [["maskExpansion", "SOLDERMASK"], ["pasteExpansion", "PASTEMASK"]].flatMap(([field, key]) => Number.isFinite(o[field]) ?
      [[key + "EXPANSIONMODE", "Manual"], [key + "EXPANSION_MANUAL", mil(o[field])]] : []);
  }

  // The drawn edge of a filled shape (artworkInk, strokeOutline) as open lines and arcs of its width: a fill or a
  // region of Altium's has no edge of its own. boardShape: WaffleBoardShape, which knows the arcs of a region.
  function edgeStrokes(s, boardShape) {
    if (!s.fill || s.cutout || !s.strokeOutline || !(s.width > 0) || !(s.points?.length >= 3)) return [];
    const {fill, fillRect, strokeOutline, regionShape, arc, ...edge} = s, contour = boardShape?.regionOf?.(s)?.contour;
    if (!contour?.some(e => e.kind === "arc")) return [{...edge, closed: true}];
    return contour.map(e => e.kind === "arc" ? {...edge, closed: false, arc: e, points: [globalThis.Waffle.arcPoint(e, e.start), globalThis.Waffle.arcPoint(e, e.end)]} :
      {...edge, closed: false, points: [e.a, e.b]});
  }

  // MODEL.3D.ROTZ of a 3D body turned by `turn` degrees in the board plane. Altium keeps that turn here and leaves
  // MODEL.2D.ROTATION at 0. The model of a body on the bottom is turned over, so there it runs the other way. The
  // outline of an extruded body is drawn already turned.
  function bodyRotZ(extruded, side, turn, rotZ) {
    turn = mod(turn, 360);
    return extruded || !turn ? rotZ : mod(Math.round((rotZ + (side === "Bottom" ? -turn : turn)) * 1e6) / 1e6, 360);
  }

  // A layer code from pcbLayerToByte: the layer byte, with the number of a mechanical layer above 16 over it.
  function v7LayerId(layerByte) {
    if (layerByte > 255) return 0x01020000 + (layerByte >> 8);
    if (V7_LAYER_BY_BYTE[layerByte]) return V7_LAYER_BY_BYTE[layerByte];
    if (layerByte >= 2 && layerByte <= 31) return 0x01000000 + layerByte;
    if (layerByte >= 39 && layerByte <= 54) return 0x01010001 + (layerByte - 39);
    if (layerByte >= 57 && layerByte <= 72) return 0x01020001 + (layerByte - 57);
    return 0;
  }

  // ---------------------------------------------------------------- binary PCB primitive records
  // One encoder per Arcs6, Pads6, Vias6, Tracks6, Texts6, Fills6 and Regions6 record, shared by the
  // PcbLib writer and the PcbDoc patch, in the layout Altium Designer writes: on 39 real PcbDoc and
  // PcbLib files the geometry blocks are track 45 or 49 bytes, arc 56 or 60, fill 46 or 50, via 209 to
  // 613, text 230 to 252, pad 120 with 0, 596, 628 or 651 bytes of details, each with its V7 layer id.
  // `u(mm, positive)` gives internal units: the PcbDoc patch rejects a value it cannot write, the
  // library clamps (ticks). `head` fills the shared header: owner, net, polygon, lock, keep-out, tenting.
  const NO_INDEX = 0xffff;
  function typedRecord(type, ...blocks) {
    return concatBytes([new Uint8Array([type]), ...blocks.map(b => binaryFrame(b, 0))]);
  }
  function primitiveHeader(buf, layerByte, {net = NO_INDEX, poly = NO_INDEX, owner = NO_INDEX, locked = false, keepout = false, tentTop = false, tentBottom = false, testTop = false, testBottom = false} = {}) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    buf[0] = layerByte & 0xff;
    // Flags: bit 2 unlocked, bits 5 and 6 tented top and bottom, bit 7 top test point.
    buf[1] = (locked ? 0 : 4) | (tentTop ? 32 : 0) | (tentBottom ? 64 : 0) | (testTop ? 0x80 : 0);
    buf[2] = (keepout ? 2 : 0) | (testBottom ? 1 : 0);
    dv.setUint16(3, net, true);
    dv.setUint16(5, poly, true);
    dv.setUint16(7, owner, true);
    dv.setUint16(9, NO_INDEX, true);
    dv.setUint16(11, NO_INDEX, true);
    return dv;
  }
  const setV7 = (dv, at, layerByte) => {
    const v7 = v7LayerId(layerByte);
    if (v7) dv.setUint32(at, v7, true);
  };
  const keepMask = head => head.keepout && head.keepoutRestrictions != null ? head.keepoutRestrictions & 0xff : null;
  function trackRecord(a, b, layerByte, width, head = {}, u = ticks) {
    const geom = new Uint8Array(49), dv = primitiveHeader(geom, layerByte, head), mask = keepMask(head);
    dv.setInt32(13, u(a[0]), true);
    dv.setInt32(17, u(-a[1]), true);
    dv.setInt32(21, u(b[0]), true);
    dv.setInt32(25, u(-b[1]), true);
    dv.setInt32(29, Math.max(width > 0 ? 1 : 0, u(width)), true);
    setV7(dv, 41, layerByte);
    if (mask != null) geom[45] = mask;
    return typedRecord(4, geom);
  }
  function arcRecord(c, r, startDeg, endDeg, layerByte, width, head = {}, u = ticks) {
    const mask = keepMask(head), geom = new Uint8Array(mask != null ? 60 : 56), dv = primitiveHeader(geom, layerByte, head);
    dv.setInt32(13, u(c[0]), true);
    dv.setInt32(17, u(-c[1]), true);
    dv.setInt32(21, Math.max(1, u(r)), true);
    dv.setFloat64(25, startDeg, true);
    dv.setFloat64(33, endDeg, true);
    dv.setInt32(41, Math.max(width > 0 ? 1 : 0, u(width)), true);
    setV7(dv, 52, layerByte);
    if (mask != null) geom[56] = mask;
    return typedRecord(1, geom);
  }
  function fillRecord(x1, y1, x2, y2, angleDeg, layerByte, head = {}, u = ticks) {
    const geom = new Uint8Array(50), dv = primitiveHeader(geom, layerByte, head), mask = keepMask(head);
    dv.setInt32(13, u(x1), true);
    dv.setInt32(17, u(-y1), true);
    dv.setInt32(21, u(x2), true);
    dv.setInt32(25, u(-y2), true);
    dv.setFloat64(29, mod(-(angleDeg || 0), 360), true);
    setV7(dv, 42, layerByte);
    if (mask != null) geom[46] = mask;
    return typedRecord(6, geom);
  }
  const testHead = o => ({tentTop: !!o.tent?.top, tentBottom: !!o.tent?.bottom, testTop: !!o.fabTestpoint && o.fabTestpoint !== "Bottom", testBottom: !!o.fabTestpoint && o.fabTestpoint !== "Top"});
  // A via: geom[74] is the stack mode (0 one diameter, 2 a diameter for each layer, as Altium's boards have it), with the
  // diameters of Top, Mid 1 to 30 and Bottom from 75. 0 is a layer without a land.
  function viaRecord(o, pos, head = {}, u = ticks) {
    const geom = new Uint8Array(316), dv = primitiveHeader(geom, 74, {...head, ...testHead(o)});
    const dia = u(o.diameter, true), drill = u(o.drill, true);
    dv.setInt32(13, u(pos[0]), true);
    dv.setInt32(17, u(-pos[1]), true);
    dv.setInt32(21, dia, true);
    dv.setInt32(25, drill, true);
    geom[29] = pcbLayerToByte(o.fromLayer || "Top") || 1;
    geom[30] = pcbLayerToByte(o.toLayer || "Bottom") || 32;
    if (Number.isFinite(o.maskExpansion)) {
      dv.setInt32(54, u(o.maskExpansion), true);
      geom[66] = 2;
    }
    const first = o.fromLayer || "Top", last = o.toLayer || "Bottom", stacked = (o.stackMode === "tmb" || o.stackMode === "full") && o.padStack;
    if (stacked) geom[74] = 2;
    for (let i = 0; i < 32; i++) {
      const key = i === 0 ? "Top" : i === 31 ? "Bottom" : "Inner " + i;
      const land = stacked?.[o.stackMode === "full" ? key : key === first ? "Top" : key === last ? "Bottom" : "Mid"]?.diameter;
      dv.setInt32(75 + i * 4, land >= 0 ? u(land) : dia, true);
    }
    return typedRecord(3, geom);
  }
  // Rounded-rectangle corner as Altium's percentage of the short side's half, which binary files hold as a whole number.
  const cornerPercent = (pad, row) => globalThis.Waffle.padCornerRatio(Number.isFinite(row?.roundrectRadiusRatio) ? row : pad) * 200;
  const padCornerPercent = (pad, row) => Math.min(100, Math.max(0, Math.round(cornerPercent(pad, row))));
  const wholeCornerPercent = (pad, row) => Math.abs(cornerPercent(pad, row) - padCornerPercent(pad, row)) < .005;
  // A line or arc of a footprint keeps its openings in a stream of its own, which neither writer makes; a filled shape has them in its record.
  const OPENING_NOTE = "Mask and paste openings of single lines and arcs in a footprint are not written.";
  const ownOpening = s => s.kind !== "text" && !s.fill && !s.cutout && (Number.isFinite(s.maskExpansion) || Number.isFinite(s.pasteExpansion));
  const CORNER_NOTE = "Rounded pad corners are written as a whole percent, as Altium keeps them.";
  const isRoundRectShape = shape => PAD_SHAPE_TO_BYTE[String(shape || "round").toLowerCase()] === 9;
  // Pads6 legacy shape byte (geom 49 to 51: 1 round, 2 rect, 3 octagonal); a rounded rectangle is
  // round there, with its shape and corner in the details block (532 + layer, 564 + layer).
  const legacyPadShape = shape => {
    const b = PAD_SHAPE_TO_BYTE[String(shape || "round").toLowerCase()] || 2;
    return b === 9 ? 1 : b;
  };
  // A pad from its Top, Mid and Bottom rows ({w, h, shape, roundrectRadiusRatio}, and x and y for a land off its hole); `tmb` sets Top-Middle-Bottom mode.
  function padRecord(o, {top, mid = top, bottom = top, tmb = false}, layerByte, head = {}, u = ticks) {
    const drill = o.drill > 0 ? o.drill : 0, geom = new Uint8Array(120), dv = primitiveHeader(geom, layerByte, {...head, ...testHead(o)});
    dv.setInt32(13, u(o.x), true);
    dv.setInt32(17, u(-o.y), true);
    dv.setInt32(21, u(top.w), true);
    dv.setInt32(25, u(top.h), true);
    dv.setInt32(29, u(mid.w), true);
    dv.setInt32(33, u(mid.h), true);
    dv.setInt32(37, u(bottom.w), true);
    dv.setInt32(41, u(bottom.h), true);
    dv.setInt32(45, u(drill), true);
    geom[49] = legacyPadShape(top.shape);
    geom[50] = legacyPadShape(mid.shape);
    geom[51] = legacyPadShape(bottom.shape);
    dv.setFloat64(52, mod(-(o.angle || 0), 360), true);
    geom[60] = o.plated === false ? 0 : 1;
    geom[62] = tmb ? 1 : 0;
    if (Number.isFinite(o.pasteExpansion) && !drill) {
      dv.setInt32(86, u(o.pasteExpansion), true);
      geom[101] = 2;
    }
    if (Number.isFinite(o.maskExpansion)) {
      dv.setInt32(90, u(o.maskExpansion), true);
      geom[102] = 2;
    }
    setV7(dv, 114, layerByte);
    const slot = drill > 0 && Number.isFinite(o.slotLength) && o.slotLength > drill, rounded = [top, mid, bottom].some(r => isRoundRectShape(r.shape));
    // Offsets are in the pad's own turned axes, for each of the 32 signal layers.
    const offset = r => {
      const [x, y] = Number.isFinite(r.x) && Number.isFinite(r.y) ? globalThis.Waffle.rotate([r.x - o.x, r.y - o.y], -(o.angle || 0)) : [0, 0];
      return [u(x), u(-y)];
    }, offsets = [offset(top), ...Array(30).fill(offset(mid)), offset(bottom)], shifted = offsets.some(q => q[0] || q[1]);
    let details = new Uint8Array(0);
    if (slot || rounded || shifted) {
      details = new Uint8Array(596);
      const ddv = new DataView(details.buffer);
      if (slot) {
        details[262] = 2;
        ddv.setInt32(263, u(o.slotLength, true), true);
        ddv.setFloat64(267, mod(-(o.slotAngle || 0), 360), true);
      }
      const corner = (k, row) => {
        if (isRoundRectShape(row.shape)) {
          details[532 + k] = 9;
          details[564 + k] = padCornerPercent(o, row);
        }
      };
      offsets.forEach(([x, y], k) => { ddv.setInt32(275 + 4 * k, x, true); ddv.setInt32(403 + 4 * k, y, true); });
      corner(0, top);
      for (let k = 1; k <= 30; k++) corner(k, mid);
      corner(31, bottom);
    }
    // Blocks 1 to 3 are short strings ("", "|&|0", "").
    const none = shortStringBytes("");
    return typedRecord(2, shortStringBytes(o.number ?? ""), none, shortStringBytes("|&|0"), none, geom, details);
  }
  const TEXT_JUSTIFICATIONS = ["top-left", "middle-left", "bottom-left", "top-center", "center", "bottom-center", "top-right", "middle-right", "bottom-right"];
  // How Altium holds a text: `code` is its justification about [o.x, o.y] (1 to 9, 0 for none) and `at` the lower-left
  // point where its writing starts. `box` is the source's own text box while it still belongs to this text, `ink` the
  // width and height of a justified text laid out here. lettering: WafflePCBText, which lays a text out.
  function textPlacement(o, bottom, lettering, shown = o.text) {
    const mirrored = o.mirrored ?? bottom, saved = o.sourceTextBox;
    const justify = o.justify || (o.align === "center" ? "bottom-center" : o.align === "right" ? "bottom-right" : undefined);
    const style = saved && (o.font === "truetype" ? saved.font !== "stroke" && saved.family === (o.family || "Arial") && !!saved.bold === !!o.bold && !!saved.italic === !!o.italic :
      saved.font === "stroke" && saved.strokeFont === (o.strokeFont || "default") && saved.strokeWidth === (o.width || 0));
    const box = style && saved.text === shown && saved.size === (o.size > 0 ? o.size : 1) ? saved : null, code = TEXT_JUSTIFICATIONS.indexOf(justify) + 1;
    let offset = null, ink = null;
    if (code && box?.sourceJustify === justify && Array.isArray(box.writingOffset) && box.writingOffset.length === 2 && box.writingOffset.every(Number.isFinite)) offset = box.writingOffset;
    else if (code && lettering) {
      // Changed lettering and earlier projects have no matching saved pen offset.
      // Align their actual ink to the same box in the native lower-left writing frame.
      const item = {...o, text: shown, mirrored: false, justify}, placed = lettering.layoutItem(item).box;
      const writing = lettering.layoutItem({...item, justify: "bottom-left", sourceTextBox: saved ? {...saved, mode: "baseline"} : undefined}).box;
      if (placed && writing) {
        offset = [placed[0] - writing[0], placed[1] - writing[1]];
        ink = {width: placed[2] - placed[0], height: placed[3] - placed[1]};
      }
    }
    const v = offset ? globalThis.Waffle.rotate([mirrored ? -offset[0] : offset[0], offset[1]], o.angle || 0) : [0, 0];
    return {mirrored, code, box, ink, at: [o.x + v[0], o.y + v[1]]};
  }
  // A text; `role` "designator" or "comment" marks a component's own strings.
  function textRecord(o, layerByte, wideIdx, role = null, head = {}, u = ticks, lettering = undefined) {
    const size = o.size > 0 ? o.size : 1, width = o.width > 0 ? o.width : Math.min(.25, size / 8);
    const ttf = o.font === "truetype", angle = o.angle || 0;
    const {mirrored, code, box, ink, at: [bx, by]} = textPlacement(o, /^Bottom/.test(LAYER_BY_BYTE[layerByte]), lettering);
    const geom = new Uint8Array(252), dv = primitiveHeader(geom, layerByte, head);
    if (code) {
      geom[132] = code;
      geom[240] = 1;
      dv.setInt32(244, u(o.x), true);
      dv.setInt32(248, u(-o.y), true);
    }
    dv.setInt32(13, u(bx), true);
    dv.setInt32(17, u(-by), true);
    dv.setInt32(21, u(size), true);
    dv.setUint16(25, o.strokeFont === "sans" ? 2 : o.strokeFont === "serif" ? 3 : 1, true);
    dv.setFloat64(27, mod(-angle, 360), true);
    geom[35] = mirrored ? 1 : 0;
    dv.setInt32(36, u(width), true);
    geom[40] = role === "comment" ? 1 : 0;
    geom[41] = role === "designator" ? 1 : 0;
    if (ttf) {
      geom[43] = 1;
      geom[44] = o.bold ? 1 : 0;
      geom[45] = o.italic ? 1 : 0;
      const family = String(o.family || "Arial").slice(0, 31);
      for (let i = 0; i < family.length; i++) dv.setUint16(46 + i * 2, family.charCodeAt(i), true);
      if (o.inverted) {
        geom[110] = 1;
        if (Number.isFinite(o.margin)) dv.setInt32(111, u(o.margin), true);
      }
    }
    dv.setUint32(115, wideIdx >>> 0, true);
    const extent = box || ink;
    if (extent && extent.width > 0 && extent.height > 0) {
      const pen = ttf ? 0 : (box ? o.width || 0 : width);
      dv.setInt32(124, u(extent.width + pen), true);
      dv.setInt32(128, u(extent.height + pen), true);
      if (box?.mode === "frame") {
        geom[230] = 1;
        if (box.margin > 0) {
          geom[231] = 1;
          dv.setInt32(133, u(box.margin), true);
        }
      }
    }
    setV7(dv, 226, layerByte);
    return typedRecord(5, geom, shortStringBytes(o.text ?? ""));
  }
  // An arc's first vertex. An adjacent line retains the shared source vertex. Rounding the center
  // and radius separately can put its computed location one native tick away.
  function arcStart(edges, k) {
    const edge = edges[k], previous = edges[(k + edges.length - 1) % edges.length];
    const point = globalThis.Waffle.arcPoint(edge, edge.start), end = previous.kind === "line" && previous.b;
    return end && Math.max(Math.abs(end[0] - point[0]), Math.abs(end[1] - point[1])) <= 2 * MIL / 10000 ? end : point;
  }
  // The edges of a contour in text fields; X and Y write a coordinate.
  function contourFields(segments, X, Y, vertices = null) {
    return segments.flatMap((g, k) => {
      const arc = g.kind === "arc", p = vertices?.[k] || (arc ? arcStart(segments, k) : g.a);
      return [["KIND" + k, arc ? 1 : 0], ["VX" + k, X(p[0])], ["VY" + k, Y(p[1])],
        ["CX" + k, arc ? X(g.c[0]) : "0mil"], ["CY" + k, arc ? Y(g.c[1]) : "0mil"],
        ["SA" + k, arc ? g.ccw ? g.start : g.end : 0], ["EA" + k, arc ? g.ccw ? g.end : g.start : 0], ["R" + k, arc ? mil(g.r) : "0mil"]];
    });
  }
  // A region (11) or 3D body (12): the header, its properties, then the rings as pairs of doubles. An
  // extended (shape-based) record stores the outer contour as 37-byte edges that may be arcs.
  function contourRecord(type, layerByte, rings, contourSegs, propsStr, extended, head = {}, u = ticks) {
    const clean = rings.map(r => r.length > 3 && Math.hypot(r[0][0] - r.at(-1)[0], r[0][1] - r.at(-1)[1]) < 1e-8 ? r.slice(0, -1) : r).filter(r => r.length >= 3);
    if (!clean.length) return null;
    const props = concatBytes([encodeCp1252(propsStr, true), new Uint8Array([0])]), header = new Uint8Array(22);
    const hdv = primitiveHeader(header, layerByte, head);
    hdv.setUint16(14, Math.max(0, clean.length - 1), true);
    hdv.setUint32(18, props.length, true);
    const chunks = [header, props];
    if (extended) {
      const segs = contourSegs?.length ? contourSegs : clean[0].map((a, i) => ({kind: "line", a, b: clean[0][(i + 1) % clean[0].length]}));
      const buf = new Uint8Array(4 + 37 * (segs.length + 1)), bv = new DataView(buf.buffer);
      bv.setUint32(0, segs.length, true);
      const startOf = seg => seg.kind === "arc" ? globalThis.Waffle.arcPoint(seg, seg.start) : seg.a;
      segs.forEach((seg, i) => {
        const at = 4 + 37 * i, p = startOf(seg);
        bv.setInt32(at + 1, u(p[0]), true);
        bv.setInt32(at + 5, u(-p[1]), true);
        if (seg.kind !== "arc") return;
        buf[at] = 1;
        bv.setInt32(at + 9, u(seg.c[0]), true);
        bv.setInt32(at + 13, u(-seg.c[1]), true);
        bv.setInt32(at + 17, Math.max(1, u(seg.r)), true);
        bv.setFloat64(at + 21, mod(seg.ccw ? seg.start : seg.end, 360), true);
        bv.setFloat64(at + 29, mod(seg.ccw ? seg.end : seg.start, 360), true);
      });
      const first = startOf(segs[0]), close = 4 + 37 * segs.length;
      bv.setInt32(close + 1, u(first[0]), true);
      bv.setInt32(close + 5, u(-first[1]), true);
      chunks.push(buf);
    }
    for (const ring of clean.slice(extended ? 1 : 0)) {
      const rb = new Uint8Array(4 + 16 * ring.length), rdv = new DataView(rb.buffer);
      rdv.setUint32(0, ring.length, true);
      ring.forEach(([x, y], k) => {
        rdv.setFloat64(4 + 16 * k, x / TICK, true);
        rdv.setFloat64(4 + 16 * k + 8, -y / TICK, true);
      });
      chunks.push(rb);
    }
    return typedRecord(type, concatBytes(chunks));
  }

  function pcbLayerFromAltium(n) {
    if ((typeof n === "number" && Number.isInteger(n)) || (typeof n === "string" && /^\d+$/.test(n))) {
      const k = Number(n);
      return LAYER_BY_BYTE[k] || (k > 1 && k < 32 ? "Inner " + (k - 1) : k > 57 && k <= 72 ? "Mechanical " + (k - 56) : "Layer " + k);
    }
    const s = String(n || "").trim().toUpperCase().replace(/[ _-]/g, "");
    if (LAYER_FROM_NAME[s]) return LAYER_FROM_NAME[s];
    if (/^MID(?:LAYER)?([1-9]|[1-9]\d|1[01]\d|12[0-6])$/.test(s)) return "Inner " + /\d+/.exec(s)[0];
    if (/^MECHANICAL([2-9]|1[0-6])$/.test(s)) return "Mechanical " + /\d+/.exec(s)[0];
    return n || "Unknown";
  }
  // The number of a mechanical layer above 16, else 0. Altium sets no limit to them; its layer ID counts them in 16 bits,
  // whose upper half names other layers (the coverlays). Waffle's own key is "Mechanical 20"; an Altium import keeps
  // MECHANICAL20. The one-byte layer ends at Mechanical 16, so Altium writes such an object there and names its
  // own layer beside it: LAYER_V7 in a text record, the V7 layer ID in a binary one.
  function highMechanical(l) {
    const m = /^(?:Mechanical |MECHANICAL)([1-9]\d{1,4})$/.exec(l || ""), n = m ? Number(m[1]) : 0;
    return n > 16 && n <= 32767 ? n : 0;
  }
  function pcbLayerToName(l) {
    if (LAYER_TO_NAME[l]) return LAYER_TO_NAME[l];
    if (/^Inner ([1-9]|[12]\d|30)$/.test(l || "")) return "MID" + l.slice(6);
    if (/^Mechanical ([2-9]|1[0-6])$/.test(l || "")) return "MECHANICAL" + l.slice(11);
    if (highMechanical(l)) return "MECHANICAL" + highMechanical(l);
    if (/^PLANE([1-9]|1[0-6])$/i.test(l || "")) return String(l).toUpperCase();
    return null;
  }
  function pcbLayerToByte(l) {
    if (LAYER_TO_BYTE[l]) return LAYER_TO_BYTE[l];
    if (/^Inner ([1-9]|[12]\d|30)$/.test(l || "")) return 1 + Number(l.slice(6));
    if (/^Mechanical ([2-9]|1[0-6])$/.test(l || "")) return 56 + Number(l.slice(11));
    if (highMechanical(l)) return 72 | highMechanical(l) << 8;
    if (/^PLANE([1-9]|1[0-6])$/i.test(l || "")) return 38 + Number(String(l).slice(5));
    return 0;
  }
  // Copper byte code (1 Top, 2..31 Inner 1..30, 32 Bottom) used by pcb-patch.js.
  function pcbCopperCode(l) {
    if (l === "Top") return 1;
    if (l === "Bottom") return 32;
    const m = /^Inner ([1-9]|[12]\d|30)$/.exec(l || "");
    return m ? Number(m[1]) + 1 : null;
  }
  // 0-based Altium full-stack copper array index (0 Top, 1..30 Mid 1..30, 31 Bottom; -1 for >30 or Planes).
  function pcbCopperStackIndex(key, planes) {
    if (planes?.has?.(key)) return -1;
    if (key === "Top") return 0;
    if (key === "Bottom") return 31;
    const m = /^Inner ([1-9]|[12]\d|30)$/.exec(key || "");
    return m ? Number(m[1]) : -1;
  }

  const PAD_SHAPE_TO_NAME = dict({round: "ROUND", circle: "ROUND", oval: "ROUND", ellipse: "ROUND", rect: "RECTANGLE", rectangle: "RECTANGLE", octagon: "OCTAGONAL", octagonal: "OCTAGONAL", rounded: "ROUNDEDRECTANGLE", roundrect: "ROUNDEDRECTANGLE", roundedrect: "ROUNDEDRECTANGLE", roundedrectangle: "ROUNDEDRECTANGLE"});
  const PAD_SHAPE_TO_BYTE = dict({round: 1, circle: 1, oval: 1, ellipse: 1, rect: 2, rectangle: 2, octagon: 3, octagonal: 3, rounded: 9, roundrect: 9, roundedrect: 9, roundedrectangle: 9});
  function padShapeFromAltium(value) {
    const s = String(value || "").toUpperCase();
    return /^(1|ROUND|CIRCULAR|CIRCLE|OVAL)$/.test(s) ? "round"
      : /^(3|OCTAGON|OCTAGONAL)$/.test(s) ? "octagon"
      : /^(9|ROUNDEDRECTANGLE|ROUNDRECT)$/.test(s) ? "roundrect" : "rect";
  }

  // Altium pin electrical types: 0 Input, 1 I/O, 2 Output, 3 Open Collector, 4 Passive, 5 HiZ, 6 Open Emitter, 7 Power.
  const PIN_ELECTRICAL_MAP = dict({
    input: 0, in: 0,
    io: 1, "i/o": 1, bidirectional: 1, bidi: 1, bidir: 1,
    output: 2, out: 2,
    "open collector": 3, opencollector: 3, oc: 3, "open drain": 3, opendrain: 3,
    passive: 4, unspecified: 4,
    hiz: 5, "hi-z": 5, tristate: 5, "tri-state": 5,
    "open emitter": 6, openemitter: 6, oe: 6, "open source": 6, opensource: 6,
    power: 7, pwr: 7, supply: 7
  });
  function pinElectricalCode(v) {
    if (typeof v === "number" && Number.isFinite(v)) return Math.min(7, Math.max(0, Math.round(v)));
    if (typeof v === "string") {
      const s = v.trim();
      if (/^\d+$/.test(s)) return Math.min(7, Math.max(0, Number(s)));
      const mapped = PIN_ELECTRICAL_MAP[s.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return 4;
  }

  const COMPONENT_KIND_TO_CODE = dict({mechanical: 1, graphical: 2, netTie: 3, netTieNoBom: 4, standardNoBom: 5, jumper: 6});
  const COMPONENT_KIND_FROM_CODE = Object.freeze([null, "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"]);
  // The part of a library that a placed component names as its source, as one key; null when it names none.
  const libraryPart = (library, part) => library && part ? (String(library).split(/[\\/]/).pop() + "\n" + part).toLowerCase() : null;
  // The kind of a component of a board, sheet or library, null for a standard one. Kinds from Standard (No BOM) on have a
  // field of their own, for programs that do not know them.
  const componentKind = r => COMPONENT_KIND_FROM_CODE[Number(r.COMPONENTKINDVERSION3 ?? r.COMPONENTKINDVERSION2 ?? r.COMPONENTKIND)] || null;
  // tie: a net tie by its symbol or footprint, also where no kind says so.
  function componentKindFields(kind, tie = false) {
    const code = COMPONENT_KIND_TO_CODE[kind] || (tie ? COMPONENT_KIND_TO_CODE.netTie : 0);
    return !code ? [] : code < 5 ? [["COMPONENTKIND", code]] : [["COMPONENTKIND", 0], [code === 5 ? "COMPONENTKINDVERSION2" : "COMPONENTKINDVERSION3", code]];
  }
  const DIM_UNIT_TO_ALTIUM = dict({mm: "Millimeters", mil: "Mils", in: "Inches", auto: "Automatic"});
  const DIM_UNIT_FROM_ALTIUM = dict({millimeters: "mm", mils: "mil", inches: "in", automatic: "auto"});

  // Safe anchor pad size for custom-polygon pads: inscribed inside poly around (0,0) when the
  // origin lies strictly inside the polygon; otherwise uses drill (if TH) or 0 so no copper
  // island floats outside the custom polygon outline.
  function inscribedPadSize(poly, w, h, drill) {
    let inside = false, minDist = Infinity;
    const {crosses} = WaffleGeometry;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [x1, y1] = poly[j], [x2, y2] = poly[i];
      if (crosses(0, 0, x1, y1, x2, y2)) inside = !inside;
      const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, (-x1 * dx - y1 * dy) / l2)) : 0;
      minDist = Math.min(minDist, Math.hypot(x1 + t * dx, y1 + t * dy));
    }
    const cap = Math.min(w, h);
    if (drill > 0) return Math.min(cap, Math.max(drill, inside && Number.isFinite(minDist) ? Math.min(cap, minDist * 1.9) : drill));
    return inside && Number.isFinite(minDist) && minDist > 1e-6 ? Math.min(cap, minDist * 1.9) : 0;
  }

  // Extract STEP text/bytes from a Waffle native model3d reference across Format 1 inline,
  // Format 1.4 hoisted project.blobs, LibraryStore, and Format 2 model/zlib blobs.
  function resolveStepModel(m3, project) {
    if (!m3 || typeof m3 !== "object") return null;
    const textData = typeof m3.stepText === "string" ? m3.stepText :
      typeof m3.sha256 === "string" && project?.blobs && Object.hasOwn(project.blobs, m3.sha256) && typeof project.blobs[m3.sha256]?.stepText === "string" ? project.blobs[m3.sha256].stepText :
      null;
    if (textData != null) {
      const rawBytes = utf8Enc.encode(textData);
      return {text: textData, rawBytes, zlib: null, key: textData};
    }
    const zlib = m3.zlib || (typeof m3.model === "object" ? m3.model?.zlib : null) || null;
    if (zlib) {
      try {
        const rawBytes = globalThis.WaffleZip?.stepBytes?.({zlib}) || null;
        const text = rawBytes ? utf8.decode(rawBytes) : null;
        return {text, rawBytes, zlib, key: zlib};
      } catch (e) {
        return {text: null, rawBytes: null, zlib: null, key: null, corrupt: true, error: e?.message || String(e)};
      }
    }
    if (m3.file) return {text: null, rawBytes: null, zlib: null, key: null};
    return null;
  }

  const MODEL_TEXT_PREFIX = "waffle-b64:";
  const B64_ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function bytesToB64(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const n = (a << 16) | (b << 8) | c;
      out += B64_ABC[(n >>> 18) & 63] + B64_ABC[(n >>> 12) & 63]
        + (i + 1 < bytes.length ? B64_ABC[(n >>> 6) & 63] : "=")
        + (i + 2 < bytes.length ? B64_ABC[n & 63] : "=");
    }
    return out;
  }
  function b64ToBytes(str) {
    const clean = str.replace(/[^A-Za-z0-9+/=]/g, "");
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
      const c0 = B64_ABC.indexOf(clean[i]), c1 = B64_ABC.indexOf(clean[i + 1]);
      const c2 = clean[i + 2] === "=" ? -1 : B64_ABC.indexOf(clean[i + 2]);
      const c3 = clean[i + 3] === "=" ? -1 : B64_ABC.indexOf(clean[i + 3]);
      if (c0 < 0 || c1 < 0) return null;
      out.push((c0 << 2) | (c1 >>> 4));
      if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >>> 2));
      if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
    }
    return new Uint8Array(out);
  }
  function encodeParamText(value) {
    const s = String(value ?? "");
    if (!/[\r\n|]/.test(s) && !s.startsWith(MODEL_TEXT_PREFIX)) return s;
    return MODEL_TEXT_PREFIX + bytesToB64(utf8Enc.encode(s));
  }
  function decodeParamText(value) {
    const s = String(value ?? "");
    if (!s.startsWith(MODEL_TEXT_PREFIX)) return s;
    const bytes = b64ToBytes(s.slice(MODEL_TEXT_PREFIX.length));
    return bytes ? utf8.decode(bytes) : s;
  }

  return Object.freeze({
    MIL, DXP, TICK, TICK_SQ, TICK_GRID,
    isCp1252Char, decodeCp1252, encodeCp1252, decodeUtf8Field, pcbRecord, plainText, plainName, numberedName, nameFirst, fullName,
    mod, n4, tickMM, ticks, roundEven, mil, T, TRUE, dxp, dxpTicks, delphiFloat,
    frame, properties, propertyRecord, asciiPropertyRecord, decodeAsciiUtf8Line, textLine,
    cleanField, record, encodeWideText, decodeWideText, wideStringRows, wideStrings, encodeParamText, decodeParamText,
    concatBytes, u32Bytes, binaryFrame, textBlock, shortStringBytes, shortStringBlock, readShortString,
    schLibSectionKeys, pcbLibSectionKeys, parseSwapIdPart, formatSwapIdPart, pinAlternates, pinFunctions, readBinaryPin, writeBinaryPin, modelRecords, readOptions, componentValue, componentParameters, placedPart, pinLeads, colorHex, colorText, colorRef, lineWidthCode, justCode, textOrient, strokeFields, fillFields, fontTable,
    uniqueId, guid,
    pcbLayerFromAltium, highMechanical, pcbLayerToName, pcbLayerToByte, pcbCopperCode, pcbCopperStackIndex,
    V7_LAYER_BY_BYTE, v7LayerId,
    PAD_SHAPE_TO_NAME, PAD_SHAPE_TO_BYTE, padShapeFromAltium,
    pinElectricalCode, componentKind, libraryPart, componentKindFields,
    DIM_UNIT_TO_ALTIUM, DIM_UNIT_FROM_ALTIUM,
    inscribedPadSize, resolveStepModel, expansionFields, edgeStrokes, bodyRotZ,
    typedRecord, trackRecord, arcRecord, fillRecord, viaRecord, padRecord, cornerPercent, padCornerPercent, wholeCornerPercent, CORNER_NOTE, OPENING_NOTE, ownOpening, legacyPadShape, isRoundRectShape, textPlacement, textRecord, contourRecord, contourFields, arcStart
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAltiumRecords;
