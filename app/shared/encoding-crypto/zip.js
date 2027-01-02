"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("./base64.js");

// ZIP writer (store-only), RFC 1951 DEFLATE/zlib inflater, ZIP reader, and
// STEP zlib payload helpers.
//   WaffleZip.create([{name, data}], {date}) -> Uint8Array
// `data` is a string (encoded as UTF-8) or a Uint8Array. `date` (optional, on
// the options or on each entry) sets the DOS modification time; it defaults
// to the current local time.
globalThis.WaffleZip = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  // Carry the previous result across consecutive chunks, starting at zero.
  function crc32(bytes, previous = 0) {
    let c = previous ^ 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function utf8(text) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text);
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let c = text.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) {
        const d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c >= 0xd800 && c < 0xe000) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | c >> 6, 0x80 | c & 63);
      else if (c < 0x10000) out.push(0xe0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63);
      else out.push(0xf0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63);
    }
    return Uint8Array.from(out);
  }
  function dosTime(date) {
    const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
    const year = Math.min(2107, Math.max(1980, d.getFullYear()));
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    };
  }
  function entryName(name) {
    const clean = String(name ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.split("/").some(part => part === "..") || /[\u0000-\u001f]/.test(clean)) throw Error("Invalid ZIP entry name: " + name);
    return clean;
  }
  function create(entries, options = {}) {
    if (!Array.isArray(entries)) throw Error("ZIP entries must be an array.");
    if (entries.length > 0xfffe) throw Error("Too many ZIP entries.");
    const seen = new Set(), files = [];
    let size = 22, centralSize = 0;
    for (const entry of entries) {
      const name = entryName(entry?.name), nameBytes = utf8(name);
      if (seen.has(name)) throw Error("Duplicate ZIP entry name: " + name);
      seen.add(name);
      const data = typeof entry.data === "string" ? utf8(entry.data) : entry.data instanceof Uint8Array ? entry.data : null;
      if (!data) throw Error("ZIP entry data must be a string or Uint8Array: " + name);
      if (nameBytes.length > 0xffff) throw Error("ZIP entry name is too long: " + name);
      files.push({nameBytes, data, crc: crc32(data), stamp: dosTime(entry.date || options.date)});
      size += 30 + nameBytes.length + data.length + 46 + nameBytes.length;
      centralSize += 46 + nameBytes.length;
    }
    if (size > 0xffffffff) throw Error("The ZIP archive exceeds 4 GB.");
    const out = new Uint8Array(size), view = new DataView(out.buffer);
    let pos = 0;
    const u16 = v => { view.setUint16(pos, v, true); pos += 2; };
    const u32 = v => { view.setUint32(pos, v >>> 0, true); pos += 4; };
    const flags = 0x0800; // UTF-8 names
    for (const f of files) {
      f.offset = pos;
      u32(0x04034b50); u16(20); u16(flags); u16(0); u16(f.stamp.time); u16(f.stamp.date);
      u32(f.crc); u32(f.data.length); u32(f.data.length); u16(f.nameBytes.length); u16(0);
      out.set(f.nameBytes, pos); pos += f.nameBytes.length;
      out.set(f.data, pos); pos += f.data.length;
    }
    const central = pos;
    for (const f of files) {
      u32(0x02014b50); u16(options.portableFiles ? 0x0314 : 20); u16(20); u16(flags); u16(0); u16(f.stamp.time); u16(f.stamp.date);
      u32(f.crc); u32(f.data.length); u32(f.data.length); u16(f.nameBytes.length); u16(0); u16(0);
      u16(0); u16(0); u32(options.portableFiles ? 0o100644 * 65536 : 0); u32(f.offset);
      out.set(f.nameBytes, pos); pos += f.nameBytes.length;
    }
    u32(0x06054b50); u16(0); u16(0); u16(files.length); u16(files.length); u32(centralSize); u32(central); u16(0);
    return out;
  }

  // Raw DEFLATE (RFC 1951): stored, fixed and dynamic Huffman blocks.
  const base64 = text => globalThis.WaffleBase64.decode(String(text || ""));
  const LBASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEXT = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DBASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DEXT = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
  const FAST_BITS = 9, FAST_SIZE = 1 << FAST_BITS, FAST_MASK = FAST_SIZE - 1;
  const REV9 = new Uint16Array(FAST_SIZE);
  for (let i = 0; i < FAST_SIZE; i++) {
    let r = 0, v = i;
    for (let b = 0; b < FAST_BITS; b++) { r = (r << 1) | (v & 1); v >>>= 1; }
    REV9[i] = r;
  }
  function huffman(lengths, strict) {
    const count = new Uint16Array(16), offs = new Uint16Array(16), sym = new Uint16Array(lengths.length);
    for (const l of lengths) count[l]++;
    count[0] = 0;
    if (strict) {
      let unused = 1, symbols = 0;
      for (let l = 1; l <= 15; l++) {
        unused = unused * 2 - count[l]; symbols += count[l];
        if (unused < 0) throw Error("Oversubscribed compressed code table.");
      }
      if (unused && !(strict === "distance" && symbols === 0) && !(strict !== "codes" && symbols === 1 && count[1] === 1))
        throw Error("Incomplete compressed code table.");
    }
    for (let l = 1; l < 15; l++) offs[l + 1] = offs[l] + count[l];
    for (let s = 0; s < lengths.length; s++) if (lengths[s]) sym[offs[lengths[s]]++] = s;
    const fast = new Uint16Array(FAST_SIZE);
    let code = 0, index = 0;
    for (let l = 1; l <= FAST_BITS; l++) {
      const c = count[l], step = 1 << l;
      for (let i = 0; i < c; i++, code++) {
        if (code < step) {
          const entry = (sym[index + i] << 4) | l;
          for (let idx = REV9[code] >>> (FAST_BITS - l); idx < FAST_SIZE; idx += step) fast[idx] = entry;
        }
      }
      index += c; code <<= 1;
    }
    return {count, sym, fast};
  }
  let fixed = null;
  function inflate(data, expected = 0, limit = 256 * 1024 * 1024, exact = false) {
    const initCap = expected == null
      ? Math.min(limit, Math.max(1024, Math.min(data.length * 4, 4 * 1024 * 1024)))
      : Math.min(limit, Math.max(1024, expected));
    let pos = 0, bitbuf = 0, bitcnt = 0, out = new Uint8Array(initCap), len = 0;
    const need = n => {
      if (len + n > limit) throw Error("A compressed entry expands beyond its declared size.");
      if (len + n > out.length) { const g = new Uint8Array(Math.min(limit, Math.max(out.length * 2, len + n))); g.set(out.subarray(0, len)); out = g; }
    };
    const bits = n => {
      while (bitcnt < n) { if (pos >= data.length) throw Error("The compressed data is truncated."); bitbuf |= data[pos++] << bitcnt; bitcnt += 8; }
      const v = bitbuf & ((1 << n) - 1); bitbuf >>>= n; bitcnt -= n; return v;
    };
    const decode = h => {
      while (bitcnt < FAST_BITS && pos < data.length) { bitbuf |= data[pos++] << bitcnt; bitcnt += 8; }
      const e = h.fast[bitbuf & FAST_MASK];
      if (e) {
        const l = e & 15;
        if (l > bitcnt) throw Error("The compressed data is truncated.");
        bitbuf >>>= l; bitcnt -= l;
        return e >>> 4;
      }
      let code = 0, first = 0, index = 0;
      for (let l = 1; l <= 15; l++) {
        code |= bits(1);
        const c = h.count[l];
        if (code - c < first) return h.sym[index + (code - first)];
        index += c; first += c; first <<= 1; code <<= 1;
      }
      throw Error("Invalid compressed data.");
    };
    if (!fixed) {
      const l = new Uint8Array(288); l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
      fixed = {lit: huffman(l), dist: huffman(new Uint8Array(32).fill(5))};
    }
    let last = 0;
    while (!last) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        pos -= bitcnt >> 3;
        bitbuf = 0; bitcnt = 0;
        if (pos + 4 > data.length) throw Error("The compressed data is truncated.");
        const n = data[pos] | data[pos + 1] << 8;
        if ((n ^ (data[pos + 2] | data[pos + 3] << 8)) !== 0xffff) throw Error("Invalid compressed data.");
        pos += 4;
        if (pos + n > data.length) throw Error("The compressed data is truncated.");
        need(n); out.set(data.subarray(pos, pos + n), len); len += n; pos += n;
        continue;
      }
      let lit, dist;
      if (type === 1) ({lit, dist} = fixed);
      else if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4, cl = new Uint8Array(19);
        if (exact && hlit > 286) throw Error("Invalid number of compressed literal codes.");
        for (let i = 0; i < hclen; i++) cl[ORDER[i]] = bits(3);
        const ch = huffman(cl, exact && "codes"), lengths = new Uint8Array(hlit + hdist);
        for (let i = 0; i < hlit + hdist;) {
          const s = decode(ch);
          if (s < 16) lengths[i++] = s;
          else {
            let rep, v = 0;
            if (s === 16) { if (!i) throw Error("Invalid compressed data."); v = lengths[i - 1]; rep = 3 + bits(2); }
            else rep = s === 17 ? 3 + bits(3) : 11 + bits(7);
            if (i + rep > hlit + hdist) throw Error("Invalid compressed data.");
            lengths.fill(v, i, i + rep); i += rep;
          }
        }
        if (exact && !lengths[256]) throw Error("The compressed block has no end marker.");
        lit = huffman(lengths.subarray(0, hlit), exact && "literal");
        dist = huffman(lengths.subarray(hlit), exact && "distance");
      } else throw Error("Invalid compressed block type.");
      for (;;) {
        const s = decode(lit);
        if (s < 256) { need(1); out[len++] = s; continue; }
        if (s === 256) break;
        const k = s - 257;
        if (k >= 29) throw Error("Invalid compressed data.");
        const n = LBASE[k] + bits(LEXT[k]), dk = decode(dist);
        if (dk >= 30) throw Error("Invalid compressed data.");
        const d = DBASE[dk] + bits(DEXT[dk]);
        if (d > len) throw Error("Invalid compressed back-reference.");
        need(n);
        if (d >= n) { out.copyWithin(len, len - d, len - d + n); len += n; }
        else for (let i = 0; i < n; i++, len++) out[len] = out[len - d];
      }
    }
    pos -= bitcnt >> 3;
    if (exact && (pos !== data.length || expected != null && len !== expected)) throw Error("The compressed entry has trailing bytes or the wrong expanded length.");
    if (expected == null && out.length > len * 1.25 && out.length - len > 4096) return out.slice(0, len);
    return out.subarray(0, len);
  }
  function inflateZlib(b, limit = 32 * 1048576, exact = false, label = "zlib") {
    if (b.length < 6 || (b[0] & 15) !== 8 || (b[0] >> 4) > 7 || ((b[0] * 256 + b[1]) % 31) || (b[1] & 32)) throw Error(`Invalid ${label} header.`);
    const raw = inflate(b.subarray(2, -4), null, limit, exact);
    let a = 1, sum = 0;
    for (let k = 0; k < raw.length; k++) { a = (a + raw[k]) % 65521; sum = (sum + a) % 65521; }
    const checksum = new DataView(b.buffer, b.byteOffset + b.length - 4, 4).getUint32(0);
    if (checksum !== ((sum << 16 | a) >>> 0)) throw Error(`Invalid ${label} checksum.`);
    return raw;
  }
  function inflateStepBytes(b, exact = false) {
    return inflateZlib(b, 32 * 1048576, exact, "STEP zlib");
  }
  // Altium Models/N is an RFC 1950 zlib stream around a Part 21 file. Its
  // compressed payload stays on the board until an actual 3D output requests it.
  function stepBytes(asset) {
    const limit = 32 * 1048576;
    if (typeof asset?.stepText === "string" && asset.stepText.length <= limit) {
      const bytes = new TextEncoder().encode(asset.stepText);
      if (bytes.byteLength > limit) throw Error("The STEP body exceeds the byte limit.");
      return bytes;
    }
    if (typeof asset?.zlib !== "string" || asset.zlib.length > Math.ceil(limit / 3) * 4) throw Error("Invalid compressed STEP size.");
    return inflateStepBytes(base64(asset.zlib));
  }
  function stepText(asset) {
    return new TextDecoder().decode(stepBytes(asset));
  }
  // Bytes as a zlib stream of stored (uncompressed) blocks.
  function storedZlib(bytes) {
    const blocks = Math.max(1, Math.ceil(bytes.length / 65535)), out = new Uint8Array(2 + 5 * blocks + bytes.length + 4);
    out[0] = 0x78; out[1] = 0x01;
    let at = 2, a = 1, b = 0;
    for (let k = 0; k < blocks; k++) {
      const n = Math.min(65535, bytes.length - k * 65535);
      out.set([k === blocks - 1 ? 1 : 0, n & 255, n >> 8, ~n & 255, ~n >> 8 & 255], at);
      out.set(bytes.subarray(k * 65535, k * 65535 + n), at + 5);
      at += 5 + n;
    }
    for (const x of bytes) { a = (a + x) % 65521; b = (b + a) % 65521; }
    new DataView(out.buffer).setUint32(at, (b << 16 | a) >>> 0);
    return out;
  }
  // STEP bytes as the base64 zlib payload stepBytes reads back unchanged, for a model file whose bytes are not UTF-8
  // text (io.js read).
  const stepZlib = bytes => globalThis.WaffleBase64.encode(storedZlib(bytes));
  // ZIP archives (.epro, Gerber ZIPs, XLSX): central directory, stored and deflated entries.
  // Entry count, per-entry and total sizes and the compression ratio are capped (ZIP bombs).
  const ZIP = {entries: 10000, entry: 128 * 1024 * 1024, total: 512 * 1024 * 1024, ratio: 400};
  function unzip(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), files = new Map();
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { end = i; break; }
    if (end < 0) throw Error("This is not a ZIP archive.");
    const count = v.getUint16(end + 10, true);
    if (count > ZIP.entries) throw Error("The archive has too many entries.");
    let p = v.getUint32(end + 16, true), total = 0;
    const dec = new TextDecoder("utf-8");
    for (let k = 0; k < count; k++) {
      if (p + 46 > bytes.length || v.getUint32(p, true) !== 0x02014b50) throw Error("The ZIP directory is damaged.");
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), size = v.getUint32(p + 24, true);
      const nl = v.getUint16(p + 28, true), el = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), local = v.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + el + cl;
      if (name.endsWith("/")) continue;
      if (files.has(name) || /(^|\/)\.\.(\/|$)/.test(name)) continue;
      total += size;
      if (size > ZIP.entry || total > ZIP.total) throw Error("The archive expands beyond " + (ZIP.total >> 20) + " MB.");
      if (size > 1024 * 1024 && size > csize * ZIP.ratio) throw Error("The archive has a suspicious compression ratio (possible ZIP bomb).");
      if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw Error("The ZIP entry " + name + " is damaged.");
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      if (start + csize > bytes.length) throw Error("The ZIP entry " + name + " is truncated.");
      const raw = bytes.subarray(start, start + csize);
      if (method === 0) { if (csize !== size) throw Error("The ZIP entry " + name + " is damaged."); files.set(name, raw); }
      else if (method === 8) files.set(name, inflate(raw, size, size));
      else throw Error("Unsupported ZIP compression method " + method + ".");
    }
    return files;
  }

  // The bytes of a text file another tool wrote: UTF-16 by its byte order mark (or the zero bytes of its first "<"),
  // else UTF-8 when it is valid. Only then does the encoding an XML declaration names count, since tools copy or
  // guess it. A file without one, or with one that cannot be true, is UTF-8 with damaged characters when at least as
  // many others are sound (no other encoding reads as UTF-8 by chance that often), else in the Windows code page.
  function decodeText(bytes) {
    if (typeof bytes === "string") return bytes.replace(/^\uFEFF/, "");
    const [a, b] = bytes, wide = a === 0xff && b === 0xfe || a === 0x3c && b === 0 ? "utf-16le" : a === 0xfe && b === 0xff || a === 0 && b === 0x3c ? "utf-16be" : null;
    if (wide) return new TextDecoder(wide).decode(bytes);
    try { return new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
    catch { // silent: probe (not UTF-8: the declared encoding below)
      const western = new TextDecoder("windows-1252");
      const declared = /^\s*<\?xml\s[^>]*?\bencoding\s*=\s*["']([A-Za-z0-9._:-]{1,40})["']/.exec(western.decode(bytes.subarray(0, 256)))?.[1];
      if (!declared || /^utf|^ucs|10646/i.test(declared)) {
        const text = new TextDecoder("utf-8", {ignoreBOM: true}).decode(bytes);
        let sound = 0;
        for (const c of text) if (c > "\x7f") sound += c === "\ufffd" ? -1 : 1;
        return sound >= 0 ? text.replace(/^\uFEFF/, "") : western.decode(bytes);
      }
      // TextDecoder knows these Windows code pages by other names.
      const page = {932: "shift_jis", 936: "gbk", 949: "euc-kr"}[/^(?:cp|ms)?(\d{3})$/i.exec(declared)?.[1]];
      try { return new TextDecoder(page || declared).decode(bytes); }
      catch { return western.decode(bytes); /* silent: probe (the runtime does not decode this encoding) */ }
    }
  }

  return Object.freeze({create, crc32, utf8, decodeText, inflate, inflateZlib, inflateStepBytes, stepBytes, stepText, storedZlib, stepZlib, unzip});
})();
