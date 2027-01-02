"use strict";
// Canonical Format 2.0 bytes and immutable owner rows in blocks.
globalThis.WaffleFormat2 = (() => {
  const FORMAT = "2.0";
  const tableFeature = "notebook.table.v1", tableKinds = new Set(["notebookTable", "tableRow", "tableColumn", "tableCell", "tableMerge"]);
  const documentSuffix = Object.freeze({schematic: ".wsch", pcb: ".wpcb", drawing: ".wdraw", panel: ".wpanel"});
  const documentKinds = new Set([...Object.keys(documentSuffix), "library"]);
  const manifestAdditions = Object.freeze({savedQuery:1, link:1, linkAnchor:1, savedView:1, slide:1, datasheetRef:1, datasheetAnnotation:1});
  const continuationFeature = "continuation-parts-v1"; const headerLimit = 64 * 1024;
  const headerStringFields = new Set(["kind", "id", "formatVersion", "compatibleWith", "tableBaseVersion"]);
  const headerFields = new Set([...headerStringFields, "requires", "readerRequires"]);
  const headerKinds = Object.freeze(["project", ...Object.keys(documentSuffix), "library", "block", "snapshot", "import-index"]);
  const fileKinds = new Set(headerKinds);
  const digestRE = /^[0-9a-f]{64}$/, ascii = /^[\x00-\x7f]*$/, escapedOrNonASCII = /[\u0000-\u001f\\\u007f-\uffff]/;
  const enc = new TextEncoder(), stored = new WeakMap(), own = (obj, k) => Object.hasOwn(obj, k);
  const object = v => v !== null && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
  class FormatError extends Error { constructor(code, message) { super(message); this.name = "FormatError"; this.code = code; } }
  const invalid = m => { throw new FormatError("invalid-format", m); }, readonly = m => { throw new FormatError("read-only-format", m); };

  function withTable(header, enabled) {
    const req = header.requires || [], already = req.includes(tableFeature);
    if (enabled === already) return header;
    if (!["schematic", "project"].includes(header.kind) || !["2.0", "2.1"].includes(header.formatVersion) || header.compatibleWith !== undefined || enabled && header.formatVersion === "2.1" && !req.length && header.kind !== "project")
      throw new FormatError("unsupported-version", "The existing owner format cannot safely change its table feature.");
    const next = {...header, requires: enabled ? [...req, tableFeature].sort(compare) : req.filter(f => f !== tableFeature)}, rr = {...next.readerRequires};
    if (enabled) { next.formatVersion = "2.1"; if (header.formatVersion === "2.1" && !req.length) next.tableBaseVersion = "2.1"; if (own(header, "requires")) rr[tableFeature] = "2.1"; }
    else { delete rr[tableFeature]; if (!next.requires.length) { if (!own(header.readerRequires ?? {}, tableFeature)) delete next.requires; next.formatVersion = header.tableBaseVersion ?? FORMAT; } delete next.tableBaseVersion; }
    if (Object.keys(rr).length) next.readerRequires = rr; else delete next.readerRequires;
    return next;
  }
  function tableReference(ref, file) {
    const enabled = file.header.requires?.includes(tableFeature) === true;
    if ((ref.requires?.includes(tableFeature) === true) === enabled) return ref;
    const next = {...ref}, req = (next.requires ?? []).filter(f => f !== tableFeature); if (enabled) req.push(tableFeature);
    if (req.length) next.requires = req.sort(compare); else delete next.requires; return next;
  }
  function compare(a, b) {
    if (a === b) return 0;
    const n = a.length < b.length ? a.length : b.length; let surr = false;
    for (let i = 0; i < n; i++) { const ac = a.charCodeAt(i), bc = b.charCodeAt(i); if (ac === bc) continue; if (ac < 0xd800 && bc < 0xd800) return ac < bc ? -1 : 1; surr = true; break; }
    if (!surr) return a.length < b.length ? -1 : 1;
    for (let ai = 0, bi = 0; ai < a.length && bi < b.length;) { const ac = a.codePointAt(ai), bc = b.codePointAt(bi); if (ac !== bc) return ac < bc ? -1 : 1; ai += ac > 0xffff ? 2 : 1; bi += bc > 0xffff ? 2 : 1; }
    return a.length < b.length ? -1 : 1;
  }
  const keyRank = k => k === "kind" ? 0 : k === "formatVersion" ? 1 : k === "id" ? 2 : 3, keyOrder = (a, b) => keyRank(a) - keyRank(b) || compare(a, b);
  let repairs = 0;
  const textRepairs = () => repairs, textRepairNote = n => n + (n === 1 ? " character was" : " characters were") + " half of a Unicode pair and saved as \ufffd.";
  const hasSurrogate = v => /[\ud800-\udfff]/.test(v);
  const repairWith = (v, onHit) => hasSurrogate(v) && /[\ud800-\udfff]/u.test(v) ? v.replace(/[\ud800-\udfff]/gu, () => { onHit(); return "\ufffd"; }) : v;
  const repaired = v => repairWith(v, () => { repairs++; });
  const repairText = (v, counter) => repairWith(v, () => { counter.n++; });
  const commitTextRepairs = n => { repairs += n; };
  function repairKeys(keys, onHit, active) {
    let any = false;
    for (let i = 0; i < keys.length; i++) if (hasSurrogate(keys[i]) && (!active || active(keys[i]))) { any = true; break; }
    if (!any) return null;
    const seen = new Set(), renamed = new Set(), pairs = new Array(keys.length);
    let n = 0;
    for (let i = 0; i < keys.length; i++) {
      const raw = keys[i];
      if (active && !active(raw)) continue;
      const name = repairWith(raw, onHit);
      if (seen.has(name)) invalid("Repaired object keys collide: " + JSON.stringify(name) + ".");
      seen.add(name);
      if (name !== raw) renamed.add(raw);
      pairs[n++] = [name, raw];
    }
    pairs.length = n;
    return {pairs, renamed};
  }
  function writtenEntries(val) {
    const ks = Object.keys(val);
    let delta = 0;
    const res = repairKeys(ks, () => { delta++; });
    if (!res) {
      for (let i = 1; i < ks.length; i++) if (keyOrder(ks[i - 1], ks[i]) > 0) { ks.sort(keyOrder); break; }
      return ks;
    }
    repairs += delta;
    res.pairs.sort((a, b) => keyOrder(a[0], b[0]));
    return res.pairs;
  }
  function quote(v) {
    if (!/["\\\u0000-\u001f\u2028\u2029\ud800-\udfff]/.test(v)) return '"' + v + '"';
    v = repaired(v);
    if (!/["\\\u0000-\u001f\u2028\u2029]/.test(v)) return '"' + v + '"';
    return '"' + v.replace(/["\\\u0000-\u001f\u2028\u2029]/g, ch => ch === '"' || ch === "\\" ? "\\" + ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")) + '"';
  }
  const canonical = (v, depth = 0) => { const parts = []; write(v, depth, parts); return parts.join(""); };
  function write(v, depth, parts) {
    if (depth > 512) invalid("A format record is nested too deeply.");
    if (v === null) { parts.push("null"); return; }
    switch (typeof v) {
      case "string": parts.push(quote(v)); return;
      case "boolean": parts.push(v ? "true" : "false"); return;
      case "number": if (!Number.isSafeInteger(v)) invalid("Native JSON numbers must be safe integers."); parts.push(v || 0); return;
      case "object":
        if (Array.isArray(v)) { parts.push("["); for (let i = 0; i < v.length; i++) { if (i) parts.push(","); write(v[i], depth + 1, parts); } parts.push("]"); return; }
        if (object(v)) {
          let sep = "{";
          const entries = writtenEntries(v);
          if (entries.length && Array.isArray(entries[0])) {
            for (const [name, raw] of entries) { parts.push(sep, quote(name), ":"); write(v[raw], depth + 1, parts); sep = ","; }
          } else {
            for (const k of entries) { parts.push(sep, quote(k), ":"); write(v[k], depth + 1, parts); sep = ","; }
          }
          parts.push(sep === "{" ? "{}" : "}"); return;
        }
    }
    invalid("A native value must be JSON.");
  }
  function freeze(val) {
    if (val !== null && typeof val === "object") {
      if (Array.isArray(val)) { for (let i = 0; i < val.length; i++) freeze(val[i]); }
      else { for (const k in val) if (own(val, k)) freeze(val[k]); }
      Object.freeze(val);
    }
    return val;
  }

  function readVersion(version) {
    const match = typeof version === "string" && /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.exec(version);
    if (!match) invalid("Invalid formatVersion."); return [+match[1], +match[2]];
  }
  const [currentMajor, currentMinor] = readVersion(FORMAT);
  function manifestVersion(header, records, projectRecord = row => row) {
    if (header.kind !== "project") return header.formatVersion;
    const [major, minor] = readVersion(header.formatVersion);
    if (major !== currentMajor) return header.formatVersion;
    let required = minor;
    for (const row of records) { const kind = projectRecord(row)?.kind; if (own(manifestAdditions, kind)) required = Math.max(required, manifestAdditions[kind]); }
    return required === minor ? header.formatVersion : major + "." + required;
  }
  function checkMemberVersion(manifest, member) {
    const [rootMajor, rootMinor] = readVersion(manifest.header.formatVersion);
    const [major, minor] = readVersion(member.header.formatVersion);
    if (major !== rootMajor) throw new FormatError("invalid-member", "The live member and its manifest use different native major versions.");
    if (minor > rootMinor) throw new FormatError("invalid-member", "The manifest version is lower than its member.");
    const required = member.header.requires?.includes(tableFeature) === true;
    const reference = manifest.get(member.header.id);
    if (required !== (Array.isArray(reference?.requires) && reference.requires.includes(tableFeature)) || required && !manifest.header.requires?.includes(tableFeature))
      throw new FormatError("invalid-member", "The table owner and its manifest declaration disagree.");
  }
  function recordIdentity(record, opaque = false) {
    if (!object(record) || typeof record.kind !== "string" || !record.kind || typeof record.id !== "string" || !record.id || /[\ud800-\udfff]/u.test(record.id) || /[\ud800-\udfff]/u.test(record.kind)) { invalid("Every native record needs a kind and an ID."); }
    if (!opaque && record.order !== undefined && (typeof record.order !== "string" || !/^[0-9A-Za-z]*[1-9A-Za-z]$/.test(record.order))) { invalid("Invalid persisted order key."); }
  }
  function checkHeader(header, options) {
    recordIdentity(header);
    if (byteLength(header.id) > 1024) invalid("The native file ID is too long.");
    const [major, minor] = readVersion(header.formatVersion);
    if (options.kind !== undefined && options.kind !== header.kind) invalid("The file kind differs from its reference.");
    if (options.id !== undefined && options.id !== header.id) invalid("The file ID differs from its reference.");
    if (header.compatibleWith !== undefined) readVersion(header.compatibleWith);
    const declaredSubset = header.compatibleWith === FORMAT;
    if (major < currentMajor || major > currentMajor && !declaredSubset) { throw new FormatError("unsupported-version", "Unsupported native format " + header.formatVersion + "."); }
    const table = Array.isArray(header.requires) && header.requires.includes(tableFeature);
    if (table && (!["project","schematic"].includes(header.kind) || major !== 2 || minor < 1 || header.compatibleWith !== undefined)) invalid("The notebook table feature needs a guarded native 2.1 schematic or manifest.");
    const qualifiedTable = table && minor === 1 && (header.readerRequires?.[tableFeature] === undefined || header.readerRequires[tableFeature] === "2.1");
    if (header.tableBaseVersion !== undefined && (!qualifiedTable || header.kind !== "project" || header.tableBaseVersion !== "2.1")) invalid("Only an upgraded table project can declare its preserved native 2.1 base.");
    const newer = major > currentMajor || minor > (qualifiedTable ? 1 : currentMinor);
    const opaque = !fileKinds.has(header.kind);
    if (opaque && (!newer || options.opaque !== true)) invalid("Unknown native file kind " + header.kind + ".");
    if (header.kind === "project" && (typeof header.name !== "string" || !header.name)) invalid("The project header needs a name.");
    const features = new Set(options.features);
    if (qualifiedTable) features.add(tableFeature); else if (table) features.delete(tableFeature);
    const required = header.requires === undefined ? [] : header.requires;
    if (!Array.isArray(required) || required.some(v => typeof v !== "string" || !v || /[\ud800-\udfff]/u.test(v))) { invalid("Invalid required feature list."); }
    const requiredSet = new Set(required);
    if (requiredSet.size !== required.length) invalid("Invalid required feature list.");
    const readerRequires = header.readerRequires;
    if (readerRequires !== undefined) {
      if (!object(readerRequires) || Object.keys(readerRequires).some(token => !requiredSet.has(token))) { invalid("Invalid required reader versions."); }
      for (const version of Object.values(readerRequires)) readVersion(version);
    }
    const requirement = token => Object.freeze({token, minimumReaderVersion: readerRequires && own(readerRequires, token) ? readerRequires[token] : null});
    if (requiredSet.has(continuationFeature)) { throw new FormatError("unsupported-feature", featureMessage(requirement(continuationFeature), header.formatVersion)); }
    const unsupportedFeatures = Object.freeze(required.filter(token => !features.has(token)).map(requirement));
    return {newer, readOnly: opaque || major > currentMajor || unsupportedFeatures.length > 0, unsupportedFeatures};
  }
  function featureMessage({token, minimumReaderVersion}, formatVersion) {
    return "Unsupported required feature " + token + ". " + (minimumReaderVersion ? "A reader supporting native format " + minimumReaderVersion + " is required." : "The file declares native format " + formatVersion + ".");
  }
  function unsupportedMessage(file) { return (file.unsupportedFeatures ?? []).map(requirement => featureMessage(requirement,file.header.formatVersion)).join(" "); }
  function byteLength(line) { return ascii.test(line) ? line.length : enc.encode(line).byteLength; }

  class Row { // order: what counts for the tail order, "" for none
    constructor(rec, text, bytes = byteLength(text) + 1, {id, kind, order} = rec) { this.held = rec; this.text = text; this.bytes = bytes; this.id = id; this.kind = kind; this.order = typeof order === "string" ? order : ""; this.crlf = false; }
    get record() { return this.held ?? freeze(JSON.parse(this.text)); }
    get line() { return this.text + "\n"; }
    get physical() { return this.text + (this.crlf ? "\r\n" : "\n"); }
  }
  const row = (rec, text) => new Row(freeze(rec), text), writeRow = rec => { recordIdentity(rec); const t = canonical(rec); return row(JSON.parse(t), t); };
  const written = rec => { recordIdentity(rec); return asWritten(rec, 0); };
  function asWritten(v, depth) {
    if (depth > 512) invalid("A format record is nested too deeply.");
    if (typeof v === "string") return repaired(v);
    if (typeof v === "number" && Number.isSafeInteger(v)) return v || 0;
    if (v === null || typeof v === "boolean") return v;
    if (Array.isArray(v)) {
      let copy = v; for (let i = 0; i < v.length; i++) { const p = asWritten(v[i], depth + 1); if (copy === v && !Object.is(p, v[i])) copy = v.slice(0, i); if (copy !== v) copy[i] = p; } return copy;
    }
    if (!object(v)) { canonical(v, depth); invalid("A native value must be JSON."); }
    const copy = {}, entries = writtenEntries(v), paired = entries.length > 0 && Array.isArray(entries[0]);
    for (const e of entries) { const name = paired ? e[0] : e, raw = paired ? e[1] : e, p = asWritten(v[raw], depth + 1); if (name === "__proto__") Object.defineProperty(copy, name, {value: p, writable: true, enumerable: true, configurable: true}); else copy[name] = p; }
    return copy;
  }
  function freezeCompactASCII(val, depth = 0) {
    if (depth > 512) return false;
    if (typeof val === "number") return Number.isSafeInteger(val);
    if (val === null || typeof val !== "object") return true;
    if (Array.isArray(val)) { for (const x of val) if (!freezeCompactASCII(x, depth + 1)) return false; }
    else { let prev = "", pr = -1; for (const k of Object.keys(val)) { const r = keyRank(k); if (pr > r || pr === r && prev >= k || !freezeCompactASCII(val[k], depth + 1)) return false; prev = k; pr = r; } }
    Object.freeze(val); return true;
  }
  const unknownKind = (entry, opts) => opts.knownKinds && !opts.knownKinds.has(entry?.kind);
  function readRow(text, index, options) {
    let entry; try { entry = JSON.parse(text); } catch { invalid("Invalid JSON at line " + index + "."); }
    const opaque = index !== 1 && unknownKind(entry, options); recordIdentity(entry, opaque);
    let kept;
    if (!escapedOrNonASCII.test(text) && freezeCompactASCII(entry) && (kept = JSON.stringify(entry)) === text) return new Row(entry, kept, kept.length + 1);
    const retain = opaque || typeof options.nativeField === "function";
    try { if ((kept = canonical(entry)) === text) return row(entry, kept); } catch (err) { if (!retain || err?.code !== "invalid-format") throw err; }
    if (!retain) invalid("Noncanonical native JSON at line " + index + ".");
    const syntax = retainedSyntax(text, entry, index, opaque ? null : options.nativeField, !opaque);
    return Object.assign(row(entry, JSON.parse(JSON.stringify(text))), {retained: true, syntax, projected: opaque ? null : freeze(projectable(entry))});
  }
  function retainedSyntax(text, record, line, nativeField, keepSpans = true) {
    let cursor = 0; const path = [], skip = () => { while (/^[ \t\r]$/.test(text[cursor] ?? "")) cursor++; };
    const stringToken = () => { const b = cursor++; while (text[cursor] !== '"') cursor += text[cursor] === "\\" ? 2 : 1; return text.slice(b, ++cursor); };
    function scan(v) {
      if (path.length > 512) invalid("A format record is nested too deeply.");
      const start = cursor, initial = text[cursor]; let entries = null;
      if (initial === "{" || initial === "[") {
        const keyed = initial === "{", end = keyed ? "}" : "]", seen = keyed ? new Set() : null; if (keepSpans) entries = [];
        cursor++; let begin = cursor, idx = 0; skip();
        while (text[cursor] !== end) {
          const sp = keyed ? stringToken() : null, key = keyed ? JSON.parse(sp) : idx++;
          if (keyed) {
            if (seen.has(key)) invalid("Noncanonical native JSON at line " + line + ": duplicate key.");
            if (line === 1 && !path.length && headerFields.has(key) && sp !== quote(key)) invalid("Noncanonical structural field in the native header.");
            seen.add(key); skip(); cursor++; skip();
          }
          path.push(key); const token = scan(v[key]); path.pop(); skip();
          if (keepSpans) entries.push({key, begin, end: cursor, token});
          if (text[cursor] === end) break; begin = ++cursor; skip();
        }
        cursor++;
      } else if (initial === '"') {
        const sp = stringToken(); if (line === 1 && path.length === 1 && headerStringFields.has(path[0]) && sp !== quote(v)) invalid("Noncanonical structural value in the native header.");
      } else {
        do { cursor++; } while (cursor < text.length && !/[\s,}\]]/.test(text[cursor]));
        if (typeof v === "number" && nativeField?.(record.kind, path) === "integer" && (!Number.isSafeInteger(v) || String(v) !== text.slice(start, cursor))) invalid("Native geometry needs an exact safe integer at line " + line + ".");
      }
      return keepSpans ? {start, end: cursor, entries} : null;
    }
    skip(); return scan(record);
  }
  const unavailable = Symbol();
  function projectable(val) {
    if (typeof val === "number" && (!Number.isFinite(val) || Number.isInteger(val) && !Number.isSafeInteger(val)) || typeof val === "string" && /[\ud800-\udfff]/u.test(val)) return unavailable;
    if (Array.isArray(val)) { const out = val.map(projectable); return out.includes(unavailable) ? unavailable : out; }
    if (!object(val)) return val;
    const f = []; for (const [k, part] of Object.entries(val)) { const out = projectable(part); if (out !== unavailable && !/[\ud800-\udfff]/u.test(k)) f.push([k, out]); }
    return Object.fromEntries(f);
  }
  function rewriteRetained(before, next, header, options) {
    const text = before.line, append = (e, prevVal, val) => text.slice(e.begin, e.token.start) + render(e.token, prevVal, val) + text.slice(e.token.end, e.end);
    function render(tok, prev, val) {
      const unchanged = () => text.slice(tok.start, tok.end);
      if (Object.is(prev, val)) return unchanged();
      const keyed = object(prev) && object(val), array = Array.isArray(prev) && Array.isArray(val); if (!keyed && !array) return canonical(val);
      const entries = tok.entries, surviving = [], seen = new Set();
      if (array && prev.length && prev.every(x => typeof x?.id === "string") && val.every(x => typeof x?.id === "string")) {
        const ids = new Map(entries.map(e => [prev[e.key].id, e]));
        if (ids.size === entries.length) return "[" + val.map(x => { const e = ids.get(x.id); return e ? append(e, prev[e.key], x) : canonical(x); }).join(",") + "]";
      }
      for (const e of entries) { if (!own(val, e.key)) continue; seen.add(e.key); surviving.push(append(e, prev[e.key], val[e.key])); }
      if (keyed) {
        const added = [];
        let delta = 0;
        for (const raw of Object.keys(val)) {
          if (seen.has(raw)) continue;
          let name = raw;
          if (hasSurrogate(raw) && /[\ud800-\udfff]/u.test(raw)) name = raw.replace(/[\ud800-\udfff]/gu, () => { delta++; return "\ufffd"; });
          if (seen.has(name)) invalid("Repaired object keys collide: " + JSON.stringify(name) + ".");
          seen.add(name);
          added.push([name, raw]);
        }
        repairs += delta;
        added.sort((a, b) => keyOrder(a[0], b[0]));
        for (const [name, raw] of added) surviving.push(quote(name) + ":" + canonical(val[raw]));
      } else {
        for (let i = 0; i < val.length; i++) if (!seen.has(i)) surviving.push(canonical(val[i]));
      }
      return !surviving.length && !entries.length ? unchanged() : (keyed ? "{" : "[") + surviving.join(",") + (keyed ? "}" : "]");
    }
    const root = before.syntax; return readRow(text.slice(0, root.start) + render(root, before.record, next) + text.slice(root.end, -1), header ? 1 : 2, options);
  }

  // One LZ4 block: src itself where it does not get smaller. expand() tells the two by their length.
  const lz4Seen = new Int32Array(4096);
  function squeeze(src) {
    const n = src.length, out = new Uint8Array(n); let ip = 0, from = 0, op = 0;
    const extra = v => { for (v -= 15; v >= 0; v -= 255) out[op++] = Math.min(v, 255); };
    const put = (back, match) => {
      const lits = ip - from; if (op + lits + lits / 255 + match / 255 + 8 > n) return false;
      out[op++] = Math.min(lits, 15) << 4 | Math.min(match, 15); extra(lits);
      if (lits < 32) for (let i = from; i < ip; i++) out[op++] = src[i]; else { out.set(src.subarray(from, ip), op); op += lits; }
      if (back) { out[op++] = back & 255; out[op++] = back >> 8; extra(match); }
      return true;
    };
    lz4Seen.fill(-1);
    while (ip < n - 12) {
      const h = Math.imul(src[ip] | src[ip + 1] << 8 | src[ip + 2] << 16 | src[ip + 3] << 24, 2654435761) >>> 20, ref = lz4Seen[h]; lz4Seen[h] = ip;
      if (ref < 0 || ip - ref > 65535 || src[ref] !== src[ip] || src[ref + 1] !== src[ip + 1] || src[ref + 2] !== src[ip + 2] || src[ref + 3] !== src[ip + 3]) { ip += 1 + (ip - from >> 6); continue; }
      let len = 4; while (ip + len < n - 5 && src[ref + len] === src[ip + len]) len++;
      if (!put(ip - ref, len - 4)) return src;
      from = ip += len;
    }
    ip = n; return put(0, 0) ? out.slice(0, op) : src;
  }
  function expand(src, length) {
    if (src.length === length) return src;
    const out = new Uint8Array(length); let ip = 0, op = 0;
    const count = v => { if (v === 15) { let b; do v += b = src[ip++]; while (b === 255); } return v; };
    while (ip < src.length) {
      const token = src[ip++], lits = count(token >> 4);
      if (lits < 32) for (let i = 0; i < lits; i++) out[op++] = src[ip++]; else { out.set(src.subarray(ip, ip += lits), op); op += lits; }
      if (ip === src.length) break;
      let from = op - (src[ip] | src[ip + 1] << 8); ip += 2;
      for (let n = count(token & 15) + 4; n > 0; n--) out[op++] = out[from++];
    }
    return out;
  }

  // The rows of a file, sorted by ID, in blocks that the files before and after an edit share. release() packs a block
  // into its bytes on disk. Rows read from a packed block live as long as what reads them: a job that edits many finds
  // each block unpacked once (a WeakRef holds until the job ends), and nothing stays behind it.
  const BLOCK_ROWS = 128, BLOCK_BYTES = 16384, physicalBytes = r => r ? r.bytes + Number(r.crlf) : 0;
  function blockOf(rows) {
    const b = {last: rows.at(-1).id, count: rows.length, bytes: 0, crlf: 0, tailOrder: "", retained: false, kinds: new Set(), rows, view: null, data: null, length: 0, orders: ""};
    for (const r of rows) { b.bytes += r.bytes; if (r.crlf) b.crlf++; if (r.order > b.tailOrder) b.tailOrder = r.order; if (r.retained) b.retained = true; b.kinds.add(r.kind); }
    return b;
  }
  // Even parts, so that a full block that gets one more row leaves room in both; a row larger than a block starts its own.
  function blocksOf(rows) {
    const out = []; let bytes = 0, start = 0, held = 0; for (const r of rows) bytes += r.bytes;
    const parts = Math.ceil(Math.max(rows.length / BLOCK_ROWS, bytes / BLOCK_BYTES)), most = Math.ceil(rows.length / parts);
    for (let i = 0; i < rows.length; i++) {
      if (i > start && (i - start >= most || held >= bytes / parts || rows[i].bytes > BLOCK_BYTES)) { out.push(blockOf(rows.slice(start, i))); start = i; held = 0; }
      held += rows[i].bytes;
    }
    if (rows.length) out.push(blockOf(rows.slice(start))); return out;
  }
  function pack(b) {
    if (b.retained) for (const r of b.rows) r.held = null;
    if (b.retained || !b.rows) return;
    const raw = enc.encode(b.rows.map(r => r.physical).join(""));
    b.orders = b.rows.map(r => r.order).join("\n"); b.length = raw.length; b.data = squeeze(raw); b.rows = null;
  }
  const release = file => { for (const b of get(file).blocks) pack(b); };
  function unpack(b) {
    const text = decode(expand(b.data, b.length)), plain = text.length === b.length, orders = b.orders.split("\n"), out = new Array(b.count);
    for (let i = 0, start = 0; i < b.count; i++) {
      const lf = text.indexOf("\n", start), crlf = text.charCodeAt(lf - 1) === 13, line = text.slice(start, crlf ? lf - 1 : lf);
      const [, kind, id] = /^\{"kind":"([^"\\]+)","id":"([^"\\]+)"/.exec(line) || (r => [, r.kind, r.id])(JSON.parse(line));
      out[i] = new Row(null, line, plain ? line.length + 1 : undefined, {id, kind, order: orders[i]}); out[i].crlf = crlf; start = lf + 1;
    }
    return out;
  }
  const seen = b => b.rows ?? b.view?.deref();
  function rowsOf(b) { let out = seen(b); if (!out) b.view = new WeakRef(out = unpack(b)); return out; }
  // The first item of a sorted list that is not before id.
  function firstFrom(list, id, key) { let lo = 0, hi = list.length; while (lo < hi) { const mid = lo + hi >> 1; if (compare(list[mid][key], id) < 0) lo = mid + 1; else hi = mid; } return lo; }
  function locate(blocks, id) { const b = blocks[firstFrom(blocks, id, "last")]; if (!b) return null; const list = rowsOf(b), r = list[firstFrom(list, id, "id")]; return r.id === id ? r : null; }
  function countBefore(blocks, id) { const at = firstFrom(blocks, id, "last"); let c = at < blocks.length ? firstFrom(rowsOf(blocks[at]), id, "id") : 0; for (let i = 0; i < at; i++) c += blocks[i].count; return c; }
  function* rows(blocks, kinds) { for (const b of blocks) if (!kinds || [...kinds].some(k => b.kinds.has(k))) for (const r of seen(b) ?? unpack(b)) if (!kinds || kinds.has(r.kind)) yield r; }
  function* records(blocks, kinds) { for (const r of rows(blocks, kinds)) yield r.record; }
  const get = file => stored.get(file) || invalid("Expected a parsed native file.");
  function handle(header, blocks, options, policy, opaque) {
    const find = id => id === header.id ? header : locate(blocks, id), sum = key => blocks.reduce((n, b) => n + b[key], 0);
    const file = Object.freeze({
      header: header.record, projectedHeader: header.projected ?? header.record, size: sum("count"), byteLength: header.bytes + sum("bytes"),
      tailOrder: blocks.reduce((tail, b) => b.tailOrder > tail ? b.tailOrder : tail, ""), transport: header.crlf || sum("crlf") ? "crlf" : "lf", readOnly: policy.readOnly, newer: policy.newer,
      unsupportedFeatures: policy.unsupportedFeatures, retainsSyntax: !!header.syntax || blocks.some(b => b.retained),
      get: id => locate(blocks, id)?.record, countRange: (a, b) => countBefore(blocks, b) - countBefore(blocks, a), records: kinds => records(blocks, kinds),
      *projectedRecords() { for (const e of rows(blocks)) yield e.projected ?? e.record; },
      isOpaque: id => opaque.has(id), hasRetainedSyntax: id => !!find(id)?.retained, rawRecord: id => find(id)?.physical,
      projectRecord: id => { const e = find(id); return e && (e.projected ?? e.record); },
    });
    stored.set(file, {header, blocks, options, policy, opaque}); return file;
  }
  function checkedRows(header, entries, options, policy) {
    let past = null; const opaque = new Set(), headerId = header.id, headerKind = header.kind, hasTable = !!header.record.requires?.includes(tableFeature);
    for (const e of entries) {
      const {id, kind} = e;
      if (id === headerId || past !== null && compare(past, id) >= 0) invalid("Native record IDs must be unique and sorted.");
      if (tableKinds.has(kind) && (headerKind !== "schematic" || !hasTable)) invalid("Table records require the notebook.table.v1 schematic feature.");
      if (options.knownKinds && !options.knownKinds.has(kind)) { e.order = ""; opaque.add(id); } past = id;
    }
    return handle(header, blocksOf(entries), options, policy, opaque);
  }
  const parseOptions = opts => ({...opts, knownKinds: opts.knownKinds == null ? null : new Set(opts.knownKinds)});
  function create(header, data = [], options = {}) {
    const explicit = documentKinds.has(header?.kind) && header.formatVersion === FORMAT && header.requires === undefined;
    const entries = Array.from(data, writeRow).sort((a, b) => compare(a.id, b.id));
    if (header?.kind === "project") { const v = manifestVersion(header, entries, e => e.record); if (v !== header.formatVersion) header = {...header, formatVersion: v}; }
    const head = writeRow(explicit ? {...header, requires: []} : header); if (head.bytes > headerLimit) invalid("The native file header is too large.");
    const settings = parseOptions(options), policy = checkHeader(head.record, settings);
    if (policy.unsupportedFeatures.length) throw new FormatError("unsupported-feature", "Unsupported required feature " + policy.unsupportedFeatures[0].token + ".");
    return checkedRows(head, entries, settings, policy);
  }
  function decode(input) {
    if (typeof input === "string") return input;
    if (!ArrayBuffer.isView(input) && !(input instanceof ArrayBuffer)) invalid("Expected native project bytes.");
    try { return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(input); } catch { invalid("The native file is not valid UTF-8."); }
  }
  function splitHeader(input) {
    const str = typeof input === "string";
    if (!str) input = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : input instanceof ArrayBuffer ? new Uint8Array(input) : invalid("Expected native project bytes.");
    const limit = str ? input.slice(0, headerLimit) : input.subarray(0, headerLimit), lf = limit.indexOf(str ? "\n" : 10);
    if (lf === -1) invalid("A native file needs a bounded first-line header and final LF.");
    const header = str ? limit.slice(0, lf) : decode(limit.subarray(0, lf));
    if (header.charCodeAt(0) === 0xfeff || byteLength(header) >= headerLimit) invalid("A native file needs a bounded UTF-8 header without a BOM.");
    return {header, ended: str ? input.endsWith("\n") : input.at(-1) === 10, body: str ? [input.slice(lf + 1)] : pieces(input.subarray(lf + 1))};
  }
  // Text in pieces of whole lines, so that no text of the whole file is ever held.
  function* pieces(bytes) { for (let at = 0, end; at < bytes.length; at = end) { end = bytes.indexOf(10, Math.min(at + 1048576, bytes.length) - 1) + 1; yield decode(bytes.subarray(at, end)); } }
  function parse(input, {onDecoded, ...options} = {}) {
    const settings = parseOptions(options), parts = splitHeader(input), crlfHeader = parts.header.endsWith("\r");
    const header = readRow(crlfHeader ? parts.header.slice(0, -1) : parts.header, 1, settings); header.crlf = crlfHeader;
    const policy = checkHeader(header.record, settings);
    if (!settings.knownKinds && settings.kindsByFile && own(settings.kindsByFile, header.record.kind)) settings.knownKinds = new Set(settings.kindsByFile[header.record.kind]);
    if (!parts.ended) invalid("A native file needs final LF.");
    onDecoded?.(parts.header); const entries = [];
    for (const text of parts.body) {
      onDecoded?.(text);
      for (let start = 0; start < text.length;) {
        const lf = text.indexOf("\n", start), crlf = text.charCodeAt(lf - 1) === 13;
        const v = readRow(text.slice(start, crlf ? lf - 1 : lf), entries.length + 2, settings); v.crlf = crlf; entries.push(v); start = lf + 1;
      }
    }
    return checkedRows(header, entries, settings, policy);
  }
  function* lines(file, physical = false) { const {header, blocks} = get(file); yield physical ? header.physical : header.line; for (const r of rows(blocks)) yield physical ? r.physical : r.line; }
  function rowTokens(file, id) { const {header, blocks} = get(file), e = header.id === id ? header : locate(blocks, id); return e ? freeze({text: e.physical, ...(e.syntax ?? retainedSyntax(e.line, e.record, e === header ? 1 : 2))}) : null; }
  function serializeRows(file, physical) {
    const {header, blocks} = get(file), form = physical ? "physical" : "line", first = enc.encode(header[form]);
    const out = new Uint8Array(blocks.reduce((n, b) => n + b.bytes + (physical ? b.crlf : 0), first.length)); out.set(first); let at = first.length;
    for (const b of blocks) { const part = b.data && (physical || !b.crlf) ? expand(b.data, b.length) : enc.encode((seen(b) ?? unpack(b)).map(r => r[form]).join("")); out.set(part, at); at += part.length; }
    return out;
  }
  const addSplice = (splices, offset, remove, insert) => { const last = splices.at(-1); if (last && last.offset + last.remove === offset) { last.remove += remove; last.insert += insert; } else splices.push({offset, remove, insert}); };
  function applyDelta(file, {put = [], remove = [], header, featureChange} = {}) {
    const base = get(file); if (file.readOnly) readonly("This native file is read-only.");
    const proposed = header ?? file.header, wantsTable = proposed.requires?.includes(tableFeature) === true, changedFeature = wantsTable !== (file.header.requires?.includes(tableFeature) === true);
    if (!changedFeature && (proposed.formatVersion !== file.header.formatVersion || proposed.tableBaseVersion !== file.header.tableBaseVersion)) invalid("The edit cannot change the owner identity or format.");
    let versionRecords = put;
    if (changedFeature && !wantsTable && proposed.kind === "project") { const rep = new Set([...remove, ...put.map(r => r.id)]); versionRecords = [...put, ...Array.from(file.records()).filter(r => !rep.has(r.id))]; }
    const formatVersion = manifestVersion(proposed, versionRecords); if (formatVersion !== proposed.formatVersion) header = {...proposed, formatVersion};
    const head = header === undefined ? base.header : base.header.syntax ? rewriteRetained(base.header, header, true, base.options) : writeRow(header);
    if (head !== base.header) head.crlf = base.header.crlf;
    if (head.bytes > headerLimit) invalid("The native file header is too large.");
    if (changedFeature) {
      const exp = withTable(file.header, wantsTable);
      if (featureChange !== tableFeature || manifestVersion(exp, versionRecords) !== head.record.formatVersion || exp.tableBaseVersion !== head.record.tableBaseVersion ||
          canonical(exp.requires || []) !== canonical(head.record.requires || []) || canonical(exp.readerRequires || {}) !== canonical(head.record.readerRequires || {}))
        invalid("The table upgrade needs explicit native feature authorization.");
    }
    if (head.record.id !== file.header.id || head.record.kind !== file.header.kind || head.record.formatVersion !== formatVersion) invalid("The edit cannot change the owner identity or format.");
    const policy = head.text === base.header.text ? base.policy : checkHeader(head.record, base.options); if (policy.readOnly) readonly("The edited header requires a newer reader.");
    const replacements = new Map();
    for (const id of remove) { if (typeof id !== "string" || !id || id === file.header.id) invalid("Invalid removed record ID."); replacements.set(id, null); }
    for (const rec of put) {
      recordIdentity(rec); const {id, kind} = rec;
      if (id === file.header.id || replacements.has(id)) invalid("The patch repeats a record ID.");
      if (tableKinds.has(kind) && (head.record.kind !== "schematic" || !head.record.requires?.includes(tableFeature))) invalid("Table records require the notebook.table.v1 schematic feature.");
      if (base.options.knownKinds && !base.options.knownKinds.has(kind)) readonly("The record kind cannot be authored.");
      const prior = locate(base.blocks, id), updated = prior?.syntax ? rewriteRetained(prior, rec, false, base.options) : writeRow(rec);
      updated.crlf = (prior ?? base.header).crlf; replacements.set(id, updated);
    }
    const headerChanged = head.text !== base.header.text, splices = []; if (headerChanged) addSplice(splices, 0, physicalBytes(base.header), head.physical);
    const ids = Array.from(replacements.keys()).sort(compare), blocks = []; let offset = physicalBytes(base.header), changedRows = 0, at = 0;
    for (const [i, b] of (base.blocks.length ? base.blocks : [null]).entries()) {
      const until = i + 1 < base.blocks.length ? b.last : null, mine = () => at < ids.length && (until === null || compare(ids[at], until) <= 0);
      if (!mine()) { if (b) { blocks.push(b); offset += b.bytes + b.crlf; } continue; }
      const old = b ? rowsOf(b) : [], next = [], before = changedRows; let r = 0;
      const keep = () => { offset += physicalBytes(old[r]); next.push(old[r++]); };
      for (; mine(); at++) {
        const id = ids[at], after = replacements.get(id); if (base.opaque.has(id)) readonly("This record requires a newer reader.");
        while (r < old.length && compare(old[r].id, id) < 0) keep();
        const prior = old[r]?.id === id ? old[r] : null; if (prior?.text === after?.text) { if (prior) keep(); continue; }
        addSplice(splices, offset, physicalBytes(prior), after?.physical ?? ""); changedRows++;
        if (prior) { offset += physicalBytes(prior); r++; } if (after) next.push(after);
      }
      while (r < old.length) keep();
      if (changedRows === before) { if (b) blocks.push(b); } else blocks.push(...blocksOf(next));
    }
    if (changedFeature && !head.record.requires?.includes(tableFeature) && head.record.kind === "schematic" && blocks.some(b => [...tableKinds].some(k => b.kinds.has(k))))
      invalid("Remove all of the owned table records before removing notebook.table.v1.");
    if (!headerChanged && !changedRows) return {file, splices: [], physicalSplices: [], changedRows, headerChanged};
    return {file: handle(head, blocks, base.options, policy, base.opaque), splices: file.transport === "lf" ? splices : null, physicalSplices: splices, changedRows, headerChanged};
  }
  const pathKey = path => ascii.test(path) ? path.toLowerCase() : Array.from(path, ch => ch === "\u0131" ? ch : ch === "\u00df" || ch === "\u1e9e" ? "ss" : ch.toUpperCase().toLowerCase()).join("").normalize("NFC");
  function portablePath(path) {
    if (typeof path !== "string" || !ascii.test(path) && path !== path.normalize("NFC") || /[\\<>:"|?*\u0000-\u001f\u007f-\u009f]|[\ud800-\udfff]/u.test(path)) invalid("Invalid portable project path.");
    const parts = path.split("/");
    for (const [i, comp] of parts.entries()) {
      if (!comp || /[. ]$/.test(comp) || pathKey(comp) === ".git" || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(comp)) invalid("Invalid portable project path component.");
      if (i < parts.length - 1 && /\.(?:wsch|wpcb|wdraw|wpanel|wlib)$/i.test(comp)) invalid("A native document path cannot be used as a directory.");
    }
    return path;
  }
  function memberPath(path) { portablePath(path); const sep = path.indexOf("/"); if (pathKey(sep < 0 ? path : path.slice(0, sep)) === ".waffle" && !path.startsWith(".waffle/imports/")) invalid("Private paths are outside the version closure."); return path; }
  const MEMBER_KINDS = {library: ["library", ".wlib", "libraries/"], layoutBlock: ["block", ".wblock", "libraries/"], importIndex: ["import-index", "", ".waffle/imports/"]};
  function manifestMembers(manifest) {
    if (manifest.header.kind !== "project") invalid("Expected a project manifest.");
    const result = [], seen = new Set(), tables = manifest.header.requires?.includes(tableFeature) === true; let hasTable = false;
    for (const rec of manifest.records()) {
      const {kind, id, path, docKind, name, order} = rec; let type, suffix, prefix = "", fileKind;
      if (kind === "document") {
        type = docKind; suffix = own(documentSuffix, docKind) && documentSuffix[docKind];
        if (typeof name !== "string" || !name) invalid("Invalid manifest document reference.");
        if (!suffix) { if (!manifest.newer || typeof docKind !== "string" || !docKind || fileKinds.has(docKind)) invalid("Invalid manifest document reference."); type = "opaque"; fileKind = docKind; }
      } else if (own(MEMBER_KINDS, kind)) [type, suffix, prefix] = MEMBER_KINDS[kind]; else continue;
      memberPath(path);
      if (suffix && !path.endsWith(suffix) || kind === "document" && suffix && path.slice(path.lastIndexOf("/") + 1, -suffix.length) !== name || prefix && !path.startsWith(prefix)) invalid("Invalid manifest member path.");
      const key = pathKey(path);
      if (seen.has(key)) { if (kind === "document") throw new FormatError("duplicate-name", "The name " + name + " is taken by another document. Rename one of them."); invalid("Duplicate manifest member path " + path + "."); }
      seen.add(key);
      if (Array.isArray(rec.requires) && rec.requires.includes(tableFeature)) { if (!tables || kind !== "document" || type !== "schematic") invalid("The table member has no matching project requirement."); hasTable = true; }
      result.push(Object.freeze({path, id, kind: type, ...(fileKind && {fileKind}), ...(name !== undefined && {name}), ...(order !== undefined && {order})}));
    }
    if (tables && !hasTable) invalid("The table project needs a declared schematic owner.");
    return result;
  }
  function sha256(input) {
    if (!globalThis.WaffleSourceFile && typeof importScripts === "function") importScripts("../../kernel/format2/source-file.js");
    // @ts-ignore CommonJS callers may load format-2-model without preloading source-file.js.
    if (!globalThis.WaffleSourceFile && typeof require === "function") require("./source-file.js");
    return globalThis.WaffleSourceFile.sha256(input);
  }
  const checkDigest = d => { if (typeof d !== "string" || !digestRE.test(d)) invalid("Expected a lowercase SHA-256 digest."); return d; };
  const digestBytes = d => { checkDigest(d); const b = new Uint8Array(32); for (let i = 0; i < 32; i++) b[i] = Number.parseInt(d.slice(2 * i, 2 * i + 2), 16); return b; };
  function projectDigest(manifest, members) {
    const prefix = enc.encode("WAFFLE-PROJECT-V1\0"), body = serializeRows(manifest, false), required = manifestMembers(manifest), seen = new Set(), paths = new Set();
    let length = prefix.length + 16 + body.length;
    const entries = Array.from(members, ({path, sha256: digest}) => {
      const name = enc.encode(memberPath(path)), key = pathKey(path); if (seen.has(key)) invalid("Duplicate project member path.");
      seen.add(key); paths.add(path); length += 4 + name.length + 32; return {path, name, digest: digestBytes(digest)};
    }).sort((a, b) => compare(a.path, b.path));
    for (const ref of required) if (!paths.has(ref.path)) throw new FormatError("missing-member", "Missing project member " + ref.path + ".");
    const framed = new Uint8Array(length), view = new DataView(framed.buffer); let at = 0;
    const put = b => { framed.set(b, at); at += b.length; }, u32 = v => { view.setUint32(at, v); at += 4; }, u64 = v => { u32(Math.floor(v / 0x100000000)); u32(v >>> 0); };
    put(prefix); u64(body.length); put(body); u64(entries.length);
    for (const e of entries) { u32(e.name.length); put(e.name); put(e.digest); }
    return sha256(framed);
  }
  const checkFileId = (kind, id) => { recordIdentity({kind, id}); if (byteLength(id) > 1024) invalid("The native file ID is too long."); };
  return Object.freeze({FORMAT, textRepairs, textRepairNote, repairText, repairKeys, commitTextRepairs, hasSurrogate, recordIdentity, checkFileId, tableFeature, withTable, tableReference, documentSuffix, headerKinds,
    isOptionalManifestKind: k => own(manifestAdditions, k), FormatError, compare, canonical, written, portablePath, memberPath, pathKey,
    sha256, checkDigest, readVersion, checkMemberVersion, unsupportedMessage, decodeText: decode, parse, create, release, applyDelta,
    edit: (file, delta) => applyDelta(file, delta).file, lines, rowTokens, serialize: f => serializeRows(f, false), serializePhysical: f => serializeRows(f, true),
    manifestMembers, projectDigest});
})();
