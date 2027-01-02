"use strict";
if (!globalThis.WaffleSHA256 && typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
// MS-CFB v3/v4 reader & non-destructive sector-appending writer.
globalThis.WaffleSourceFile = (() => {
  const FREE = 0xffffffff, END = 0xfffffffe, FAT = 0xfffffffd, DIF = 0xfffffffc, SMALL = 64, CUTOFF = 4096;
  const SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const invalid = m => { throw Error("Invalid compound file: " + m); }, normalize = p => String(p).replace(/^\/+/, "").toLowerCase();
  const isCompound = input => {
    const b = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input, 0, Math.min(8, input.byteLength))
      : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, Math.min(8, input.byteLength)) : null;
    if (!b || b.length < 8) return false;
    for (let i = 0; i < 8; i++) if (b[i] !== SIG[i]) return false;
    return true;
  };
  const bytesOf = v => v instanceof ArrayBuffer ? new Uint8Array(v)
    : ArrayBuffer.isView(v) && "BYTES_PER_ELEMENT" in v && v.BYTES_PER_ELEMENT === 1 ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    : (() => { throw Error("Expected binary file contents."); })();
  function writeCompound(ctx, replacements) {
    if (!(replacements instanceof Map)) throw Error("Stream replacements must be a Map.");
    const {bytes, size, words, sectors, fatIds, difIds, miniFat, rootChain, rootAt, rootSize, offset, entry, dataOffset} = ctx;
    if (!replacements.size) return new Uint8Array(bytes);
    const plans = [], seen = new Set(), fatCh = new Map(), miniCh = new Map(), fFat = fatIds.slice(), fDif = difIds.slice();
    let tail = sectors, miniTail = rootSize / SMALL;
    const alloc = () => tail++, allocMini = () => miniTail++;
    const resize = (orig, n, links, next) => {
      const ids = orig.slice(0, n); for (let i = n; i < orig.length; i++) links.set(orig[i], FREE);
      while (ids.length < n) ids.push(next());
      if (n !== orig.length && n) for (let i = Math.max(0, Math.min(n, orig.length) - 1); i < n; i++) links.set(ids[i], i + 1 < n ? ids[i + 1] : END);
      return ids;
    };
    for (const [path, value] of replacements) {
      const e = entry(path), data = bytesOf(value); if (seen.has(e)) throw Error("Duplicate replacement for " + e.path); seen.add(e);
      const mini = data.length < CUTOFF, unit = mini ? SMALL : size;
      if (mini !== e.mini) resize(e.ids, 0, e.mini ? miniCh : fatCh, alloc);
      plans.push({e, data, mini, unit, ids: resize(mini === e.mini ? e.ids : [], Math.ceil(data.length / unit), mini ? miniCh : fatCh, mini ? allocMini : alloc)});
    }
    const fRoot = resize(rootChain, Math.ceil(miniTail * SMALL / size), fatCh, alloc), fMiniFat = resize(miniFat, Math.max(miniFat.length, Math.ceil(miniTail / words)), fatCh, alloc);
    while (fFat.length * words < tail || 109 + fDif.length * (words - 1) < fFat.length) { const isFat = fFat.length * words < tail, id = alloc(); (isFat ? fFat : fDif).push(id); fatCh.set(id, isFat ? FAT : DIF); }
    const result = new Uint8Array(Math.max(bytes.length, (tail + 1) * size)); result.set(bytes);
    const out = new DataView(result.buffer), set = (at, n) => out.setUint32(at, n, true), setWord = (t, i, n) => set(offset(t[Math.floor(i / words)]) + (i % words) * 4, n);
    for (const [ids, old] of [[fFat, fatIds.length], [fMiniFat, miniFat.length], [fDif, difIds.length]]) for (let i = old; i < ids.length; i++) result.fill(255, offset(ids[i]), offset(ids[i]) + size);
    if (fFat.length !== fatIds.length || fDif.length !== difIds.length) {
      set(44, fFat.length); set(68, fDif[0] ?? END); set(72, fDif.length);
      for (let i = 0; i < 109; i++) set(76 + i * 4, fFat[i] ?? FREE);
      for (let i = 0; i < fDif.length; i++) { const at = offset(fDif[i]); for (let j = 0; j < words - 1; j++) set(at + j * 4, fFat[109 + i * (words - 1) + j] ?? FREE); set(at + size - 4, fDif[i + 1] ?? END); }
    }
    if (fMiniFat.length !== miniFat.length) { set(60, fMiniFat[0]); set(64, fMiniFat.length); }
    for (const [i, n] of fatCh) setWord(fFat, i, n); for (const [i, n] of miniCh) setWord(fMiniFat, i, n);
    const putEntry = (at, ids, len) => { set(at + 116, ids[0] ?? END); set(at + 120, len >>> 0); set(at + 124, Math.floor(len / 0x100000000)); };
    if (miniTail * SMALL !== rootSize) putEntry(rootAt, fRoot, miniTail * SMALL);
    for (const {e, data, mini, ids, unit} of plans) { if (e.length !== data.length) putEntry(e.at, ids, data.length); for (let i = 0; i < ids.length; i++) result.set(data.subarray(i * unit, (i + 1) * unit), dataOffset(ids[i], mini, fRoot)); }
    return result;
  }
  function open(input) {
    const bytes = bytesOf(input), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = at => view.getUint16(at, true), u32 = at => view.getUint32(at, true);
    if (bytes.length < 512 || !isCompound(bytes)) invalid("signature");
    const ver = u16(26), size = 2 ** u16(30), words = size / 4, tailBytes = bytes.length % size;
    if (u16(28) !== 0xfffe || !(ver === 3 && size === 512 || ver === 4 && size === 4096) || u16(32) !== 6 || u32(56) !== CUTOFF) invalid("unsupported sector layout");
    if (bytes.length < size * 2) invalid("truncated sector");
    const sectors = Math.ceil(bytes.length / size) - 1, offset = id => (id + 1) * size, fatIds = [], difIds = [], claimed = new Uint8Array(sectors);
    let partialUsed = !tailBytes;
    const needSector = (id, len = size) => { if (offset(id) + len > bytes.length) invalid("truncated sector"); if (tailBytes && id === sectors - 1) partialUsed = true; };
    const fatCount = u32(44), difCount = u32(72), miniFatCount = u32(64);
    if (!fatCount || fatCount > sectors || difCount > sectors || miniFatCount > sectors) invalid("allocation table count");
    const claim = (id, owners) => { if (id >= owners.length || owners[id]) invalid("out-of-range, shared or cyclic sector chain"); owners[id] = 1; };
    const fatRef = at => { const id = u32(at); if (id === FREE || id === END && fatIds.length === fatCount) return false; if (fatIds.length === fatCount) invalid("extra FAT reference"); claim(id, claimed); needSector(id); fatIds.push(id); return true; };
    for (let slot = 0; slot < 109; slot++) if (!fatRef(76 + slot * 4)) break;
    let next = u32(68);
    for (let n = 0; n < difCount && next !== FREE && next !== END; n++) { claim(next, claimed); needSector(next); difIds.push(next); const at = offset(next); for (let j = 0; j < words - 1; j++) if (!fatRef(at + j * 4)) break; next = u32(at + size - 4); }
    if (difCount && next !== END && next !== FREE || fatIds.length !== fatCount || fatCount * words < sectors) invalid("incomplete FAT");
    const wordAt = (ids, i) => u32(offset(ids[Math.floor(i / words)]) + 4 * (i % words));
    for (const id of fatIds) if (wordAt(fatIds, id) !== FAT) invalid("FAT marker"); for (const id of difIds) if (wordAt(fatIds, id) !== DIF) invalid("DIFAT marker");
    const chain = (first, table, owners, expected, check) => {
      if (expected != null && expected > owners.length) invalid("stream length exceeds storage");
      const ids = []; if (expected === 0 && (first === END || first === FREE || first === 0)) return ids;
      for (let id = first; id !== END; id = wordAt(table, id)) { if (expected != null && ids.length >= expected) invalid("overlong sector chain"); claim(id, owners); if (check) needSector(id); ids.push(id); }
      if (expected != null && ids.length !== expected) invalid("short sector chain"); return ids;
    };
    const dir = chain(u32(48), fatIds, claimed, ver === 4 ? u32(40) : null, true), miniFat = chain(u32(60), fatIds, claimed, miniFatCount, true);
    if (!dir.length) invalid("missing directory");
    const entries = dir.length * (size / 128), dirOffset = i => offset(dir[Math.floor(i * 128 / size)]) + (i * 128) % size;
    const lengthAt = at => { const n = ver === 3 ? u32(at) : u32(at) + 0x100000000 * u32(at + 4); if (!Number.isSafeInteger(n) || n > bytes.length) invalid("unsupported stream length"); return n; };
    const rootAt = dirOffset(0), rootSize = lengthAt(rootAt + 120), rootChain = chain(u32(rootAt + 116), fatIds, claimed, Math.ceil(rootSize / size), true);
    if (bytes[rootAt + 66] !== 5 || rootSize % SMALL) invalid("root mini stream");
    if (rootSize / SMALL > miniFat.length * words) invalid("mini FAT is too short");
    const MAX_DEPTH = 64, MAX_PATH = 4096;
    const miniClaimed = new Uint8Array(rootSize / SMALL), visited = new Uint8Array(entries), streams = new Map(), stack = [];
    const enqueue = (id, parent, depth) => { if (id !== FREE) { if (depth > MAX_DEPTH) invalid("directory nesting too deep"); stack.push({id, parent, depth}); } };
    enqueue(u32(rootAt + 76), "", 0); visited[0] = 1;
    while (stack.length) {
      const {id, parent, depth} = stack.pop(); if (id >= entries || visited[id]) invalid("invalid directory tree"); visited[id] = 1;
      const at = dirOffset(id), chars = u16(at + 64), type = bytes[at + 66];
      if (type !== 1 && type !== 2 || chars < 4 || chars > 64 || chars % 2 || u16(at + chars - 2) !== 0) invalid("invalid directory entry");
      let name = ""; for (let pos = 0; pos < chars - 2; pos += 2) name += String.fromCharCode(u16(at + pos));
      if (name.includes("/") || name.includes("\0")) invalid("invalid entry name");
      const path = parent + name; if (path.length > MAX_PATH) invalid("stream path too long");
      enqueue(u32(at + 68), parent, depth); enqueue(u32(at + 72), parent, depth);
      if (type === 1) { enqueue(u32(at + 76), path + "/", depth + 1); continue; }
      if (u32(at + 76) !== FREE) invalid("stream with child directory");
      const length = lengthAt(at + 120), mini = length < CUTOFF, ids = length ? chain(u32(at + 116), mini ? miniFat : fatIds, mini ? miniClaimed : claimed, Math.ceil(length / (mini ? SMALL : size))) : [];
      if (!mini) for (let i = 0; i < ids.length; i++) needSector(ids[i], Math.min(size, length - i * size));
      const key = path.toLowerCase(); if (streams.has(key)) invalid("duplicate stream path");
      streams.set(key, {path, at, length, mini, ids, index: id});
    }
    if (!partialUsed) invalid("truncated sector");
    for (let i = 1; i < entries; i++) if (!visited[i] && bytes[dirOffset(i) + 66] !== 0) invalid("unreachable directory entry");
    const entry = p => { const e = streams.get(normalize(p)); if (!e) throw Error("Missing compound file stream: " + p); return e; };
    const dataOffset = (id, mini, root) => mini ? offset(root[Math.floor(id * SMALL / size)]) + (id * SMALL) % size : offset(id);
    const read = (path, inPlace = false) => {
      const e = entry(path);
      if (inPlace && !e.mini && e.length && e.ids.every((id, i) => id === e.ids[0] + i)) return bytes.subarray(offset(e.ids[0]), offset(e.ids[0]) + e.length);
      const res = new Uint8Array(e.length), unit = e.mini ? SMALL : size;
      for (let i = 0; i < e.ids.length; i++) { const at = dataOffset(e.ids[i], e.mini, rootChain); res.set(bytes.subarray(at, at + Math.min(unit, e.length - i * unit)), i * unit); }
      return res;
    };
    const ctx = {bytes, size, words, sectors, fatIds, difIds, miniFat, rootChain, rootAt, rootSize, offset, entry, dataOffset};
    return {has: p => streams.has(normalize(p)), size: p => entry(p).length, paths: ({directoryOrder = false} = {}) => (directoryOrder ? [...streams.values()].sort((a, b) => a.index - b.index) : [...streams.values()]).map(s => s.path), read, write: r => writeCompound(ctx, r)};
  }
  function readStreams(input, {lazyModels = false} = {}) {
    let source; try { source = open(input); } catch (e) { if (e?.message?.startsWith("Invalid compound file:")) return null; throw e; }
    /** @type {AltiumStreams} */
    const result = new Map();
    if (lazyModels) result.modelStream = (p, cap) => source.has(p) && source.size(p) <= cap ? source.read(p, true) : null;
    for (const p of source.paths({directoryOrder: true})) { if (lazyModels && /^(?:library\/)?models\/\d+$/i.test(p)) continue; const c = source.read(p, lazyModels); if (c.length) result.set(p.toLowerCase(), c); }
    return result;
  }
  return {open, isCompound, sha256: input => globalThis.WaffleSHA256.bytes(bytesOf(input)), readStreams};
})();
