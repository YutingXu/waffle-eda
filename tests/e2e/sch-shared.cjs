"use strict";
// Helpers shared by the schematic census modules (census-altium-sch.cjs, census-kicad-sch.cjs),
// the schematic oracle (sch-oracle.cjs) and the edit flow's schematic mutations (edit-flow.cjs).
//
// No app/ code. Altium text decoding comes from altium-oracle.cjs.

const O = require("./altium-oracle.cjs");

// ------------------------------------------------------------------ Altium SchDoc records

const u8s = b => (b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
const isCfb = b => b.length >= 8 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
const latin1 = b => { let s = ""; for (const c of b) s += String.fromCharCode(c); return s; };

// One SchDoc stream: [u32 header: 24-bit length, 8-bit flag][payload] repeated. Flag 0 is a
// |KEY=VALUE| text record, flag 1 a binary record (a pin). A frame that runs past the end of the
// stream is returned as `truncated` instead of being dropped without a word.
function altiumFrames(stream) {
  const bytes = u8s(stream), v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), frames = [];
  let truncated = null, off = 0;
  while (off + 4 <= bytes.length) {
    const hdr = v.getUint32(off, true), len = hdr & 0xffffff, flag = hdr >>> 24;
    if (off + 4 + len > bytes.length) { truncated = {offset:off, length:len, available:bytes.length - off - 4}; break; }
    frames.push({flag, payload:bytes.subarray(off + 4, off + 4 + len)});
    off += 4 + len;
  }
  if (!truncated && off < bytes.length) truncated = {offset:off, length:null, available:bytes.length - off};
  return {frames, truncated};
}

function packAltiumFrames(frames) {
  const total = frames.reduce((s, f) => s + 4 + f.payload.length, 0);
  const out = new Uint8Array(total), v = new DataView(out.buffer);
  for (let i = 0, p = 0; i < frames.length; i++) {
    v.setUint32(p, (((frames[i].flag & 0xff) << 24) | frames[i].payload.length) >>> 0, true);
    out.set(frames[i].payload, p + 4);
    p += 4 + frames[i].payload.length;
  }
  return out;
}

// A text record's fields. Values are Windows-1252, as Altium writes them; a %UTF8%KEY companion
// keeps its own key in `fields` and its UTF-8 decoding in `utf8` under KEY.
function altiumProps(record) {
  const bytes = u8s(record), fields = {}, utf8 = {};
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0 || bytes[end - 1] === 0x0d || bytes[end - 1] === 0x0a)) end--;
  for (let start = 0, i = 0; i <= end; i++) {
    if (i < end && bytes[i] !== 0x7c) continue;
    const part = bytes.subarray(start, i), eq = part.indexOf(0x3d);
    start = i + 1;
    if (eq <= 0) continue;
    const key = latin1(part.subarray(0, eq)).trim().toUpperCase();
    if (!key) continue;
    const value = part.subarray(eq + 1);
    fields[key] = O.decodeCp1252(value);
    if (key.startsWith("%UTF8%")) utf8[key.slice(6)] = O.decodeUtf8(value);
  }
  return {fields, utf8};
}

// Fields with each %UTF8% companion's text in place of its Windows-1252 twin.
function altiumText(record) {
  const {fields, utf8} = altiumProps(record);
  return Object.assign(fields, utf8);
}

// A binary pin record (flag 1, payload type 2). It has no OWNERINDEX: Altium writes a pin
// straight after the component that owns it.
function altiumBinaryPin(payload) {
  const bytes = u8s(payload), v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 26 || v.getInt32(0, true) !== 2) return null;
  let p = 12;
  const str = () => {
    if (p >= bytes.length) return "";
    const end = Math.min(bytes.length, p + 1 + bytes[p]), out = O.decodeCp1252(bytes.subarray(p + 1, end));
    p = end;
    return out;
  };
  const desc = str();
  if (p + 13 > bytes.length) return null;
  const f = {
    RECORD:"2",
    OWNERPARTID:String(v.getInt16(5, true)),
    OWNERPARTDISPLAYMODE:String(bytes[7]),
    ELECTRICAL:String(bytes[p + 1]),
    PINCONGLOMERATE:String(bytes[p + 2]),
    PINLENGTH:String(v.getInt16(p + 3, true)),
    "LOCATION.X":String(v.getInt16(p + 5, true)),
    "LOCATION.Y":String(v.getInt16(p + 7, true)),
    COLOR:String(v.getUint32(p + 9, true)),
  };
  if (desc) f.DESCRIPTION = desc;
  p += 13;
  f.NAME = str();
  f.DESIGNATOR = str();
  if (p < bytes.length) {
    const swPin = str();
    if (swPin) f.SWAPIDPIN = swPin;
  }
  if (p < bytes.length) {
    const swPart = str();
    if (swPart) f.SWAPIDPART = swPart;
  }
  return f;
}

// The owner of record i: its OWNERINDEX, or for a binary pin the last component (RECORD=1) before it.
function altiumOwners(records, binary) {
  let lastComponent = -1;
  return records.map((r, i) => {
    const own = r.OWNERINDEX != null && r.OWNERINDEX !== "" ? Number(r.OWNERINDEX) : -1;
    const owner = own >= 0 ? own : binary[i] && Number(r.RECORD) === 2 ? lastComponent : -1;
    if (Number(r.RECORD) === 1) lastComponent = i;
    return owner;
  });
}

// ------------------------------------------------------------------ placement

// Waffle places a symbol's local point by mirroring local X (part.mirror), then turning it by
// part.angle in its Y-down frame, then moving it to (part.x, part.y).
function placeWorld(local, part) {
  const rad = (part.angle || 0) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
  const lx = part.mirror ? -local[0] : local[0], ly = local[1];
  return [part.x + lx * c - ly * s, part.y + lx * s + ly * c];
}

function placeLocal(sheetPt, part) {
  const dx = sheetPt[0] - part.x, dy = sheetPt[1] - part.y;
  const rad = -(part.angle || 0) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
  const rx = dx * c - dy * s, ry = dx * s + dy * c;
  return [part.mirror ? -rx : rx, ry];
}

// KiCad places a library point (Y up) by turning it counter-clockwise by the symbol's angle, then
// flipping it to the sheet's Y-down frame, then mirroring on screen: "mirror x" flips Y and
// "mirror y" flips X. Returns the offset from the symbol's origin.
function kicadPlace(px, py, angle, mirror) {
  const rad = (+angle || 0) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
  const rx = px * c - py * s, ry = px * s + py * c;
  return [mirror === "y" ? -rx : rx, mirror === "x" ? ry : -ry];
}

module.exports = {u8s, isCfb, altiumFrames, packAltiumFrames, altiumProps, altiumText, altiumBinaryPin, altiumOwners, placeWorld, placeLocal, kicadPlace};
