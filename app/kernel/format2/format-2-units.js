"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Decimal-to-native integer unit conversion and exact-value residual block codec.
globalThis.WaffleFormat2Units = (() => {
  const NM_PER_MM = 1000000, NDEG_PER_DEG = 1000000000, TURN = 360000000000n, MAX = BigInt(Number.MAX_SAFE_INTEGER);
  const abs = n => n < 0n ? -n : n, TENS = Array.from({length: 16}, (_, p) => Number("1e" + p)), DIGITS = {[NM_PER_MM]: 6, [NDEG_PER_DEG]: 9};
  const EXACT_LIMIT = 64 * 1048576, KINDS = {l: "length", a: "angle", c: "clockwise", s: "sweep"}, LETTERS = {length: "l", angle: "a", clockwise: "c", sweep: "s"};
  const float = new DataView(new ArrayBuffer(16)), axisOf = p => p.endsWith("1") ? 1 : 0;
  const pointer = path => path.reduce((s, p) => s + "/" + (typeof p === "number" ? p : p.replace(/~/g, "~0").replace(/\//g, "~1")), "");
  const blockDigest = t => globalThis.WaffleGeometry.fnvDjb2(t).map(x => x.toString(16).padStart(8, "0")).join("");
  const tickOf = (k, step, per) => k * step / (per * NM_PER_MM), zigzag = n => n < 0 ? -2 * n - 1 : 2 * n, signed = n => n % 2 ? -(n + 1) / 2 : n / 2;

  function split(v) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "bigint") throw Error("Expected a decimal quantity.");
    const s = String(v), m = s.length <= 2048 && /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m || Math.abs(Number(m[5] || 0)) > 1024) throw Error("Invalid decimal quantity.");
    const frac = m[3] ?? m[4] ?? "", digits = ((m[2] || "") + frac).replace(/^0+/, "") || "0";
    return {negative: m[1] === "-" && digits !== "0", digits, shift: Number(m[5] || 0) - frac.length};
  }
  function decimal(v) {
    if (typeof v === "number" && Number.isFinite(v)) {
      if (v === 0) return "0";
      const s = String(v);
      if (s.indexOf("e") < 0) return s;
    }
    const {negative, digits, shift} = split(v); if (digits === "0") return "0";
    const pt = digits.length + shift;
    const body = shift >= 0 ? digits + "0".repeat(shift)
      : (pt > 0 ? digits.slice(0, pt) + "." + digits.slice(pt) : "0." + "0".repeat(-pt) + digits).replace(/0+$/, "").replace(/\.$/, "");
    return (negative ? "-" : "") + body;
  }
  const isDecimal = v => typeof v === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(v) && v !== "-0";
  function fraction(v) {
    if (v && typeof v === "object") {
      const {numerator: a, denominator: b} = v;
      if (!/^-?\d{1,2048}$/.test(String(a)) || !/^\d{1,2048}$/.test(String(b)) || BigInt(b) <= 0n) throw Error("Invalid exact quantity fraction.");
      return [BigInt(a), BigInt(b)];
    }
    const {negative, digits, shift} = split(v), n = BigInt(digits) * (negative ? -1n : 1n);
    return shift < 0 ? [n, 10n ** BigInt(-shift)] : [n * 10n ** BigInt(shift), 1n];
  }
  const gcd = (a, b) => { for (a = abs(a); b !== 0n;) [a, b] = [b, a % b]; return a; };
  const safe = n => { if (abs(n) > MAX) throw Error("Quantity is outside the interoperable integer range."); return Number(n); };
  function quantizeNumber(input, scale, wrap) {
    const size = Math.abs(input), whole = DIGITS[scale]; let value, rest, places;
    for (let p = whole; p < 16; p++) {
      const n = Math.round(size * TENS[p]); if (n >= 1e15) break; if (n / TENS[p] !== size) continue;
      places = p - whole; rest = n % TENS[places]; value = (n - rest) / TENS[places]; break;
    }
    if (places === undefined) {
      if (!(size >= 1e-6 && size < 1e6)) return null;
      const t = String(size), dot = t.indexOf(".") + 1; places = t.length - dot - whole;
      if (!dot || places < 1 || places > 15) return null;
      value = Number(t.slice(0, dot - 1) + t.slice(dot, dot + whole)); rest = Number(t.slice(dot + whole));
    }
    const d = TENS[places]; if (rest > d / 2 || rest === d / 2 && value % 2 === 1) { value++; rest -= d; }
    let div = d; for (let a = Math.abs(rest); a;) { const next = div % a; div = a; a = next; }
    if (input < 0) { value = -value; rest = -rest; }
    if (wrap) value = (value % 360000000000 + 360000000000) % 360000000000;
    return {value: value || 0, residual: rest ? {numerator: String(rest / div), denominator: String(d / div)} : null};
  }
  function quantize(input, scale, wrap) {
    const quick = typeof input === "number" && quantizeNumber(input, scale, wrap); if (quick) return quick;
    let [n, d] = fraction(input); n *= BigInt(scale); let value = n / d;
    const twice = 2n * abs(n % d); if (twice > d || twice === d && abs(value) % 2n === 1n) value += n < 0n ? -1n : 1n;
    const off = n - value * d, div = off === 0n ? 1n : gcd(off, d);
    return {value: safe(wrap ? (value % TURN + TURN) % TURN : value), residual: off === 0n ? null : {numerator: String(off / div), denominator: String(d / div)}};
  }
  const length = v => quantize(v, NM_PER_MM, false), angle = (v, {signed: s = false} = {}) => quantize(v, NDEG_PER_DEG, !s);
  const mm = nm => nm / NM_PER_MM, degrees = nd => nd / NDEG_PER_DEG;
  const sweepRounding = (k, {numerator: a, denominator: b}) => k === "sweep" && 1000n * abs(BigInt(a)) < BigInt(b);
  const quantity = (v, kind) => kind === "length" ? length(v) : angle(kind === "clockwise" ? -v : v, {signed: kind === "sweep"});

  function exactWriter(grid) {
    const step = grid?.numerator ?? 0, per = grid?.denominator ?? 0, names = new Map(), words = new Map(), enc = new TextEncoder();
    const last = {id: new Uint8Array(0), word: new Uint8Array(0), path: []}, paths = {};
    let bytes = new Uint8Array(1 << 16), size = 0, count = 0, item = [], next = 0, ticks = [0, 0];
    const room = n => { if (size + n > bytes.length) { const b = new Uint8Array(Math.max(bytes.length * 2, size + n)); b.set(bytes); bytes = b; } };
    const put = n => { room(8); while (n >= 128) { bytes[size++] = n % 128 + 128; n = Math.floor(n / 128); } bytes[size++] = n; };
    const text = (v, sort) => {
      const data = enc.encode(v), prior = last[sort]; let sh = 0; while (sh < data.length && data[sh] === prior[sh]) sh++;
      put(sh); put(data.length - sh); room(data.length); bytes.set(data.subarray(sh), size); size += data.length - sh; last[sort] = data;
    };
    function define(name) {
      const path = last.path; let sh = 0, at = 0;
      while (sh < path.length && name.startsWith(path[sh], at)) { const end = at + path[sh].length; if (end < name.length && name[end] !== "/") break; sh++; at = end + 1; if (end === name.length) break; }
      const rest = at > name.length ? [] : name.slice(at).split("/"); path.length = sh; put(sh); put(rest.length);
      for (const seg of rest) {
        path.push(seg); const w = words.get(seg);
        if (w !== undefined) put(3 + 2 * w);
        else if (/^(?:0|[1-9]\d{0,8})$/.test(seg)) put(2 + 2 * Number(seg));
        else if (/^[0-9a-f]{64}$/.test(seg)) { put(1); room(32); for (let i = 0; i < 64; i += 2) bytes[size++] = parseInt(seg.slice(i, i + 2), 16); }
        else { put(0); words.set(seg, words.size); text(seg, "word"); }
      }
      names.set(name, names.size);
    }
    const name = v => { const i = names.get(v); if (i === undefined) { put(0); define(v); } else put(i + 1); };
    function number(v, kind, axis) {
      const k = step && kind === "length" ? Math.round(v * NM_PER_MM * per / step) : NaN;
      if (Math.abs(k) < 2 ** 44) {
        float.setFloat64(0, v); float.setFloat64(8, tickOf(k, step, per));
        const steps = float.getUint32(4) - float.getUint32(12);
        if (float.getUint32(0) === float.getUint32(8) && Math.abs(steps) < 2 ** 27) { put(2 * zigzag(k - ticks[axis]) + (steps ? 1 : 0)); if (steps) put(zigzag(steps)); ticks[axis] = k; return; }
      }
      put(1); put(0); room(8); float.setFloat64(0, v, true); bytes.set(new Uint8Array(float.buffer, 0, 8), size); size += 8;
    }
    function placeOf(path, kind) {
      if (typeof path === "string") return {name: LETTERS[kind] + path};
      let place = paths[kind] ||= {};
      for (let i = 0; i < path.length; i++) { const m = place.parts ??= new Map(); place = m.get(path[i]) ?? (m.set(path[i], {}), m.get(path[i])); }
      place.name ??= LETTERS[kind] + pointer(path); return place;
    }
    put(step); put(per);
    return {
      add(owner, id, recordKind, path, value, kind) {
        if (id !== item[1] || recordKind !== item[2] || owner !== item[0]) { if (count) put(0); item = [owner, id, recordKind]; next = 0; ticks = [0, 0]; text(id, "id"); name(owner); name(recordKind); }
        const place = placeOf(path, kind), idx = place.index ??= names.get(place.name);
        if (idx === undefined) { put(1); define(place.name); next = names.size; } else { put(2 + zigzag(idx - next)); next = idx + 1; }
        number(value, kind, axisOf(place.name)); count++;
      },
      text() {
        if (!count) return undefined;
        put(0); const data = globalThis.WaffleBase64.encode(bytes.subarray(0, size)), block = "x1:" + count + ":" + blockDigest(data) + ":" + data;
        size--; return block;
      },
    };
  }
  const exactCount = t => Number(/^x1:(\d{1,9}):/.exec(typeof t === "string" ? t.slice(0, 13) : "")?.[1] ?? NaN);
  function exactReader(text) {
    const damaged = () => Error("The exact source values are damaged."), count = exactCount(text);
    const tooLarge = (lim, once = "") => Object.assign(Error("exact source values of more than " + (lim >> 20) + " MiB" + once), {code: "import-record-limit"});
    if (!(count >= 0)) throw damaged(); if (text.length > EXACT_LIMIT) throw tooLarge(EXACT_LIMIT);
    const start = text.indexOf(":", 3) + 18, data = text.slice(start);
    if (text.slice(start - 17, start) !== blockDigest(data) + ":") throw damaged();
    const bytes = globalThis.WaffleBase64.decode(data), names = [], ends = [], words = [], dec = new TextDecoder("utf-8", {fatal: true});
    const last = {id: new Uint8Array(0), word: new Uint8Array(0), path: []}, items = new Map();
    let at = 0, seen = 0, expanded = 0;
    const get = () => { let n = 0, u = 1, b; do { if (at >= bytes.length || u > 2 ** 49) throw damaged(); b = bytes[at++]; n += (b & 127) * u; u *= 128; } while (b >= 128); return n; };
    const expand = n => { expanded += n; if (expanded > 4 * EXACT_LIMIT) throw tooLarge(4 * EXACT_LIMIT, " once read"); };
    const string = sort => {
      const sh = get(), more = get(), prior = last[sort]; if (sh > prior.length || at + more > bytes.length) throw damaged();
      expand(sh + more); const buf = new Uint8Array(sh + more); buf.set(prior.subarray(0, sh)); buf.set(bytes.subarray(at, at += more), sh);
      return dec.decode(last[sort] = buf);
    };
    function define() {
      const sh = get(), more = get(); if (sh > last.path.length || more > bytes.length - at) throw damaged();
      const path = last.path.slice(0, sh);
      for (let i = 0; i < more; i++) {
        const tok = get();
        if (tok === 1) { if (at + 32 > bytes.length) throw damaged(); path.push(Array.from(bytes.subarray(at, at += 32), b => b.toString(16).padStart(2, "0")).join("")); }
        else if (tok % 2) { if ((tok - 3) / 2 >= words.length) throw damaged(); path.push(words[(tok - 3) / 2]); }
        else path.push(tok ? String((tok - 2) / 2) : words[words.push(string("word")) - 1]);
      }
      last.path = path; const n = path.join("/"); expand(n.length); ends.push(at); return names[names.push(n) - 1];
    }
    const name = () => { const i = get(); if (!i) return define(); if (i > names.length) throw damaged(); return names[i - 1]; };
    const step = get(), per = get(); if (!step !== !per) throw damaged();
    while (at < bytes.length) {
      const id = string("id"), owner = name(), recordKind = name();
      const ids = items.get(owner) ?? items.set(owner, new Map()).get(owner);
      (ids.get(id) ?? ids.set(id, []).get(id)).push(at, names.length, recordKind);
      for (let next = 0, tok = get(); tok; tok = get()) {
        if (tok === 1) { define(); next = names.length; } else { next += signed(tok - 2) + 1; if (next < 1 || next > names.length) throw damaged(); }
        if (!Object.hasOwn(KINDS, names[next - 1][0]) || get() % 2 && get() === 0 && (at += 8) > bytes.length) throw damaged();
        seen++;
      }
    }
    if (seen !== count) throw damaged();
    function number(ticks, axis) {
      const tok = get(), steps = tok % 2 ? signed(get()) : 0;
      if (tok % 2 && !steps) { for (let i = 0; i < 8; i++) float.setUint8(i, bytes[at++]); return float.getFloat64(0, true); }
      ticks[axis] += signed((tok - tok % 2) / 2); float.setFloat64(0, tickOf(ticks[axis], step, per)); float.setUint32(4, float.getUint32(4) + steps);
      return float.getFloat64(0);
    }
    function item(owner, id) {
      const places = items.get(owner)?.get(id); if (!places) return undefined;
      const values = new Map();
      for (let p = 0; p < places.length; p += 3) {
        let defined = places[p + 1], next = 0; const ticks = [0, 0], recordKind = places[p + 2]; at = places[p];
        for (let tok = get(); tok; tok = get()) {
          if (tok === 1) { at = ends[defined]; next = ++defined; } else next += signed(tok - 2) + 1;
          const n = names[next - 1], kind = KINDS[n[0]], prop = n.slice(1), {value, residual} = quantity(number(ticks, axisOf(n)), kind);
          values.set(prop, values.has(prop) || !residual ? null : {recordKind, unit: kind === "length" ? "nm" : "nanodeg", nativeValue: value,
            numerator: String(BigInt(value) * BigInt(residual.denominator) + BigInt(residual.numerator)), denominator: residual.denominator});
        }
      }
      return values;
    }
    return {count, items, item};
  }
  return Object.freeze({NM_PER_MM, NDEG_PER_DEG, pointer, decimal, isDecimal, length, angle, quantity, sweepRounding, mm, degrees, exactWriter, exactReader, exactCount});
})();
