"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Decimal-to-native conversion uses integer arithmetic before entering the editor's mm model.
globalThis.WaffleFormat2Units = (() => {
  const NM_PER_MM = 1000000;
  const NDEG_PER_DEG = 1000000000;
  const TURN = 360000000000n;
  const MAX = BigInt(Number.MAX_SAFE_INTEGER);
  const abs = n => n < 0n ? -n : n;

  function split(value) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
      throw Error("Expected a decimal quantity.");
    }
    const source = String(value);
    const match = source.length <= 2048 && /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(source);
    if (!match || Math.abs(Number(match[5] || 0)) > 1024) throw Error("Invalid decimal quantity.");
    const fractional = match[3] ?? match[4] ?? "";
    const digits = ((match[2] || "") + fractional).replace(/^0+/, "") || "0";
    return {negative: match[1] === "-" && digits !== "0", digits, shift: Number(match[5] || 0) - fractional.length};
  }
  function decimal(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (value === 0) return "0";
      const s = String(value);
      if (s.indexOf("e") < 0) return s;
    }
    const {negative, digits, shift} = split(value);
    if (digits === "0") return "0";
    let body;
    if (shift >= 0) body = digits + "0".repeat(shift);
    else {
      const point = digits.length + shift;
      body = point > 0 ? digits.slice(0, point) + "." + digits.slice(point) : "0." + "0".repeat(-point) + digits;
      body = body.replace(/0+$/, "").replace(/\.$/, "");
    }
    return (negative ? "-" : "") + body;
  }
  function isDecimal(value) {
    return typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value) && value !== "-0";
  }
  function fraction(value) {
    if (value && typeof value === "object") {
      const {numerator, denominator} = value;
      if (!/^-?\d{1,2048}$/.test(String(numerator)) || !/^\d{1,2048}$/.test(String(denominator)) ||
          BigInt(denominator) <= 0n) throw Error("Invalid exact quantity fraction.");
      return [BigInt(numerator), BigInt(denominator)];
    }
    const {negative, digits, shift} = split(value);
    const n = BigInt(digits) * (negative ? -1n : 1n);
    return shift < 0 ? [n, 10n ** BigInt(-shift)] : [n * 10n ** BigInt(shift), 1n];
  }
  function gcd(a, b) {
    a = abs(a);
    while (b !== 0n) [a, b] = [b, a % b];
    return a;
  }
  function safe(n) {
    if (abs(n) > MAX) throw Error("Quantity is outside the interoperable integer range.");
    return Number(n);
  }
  // A number of the model in safe integers: an import has millions, and a BigInt is an object. null where they do not
  // hold it. Fifteen digits name one double each, so the first such decimal that gives the number back is its text.
  const TENS = Array.from({length: 16}, (_, power) => Number("1e" + power)), DIGITS = {[NM_PER_MM]: 6, [NDEG_PER_DEG]: 9};
  function quantizeNumber(input, scale, wrap) {
    const size = Math.abs(input), whole = DIGITS[scale];
    let value, rest, places; // size in native units: value + rest / 10 ** places
    for (let power = whole; power < 16; power++) {
      const n = Math.round(size * TENS[power]);
      if (n >= 1e15) break;
      if (n / TENS[power] !== size) continue;
      places = power - whole;
      rest = n % TENS[places];
      value = (n - rest) / TENS[places];
      break;
    }
    if (places === undefined) {
      if (!(size >= 1e-6 && size < 1e6)) return null;
      const text = String(size), dot = text.indexOf(".") + 1;
      places = text.length - dot - whole;
      if (!dot || places < 1 || places > 15) return null;
      value = Number(text.slice(0, dot - 1) + text.slice(dot, dot + whole));
      rest = Number(text.slice(dot + whole));
    }
    const d = TENS[places];
    if (rest > d / 2 || rest === d / 2 && value % 2 === 1) { value++; rest -= d; }
    let divisor = d;
    for (let a = Math.abs(rest); a; ) { const next = divisor % a; divisor = a; a = next; }
    if (input < 0) { value = -value; rest = -rest; }
    if (wrap) value = (value % 360000000000 + 360000000000) % 360000000000;
    return {value: value || 0, residual: rest ? {numerator: String(rest / divisor), denominator: String(d / divisor)} : null};
  }
  function quantize(input, scale, wrap) {
    const quick = typeof input === "number" && quantizeNumber(input, scale, wrap);
    if (quick) return quick;
    let [n, d] = fraction(input);
    n *= BigInt(scale);
    let value = n / d;
    const twice = 2n * abs(n % d);
    if (twice > d || twice === d && abs(value) % 2n === 1n) value += n < 0n ? -1n : 1n;
    const offset = n - value * d;
    const divisor = offset === 0n ? 1n : gcd(offset, d);
    return {
      value: safe(wrap ? (value % TURN + TURN) % TURN : value),
      residual: offset === 0n ? null : {numerator: String(offset / divisor), denominator: String(d / divisor)},
    };
  }
  const length = value => quantize(value, NM_PER_MM, false);
  const angle = (value, {signed = false} = {}) => quantize(value, NDEG_PER_DEG, !signed);
  const mm = nm => nm / NM_PER_MM;
  const degrees = nanodegrees => nanodegrees / NDEG_PER_DEG;
  // An arc's sweep is the difference of two angles of the editor's model. Its fraction is then the rounding error of that
  // (some 1e-14 degrees), which no design holds.
  const sweepRounding = (key, {numerator, denominator}) => key === "sweep" && 1000n * abs(BigInt(numerator)) < BigInt(denominator);
  // A number of the editor's model in native units: its physical kind decides the unit and the turn it is stored in.
  const quantity = (value, kind) => kind === "length" ? length(value) : angle(kind === "clockwise" ? -value : value, {signed: kind === "sweep"});

  // The exact values of an import: each number its native integer rounds, as the editor's own double, in one block of
  // bytes. Text: "x1:", the number of values, ":", a digest of the text that follows it (16 hex digits: fnvDjb2), ":" and
  // base64 of a stream of base-128 integers (zigzag where signed):
  //   grid step and divisor (0 0 without one), then per item: its id, owner and kind, its values, and a 0.
  //   value: 1 and a new property, or 2 + the signed distance from the property after the last one; then the number.
  //   number on the grid: 2d, d ticks on from the last one of the same axis; near it: 2d + 1 and the signed count of
  //   floating-point steps from that tick; any other: 1, 0 and the double's 8 bytes, little-endian.
  //   name (owner, kind, property after its physical kind's letter): 1 + its index, or 0 and a new path.
  //   path: the segments shared with the last new one, the count that follow, and each: 2 + 2n for the integer n, 3 + 2i
  //   for the word i, 1 and 32 bytes for a digest, or 0 and a new word.
  //   text (id, word): the bytes shared with the last one of its sort, the bytes that follow, and those bytes.
  // The grid only makes the block shorter: every double comes back as it was.
  const EXACT_LIMIT = 64 * 1048576, KINDS = {l: "length", a: "angle", c: "clockwise", s: "sweep"};
  const letters = Object.fromEntries(Object.entries(KINDS).map(([letter, kind]) => [kind, letter]));
  const float = new DataView(new ArrayBuffer(16)), axisOf = property => property.endsWith("1") ? 1 : 0;
  // A path of keys and indexes as a JSON pointer.
  const pointer = path => path.reduce((text, part) => text + "/" + (typeof part === "number" ? part : part.replace(/~/g, "~0").replace(/\//g, "~1")), "");
  const blockDigest = text => globalThis.WaffleGeometry.fnvDjb2(text).map(lane => lane.toString(16).padStart(8, "0")).join("");
  const tickOf = (k, step, per) => k * step / (per * NM_PER_MM);
  function exactWriter(grid) {
    const step = grid?.numerator ?? 0, per = grid?.denominator ?? 0, names = new Map(), words = new Map(), encoder = new TextEncoder();
    const last = {id: new Uint8Array(0), word: new Uint8Array(0), path: []};
    let bytes = new Uint8Array(1 << 16), size = 0, count = 0, item = [], next = 0, ticks = [0, 0];
    function room(n) {
      if (size + n <= bytes.length) return;
      const larger = new Uint8Array(Math.max(bytes.length * 2, size + n));
      larger.set(bytes); bytes = larger;
    }
    function put(n) { room(8); while (n >= 128) { bytes[size++] = n % 128 + 128; n = Math.floor(n / 128); } bytes[size++] = n; }
    const zigzag = n => n < 0 ? -2 * n - 1 : 2 * n;
    function text(value, sort) {
      const data = encoder.encode(value), prior = last[sort];
      let shared = 0;
      while (shared < data.length && data[shared] === prior[shared]) shared++;
      put(shared); put(data.length - shared); room(data.length);
      bytes.set(data.subarray(shared), size); size += data.length - shared;
      last[sort] = data;
    }
    function define(name) {
      const path = last.path;
      let shared = 0, at = 0; // Only what follows the segments shared with the last path is split.
      while (shared < path.length && name.startsWith(path[shared], at)) {
        const end = at + path[shared].length;
        if (end < name.length && name[end] !== "/") break;
        shared++; at = end + 1;
        if (end === name.length) break;
      }
      const rest = at > name.length ? [] : name.slice(at).split("/");
      path.length = shared;
      put(shared); put(rest.length);
      for (const segment of rest) {
        path.push(segment);
        const word = words.get(segment);
        if (word !== undefined) put(3 + 2 * word);
        else if (/^(?:0|[1-9]\d{0,8})$/.test(segment)) put(2 + 2 * Number(segment));
        else if (/^[0-9a-f]{64}$/.test(segment)) { put(1); room(32); for (let i = 0; i < 64; i += 2) bytes[size++] = parseInt(segment.slice(i, i + 2), 16); }
        else { put(0); words.set(segment, words.size); text(segment, "word"); }
      }
      names.set(name, names.size);
    }
    function name(value) { const index = names.get(value); if (index === undefined) { put(0); define(value); } else put(index + 1); }
    function number(value, kind, axis) {
      const k = step && kind === "length" ? Math.round(value * NM_PER_MM * per / step) : NaN;
      if (Math.abs(k) < 2 ** 44) {
        float.setFloat64(0, value); float.setFloat64(8, tickOf(k, step, per));
        const steps = float.getUint32(4) - float.getUint32(12);
        if (float.getUint32(0) === float.getUint32(8) && Math.abs(steps) < 2 ** 27) {
          put(2 * zigzag(k - ticks[axis]) + (steps ? 1 : 0)); if (steps) put(zigzag(steps));
          ticks[axis] = k;
          return;
        }
      }
      put(1); put(0); room(8);
      float.setFloat64(0, value, true); bytes.set(new Uint8Array(float.buffer, 0, 8), size); size += 8;
    }
    // A property's name by its path. An item's names are few and its values are millions, so no text is made for a value.
    const paths = {};
    function placeOf(path, kind) {
      if (typeof path === "string") return {name: letters[kind] + path};
      let place = paths[kind] ||= {};
      for (let i = 0; i < path.length; i++) {
        const parts = place.parts ??= new Map();
        let next = parts.get(path[i]);
        if (!next) parts.set(path[i], next = {});
        place = next;
      }
      place.name ??= letters[kind] + pointer(path);
      return place;
    }
    put(step); put(per);
    return {
      // path: the property's keys and indexes, or their JSON pointer for a property that is met once.
      add(owner, id, recordKind, path, value, kind) {
        if (id !== item[1] || recordKind !== item[2] || owner !== item[0]) {
          if (count) put(0);
          item = [owner, id, recordKind]; next = 0; ticks = [0, 0];
          text(id, "id"); name(owner); name(recordKind);
        }
        const place = placeOf(path, kind), index = place.index ??= names.get(place.name);
        if (index === undefined) { put(1); define(place.name); next = names.size; } else { put(2 + zigzag(index - next)); next = index + 1; }
        number(value, kind, axisOf(place.name));
        count++;
      },
      // The block, or undefined without a value.
      text() {
        if (!count) return undefined;
        put(0);
        const data = globalThis.WaffleBase64.encode(bytes.subarray(0, size)), block = "x1:" + count + ":" + blockDigest(data) + ":" + data;
        size--; // the stream stays open for more values
        return block;
      },
    };
  }
  // How many values a block's text says it holds, without decoding it.
  const exactCount = text => Number(/^x1:(\d{1,9}):/.exec(typeof text === "string" ? text.slice(0, 13) : "")?.[1] ?? NaN);
  // A block's text, checked whole and indexed by owner, then item id (items). item(owner, id) decodes one item's values, by property:
  // {recordKind, unit, nativeValue, numerator, denominator} (the exact value in that unit), or null for a property
  // given twice.
  function exactReader(text) {
    const damaged = () => Error("The exact source values are damaged."), count = exactCount(text);
    // A record past a bound reads as too large, not as damaged (import-sidecars.js LIMIT). A writer reads its block back first.
    const tooLarge = (limit, once = "") => Object.assign(Error("exact source values of more than " + (limit >> 20) + " MiB" + once), {code: "import-record-limit"});
    if (!(count >= 0)) throw damaged();
    if (text.length > EXACT_LIMIT) throw tooLarge(EXACT_LIMIT);
    // A damaged number would still decode, to another value, so the digest is checked before anything is read.
    const start = text.indexOf(":", 3) + 18, data = text.slice(start);
    if (text.slice(start - 17, start) !== blockDigest(data) + ":") throw damaged();
    const bytes = globalThis.WaffleBase64.decode(data), names = [], ends = [], words = [], decoder = new TextDecoder("utf-8", {fatal: true});
    const last = {id: new Uint8Array(0), word: new Uint8Array(0), path: []}, items = new Map();
    let at = 0, seen = 0, expanded = 0;
    function get() {
      let n = 0, unit = 1, byte;
      do {
        if (at >= bytes.length || unit > 2 ** 49) throw damaged();
        byte = bytes[at++]; n += (byte & 127) * unit; unit *= 128;
      } while (byte >= 128);
      return n;
    }
    const signed = n => n % 2 ? -(n + 1) / 2 : n / 2;
    function expand(n) { expanded += n; if (expanded > 4 * EXACT_LIMIT) throw tooLarge(4 * EXACT_LIMIT, " once read"); }
    function string(sort) {
      const shared = get(), more = get(), prior = last[sort];
      if (shared > prior.length || at + more > bytes.length) throw damaged();
      expand(shared + more);
      const data = new Uint8Array(shared + more);
      data.set(prior.subarray(0, shared)); data.set(bytes.subarray(at, at += more), shared);
      last[sort] = data;
      return decoder.decode(data);
    }
    function define() {
      const shared = get(), more = get();
      if (shared > last.path.length || more > bytes.length - at) throw damaged();
      const path = last.path.slice(0, shared);
      for (let i = 0; i < more; i++) {
        const token = get();
        if (token === 1) { if (at + 32 > bytes.length) throw damaged(); path.push(Array.from(bytes.subarray(at, at += 32), b => b.toString(16).padStart(2, "0")).join("")); }
        else if (token % 2) { if ((token - 3) / 2 >= words.length) throw damaged(); path.push(words[(token - 3) / 2]); }
        else path.push(token ? String((token - 2) / 2) : words[words.push(string("word")) - 1]);
      }
      last.path = path;
      const name = path.join("/");
      expand(name.length);
      ends.push(at);
      return names[names.push(name) - 1];
    }
    function name() {
      const index = get();
      if (!index) return define();
      if (index > names.length) throw damaged();
      return names[index - 1];
    }
    const step = get(), per = get();
    if (!step !== !per) throw damaged();
    function skipNumber() { if (get() % 2 && get() === 0 && (at += 8) > bytes.length) throw damaged(); }
    while (at < bytes.length) {
      const id = string("id"), owner = name(), recordKind = name();
      if (!items.has(owner)) items.set(owner, new Map());
      const ids = items.get(owner);
      if (!ids.has(id)) ids.set(id, []);
      ids.get(id).push(at, names.length, recordKind);
      for (let next = 0, token = get(); token; token = get()) {
        if (token === 1) { define(); next = names.length; }
        else { next += signed(token - 2) + 1; if (next < 1 || next > names.length) throw damaged(); }
        if (!Object.hasOwn(KINDS, names[next - 1][0])) throw damaged();
        skipNumber(); seen++;
      }
    }
    if (seen !== count) throw damaged();
    function number(ticks, axis) {
      const token = get(), steps = token % 2 ? signed(get()) : 0;
      if (token % 2 && !steps) { for (let i = 0; i < 8; i++) float.setUint8(i, bytes[at++]); return float.getFloat64(0, true); }
      ticks[axis] += signed((token - token % 2) / 2);
      float.setFloat64(0, tickOf(ticks[axis], step, per));
      float.setUint32(4, float.getUint32(4) + steps);
      return float.getFloat64(0);
    }
    function item(owner, id) {
      const places = items.get(owner)?.get(id);
      if (!places) return undefined;
      const values = new Map();
      for (let p = 0; p < places.length; p += 3) {
        let defined = places[p + 1], next = 0;
        const ticks = [0, 0], recordKind = places[p + 2];
        at = places[p];
        for (let token = get(); token; token = get()) {
          if (token === 1) { at = ends[defined]; next = ++defined; } else next += signed(token - 2) + 1;
          const name = names[next - 1], kind = KINDS[name[0]], property = name.slice(1), {value, residual} = quantity(number(ticks, axisOf(name)), kind);
          values.set(property, values.has(property) || !residual ? null : {recordKind, unit: kind === "length" ? "nm" : "nanodeg", nativeValue: value,
            numerator: String(BigInt(value) * BigInt(residual.denominator) + BigInt(residual.numerator)), denominator: residual.denominator});
        }
      }
      return values;
    }
    return {count, items, item};
  }
  return Object.freeze({NM_PER_MM, NDEG_PER_DEG, pointer, decimal, isDecimal, length, angle, quantity, sweepRounding, mm, degrees,
    exactWriter, exactReader, exactCount});
})();
