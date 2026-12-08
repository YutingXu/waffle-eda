"use strict";
// SPICE rawfile parser (ngspice & LTspice, binary & ASCII, UTF-8 & UTF-16).
// The newline terminating Binary: is part of the header; a binary float can itself start with whitespace.
const MAX_SAMPLES = 2_000_000, HEADER_BYTES = 1_048_576;
const invalid = reason => { throw Error("Invalid SPICE rawfile: " + reason + "."); };
const encoding = b => (b[0] === 255 && b[1] === 254 || b[1] === 0) ? "utf-16le" : (b[0] === 254 && b[1] === 255 || b[0] === 0) ? "utf-16be" : "utf-8";

function decode(bytes, enc = encoding(bytes)) {
  if (typeof TextDecoder === "function") return new TextDecoder(enc).decode(bytes);
  const chars = [], wide = enc !== "utf-8", big = enc === "utf-16be";
  for (let i = 0; i < bytes.length; i += wide ? 2 : 1)
    chars.push(String.fromCharCode(wide ? (big ? bytes[i] * 256 + bytes[i + 1] : bytes[i] + bytes[i + 1] * 256) : bytes[i]));
  return chars.join("").replace(/^\uFEFF/, "");
}

function header(bytes) {
  const enc = encoding(bytes), width = enc === "utf-8" ? 1 : 2, lowByte = enc === "utf-16be" ? 1 : 0;
  const vars = [], fields = Object.create(null);
  let start = 0, listing = false;
  for (let i = 0; i + width <= Math.min(bytes.length, HEADER_BYTES); i += width) {
    if (bytes[i + lowByte] !== 10 || width === 2 && bytes[i + 1 - lowByte] !== 0) continue;
    const line = decode(bytes.subarray(start, i), enc).trim();
    start = i + width;
    if (/^(binary|values):$/i.test(line)) return {fields, vars, offset: start, enc, ascii: /^values/i.test(line)};
    const field = /^([\w. ]+):\s*(.*)$/.exec(line);
    if (field) { const key = field[1].toLowerCase(); fields[key] = field[2]; listing = key === "variables"; continue; }
    if (listing && line) {
      const m = /^(\d+)\s+(\S+)\s+(\S+)/.exec(line);
      if (!m || Number(m[1]) !== vars.length) invalid("invalid variable index");
      vars.push({name: m[2], kind: m[3].toLowerCase()});
    }
  }
  invalid("missing data header");
}

function binaryReader(bytes, h, engine, points, complex, op) {
  const n = h.vars.length, size = bytes.byteLength - h.offset, scalar = complex ? 16 : 8;
  const widths = Array(n).fill(scalar);
  if (engine === "ltspice" && size !== n * points * scalar) {
    if (!complex && op && size === n * points * 4) widths.fill(4);
    else { widths.fill(complex ? 16 : 4); widths[0] = 8; }
  }
  const offsets = [], view = new DataView(bytes.buffer, bytes.byteOffset + h.offset, size);
  let stride = 0;
  for (const w of widths) { offsets.push(stride); stride += w; }
  if (size !== points * stride) invalid("binary size does not match the declared samples");
  const planar = /\bfastaccess\b/i.test(h.fields.flags);
  const little = engine === "ltspice" || new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  return (row, col) => {
    const w = widths[col], at = planar ? offsets[col] * points + row * w : row * stride + offsets[col];
    return [w === 4 ? view.getFloat32(at, little) : view.getFloat64(at, little), w === 16 ? view.getFloat64(at + 8, little) : 0];
  };
}

function asciiReader(bytes, h, complex) {
  const data = decode(bytes.subarray(h.offset), h.enc), word = /\S+/g;
  const next = () => { const m = word.exec(data); return m ? m[0] : invalid("missing ASCII value"); };
  const read = (row, col) => {
    if (!col && next() !== String(row)) invalid("incorrect ASCII point index");
    const parts = next().replace(/^\(|\)$/g, "").split(",");
    if (!parts[0] || parts.length !== (complex ? 2 : 1) || (complex && !parts[1])) invalid("invalid ASCII value");
    return [Number(parts[0]), complex ? Number(parts[1]) : 0];
  };
  read.finish = () => { if (word.exec(data)) invalid("more ASCII values than declared"); };
  return read;
}

const PLOTS = {op: /operating point/i, tran: /transient/i, ac: /\bac\b/i, dc: /\bdc\b/i, noise: /noise/i};
function parse(bytes, engine, analysis, design = {}) {
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const h = header(bytes), n = Number(h.fields["no. variables"]), points = Number(h.fields["no. points"]);
  if (!Number.isSafeInteger(n) || n < 1 || n !== h.vars.length || !Number.isSafeInteger(points) || points < 1 || points * n > MAX_SAMPLES)
    invalid("missing, inconsistent or excessive sample counts");
  const type = analysis.type, op = type === "op", ac = type === "ac", complex = /\bcomplex\b/i.test(h.fields.flags);
  if (!PLOTS[type]?.test(h.fields.plotname) || ac !== complex || op && points !== 1) invalid("the plot does not match the selected analysis");
  if (/\bstepped\b/i.test(h.fields.flags)) invalid("stepped plots require separate benches");
  const read = h.ascii ? asciiReader(bytes, h, complex) : binaryReader(bytes, h, engine, points, complex, op);
  const nodeNames = new Map(Object.keys(design.nodeMap || {}).map(k => [k.toLowerCase(), k]));
  const elementNames = new Map((design.elements || []).map(e => e.line.split(/\s+/)[0]).map(k => [k.toLowerCase(), k]));
  const nodes = Object.create(null), currents = Object.create(null), signals = [], x = [];
  const columns = h.vars.map(({name, kind}, j) => {
    if (!op && j === 0) return null;
    if (type === "noise") { const signal = {name, kind: "noise", re: []}; signals.push(signal); return {id: name, current: false, signal}; }
    const wrapper = /^(v|i)\((.+)\)$/i.exec(name), branch = /^(.*)#branch$/i.exec(name);
    const current = branch || (wrapper ? wrapper[1].toLowerCase() === "i" : kind.includes("current"));
    if (!current && !wrapper && kind !== "voltage") return null;
    const raw = wrapper?.[2] || branch?.[1] || name, k = current ? "i" : "v";
    const id = (current ? elementNames : nodeNames).get(raw.toLowerCase()) || raw;
    const signal = {name: k + "(" + id + ")", kind: k, re: [], ...(ac ? {im: []} : {})};
    if (!op) signals.push(signal);
    return {id, current, signal};
  });
  for (let row = 0; row < points; row++) for (let j = 0; j < n; j++) {
    const [re, im] = read(row, j), col = columns[j];
    if (!Number.isFinite(re) || col && complex && !Number.isFinite(im)) invalid("non-finite sample");
    if (!op && j === 0) x.push(engine === "ltspice" && type === "tran" ? Math.abs(re) : re);
    if (!col) continue;
    if (op) { (col.current ? currents : nodes)[col.id] = re; x.push(re); }
    else { col.signal.re.push(re); if (ac) col.signal.im.push(im); }
  }
  read.finish?.();
  if (type === "noise") {
    const pick = (re, idx) => (signals.find(s => re.test(s.name)) || signals[idx])?.re || x.map(() => 0);
    const rmsOf = ys => { let s = 0; for (let i = 1; i < x.length; i++) s += 0.5 * (ys[i - 1] * ys[i - 1] + ys[i] * ys[i]) * Math.abs(x[i] - x[i - 1]); return Math.sqrt(Math.max(0, s)); };
    const onoise = pick(/^(?:v\()?onoise/i, 0), inoise = pick(/^(?:v\()?inoise/i, 1);
    const out = analysis.outPos ? (analysis.outNeg && analysis.outNeg !== "0" ? "v(" + analysis.outPos + "," + analysis.outNeg + ")" : "v(" + analysis.outPos + ")") : "";
    return {type, analysis, title: h.fields.title || "", x, xName: "frequency", signals, warnings: [], stats: {},
      onoise_spectrum: onoise, inoise_spectrum: inoise, onoise_total: rmsOf(onoise), inoise_total: rmsOf(inoise),
      contributors: [], out, source: analysis.source || "", inputUnit: /^i/i.test(analysis.source || "") ? "A" : "V"};
  }
  return {type, analysis, title: h.fields.title || "", x, warnings: [], stats: {},
    ...(op ? {nodes, currents, devices: {}} : {xName: ac ? "frequency" : type === "dc" ? analysis.source : "time", signals})};
}

module.exports = {parse, decode};
