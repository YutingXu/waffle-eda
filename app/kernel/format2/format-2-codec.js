"use strict";
// Canonical Format 2.0 bytes and immutable, byte-indexed owner rows.
globalThis.WaffleFormat2 = (() => {
  const FORMAT = "2.0";
  const tableFeature = "notebook.table.v1";
  const tableKinds = new Set(["notebookTable","tableRow","tableColumn","tableCell","tableMerge"]);
  function withTable(header, enabled) {
    const required = header.requires || [], already = required.includes(tableFeature);
    if (enabled === already) return header;
    if (!["schematic","project"].includes(header.kind) || !["2.0","2.1"].includes(header.formatVersion) ||
        header.compatibleWith !== undefined ||
        enabled && header.formatVersion==="2.1" && !required.length && header.kind!=="project")
      throw new FormatError("unsupported-version","The existing owner format cannot safely change its table feature.");
    const next = {...header,requires:enabled ? [...required,tableFeature].sort(compare) : required.filter(f => f !== tableFeature)};
    const readerRequires = {...next.readerRequires};
    if (enabled) {
      next.formatVersion = "2.1";
      if (header.formatVersion === "2.1" && !required.length) next.tableBaseVersion = "2.1";
      if (own(header, "requires")) readerRequires[tableFeature] = "2.1";
    } else {
      delete readerRequires[tableFeature];
      if (!next.requires.length) {
        // Apricot emitted both forms. Retain the old header's spelling across an upgrade and Undo.
        if (!own(header.readerRequires ?? {}, tableFeature)) delete next.requires;
        next.formatVersion = header.tableBaseVersion ?? FORMAT;
      }
      delete next.tableBaseVersion;
    }
    if (Object.keys(readerRequires).length) next.readerRequires = readerRequires;
    else delete next.readerRequires;
    return next;
  }
  function tableReference(reference, file) {
    const enabled = file.header.requires?.includes(tableFeature) === true;
    if ((reference.requires?.includes(tableFeature) === true) === enabled) return reference;
    const next = {...reference}, required = (next.requires ?? []).filter(feature => feature !== tableFeature);
    if (enabled) required.push(tableFeature);
    if (required.length) next.requires = required.sort(compare);
    else delete next.requires;
    return next;
  }
  const documentSuffix = Object.freeze({schematic: ".wsch", pcb: ".wpcb", drawing: ".wdraw", panel: ".wpanel"});
  const documentKinds = new Set([...Object.keys(documentSuffix), "library"]);
  const manifestAdditions = Object.freeze({savedQuery:1, link:1, linkAnchor:1, savedView:1, slide:1,
    datasheetRef:1, datasheetAnnotation:1});
  const continuationFeature = "continuation-parts-v1";
  const headerLimit = 64 * 1024;
  const headerStringFields = new Set(["kind", "id", "formatVersion", "compatibleWith", "tableBaseVersion"]);
  const headerFields = new Set([...headerStringFields, "requires", "readerRequires"]);
  const headerKinds = Object.freeze(["project", ...Object.keys(documentSuffix), "library", "block", "snapshot", "import-index"]);
  const fileKinds = new Set(headerKinds);
  const digestRE = /^[0-9a-f]{64}$/;
  const ascii = /^[\x00-\x7f]*$/;
  const escapedOrNonASCII = /[\u0000-\u001f\\\u007f-\uffff]/;
  const utf8Encode = new TextEncoder();
  const utf8Decode = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
  const stored = new WeakMap();
  const own = (obj, key) => Object.hasOwn(obj, key);
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

  class FormatError extends Error {
    constructor(code, message) { super(message); this.name = "FormatError"; this.code = code; }
  }
  function invalid(message) { throw new FormatError("invalid-format", message); }
  function readonly(message) { throw new FormatError("read-only-format", message); }

  // UTF-8 byte order agrees with Unicode scalar order for valid strings.
  function compare(a, b) {
    if (a === b) return 0;
    const minLen = a.length < b.length ? a.length : b.length;
    let surrogate = false;
    for (let i = 0; i < minLen; i++) {
      const ac = a.charCodeAt(i), bc = b.charCodeAt(i);
      if (ac === bc) continue;
      if (ac < 0xd800 && bc < 0xd800) return ac < bc ? -1 : 1;
      surrogate = true;
      break;
    }
    if (!surrogate) return a.length < b.length ? -1 : 1;
    for (let ai = 0, bi = 0; ai < a.length && bi < b.length;) {
      const ac = a.codePointAt(ai), bc = b.codePointAt(bi);
      if (ac !== bc) return ac < bc ? -1 : 1;
      ai += ac > 0xffff ? 2 : 1;
      bi += bc > 0xffff ? 2 : 1;
    }
    return a.length < b.length ? -1 : 1;
  }
  const keyRank = key => key === "kind" ? 0 : key === "formatVersion" ? 1 : key === "id" ? 2 : 3;
  function keyOrder(a, b) { return keyRank(a) - keyRank(b) || compare(a, b); }
  // An object's keys in their written order. Most records have them in it already, and a sort makes copies.
  function writtenKeys(value) {
    const keys = Object.keys(value);
    for (let i = 1; i < keys.length; i++) if (keyOrder(keys[i - 1], keys[i]) > 0) return keys.sort(keyOrder);
    return keys;
  }
  // Text can reach a save with half of a surrogate pair: an importer that decodes damaged UTF-16, a cut by
  // code unit, or a client's JSON escape. UTF-8 cannot hold it, so it is written as U+FFFD rather than
  // refusing the whole save; textRepairs() counts the replacements for the save report.
  let repairs = 0;
  const textRepairs = () => repairs;
  const textRepairNote = n => n + (n === 1 ? " character was" : " characters were") + " half of a Unicode pair and saved as \ufffd.";
  const SURROGATE_UNIT = /[\ud800-\udfff]/;
  const repaired = value => SURROGATE_UNIT.test(value) && /[\ud800-\udfff]/u.test(value) ? value.replace(/[\ud800-\udfff]/gu, () => { repairs++; return "\ufffd"; }) : value;
  function quote(value) {
    if (!/["\\\u0000-\u001f\u2028\u2029\ud800-\udfff]/u.test(value)) return '"' + value + '"';
    value = repaired(value);
    if (!/["\\\u0000-\u001f\u2028\u2029]/.test(value)) return '"' + value + '"';
    return '"' + value.replace(/["\\\u0000-\u001f\u2028\u2029]/g, ch => {
      if (ch === '"' || ch === "\\") return "\\" + ch;
      return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    }) + '"';
  }
  function canonical(value, depth = 0) {
    const parts = [];
    write(value, depth, parts);
    return parts.join("");
  }
  // One list for the whole text: joined or appended at each level, nested text is copied or held again at every depth.
  function write(value, depth, parts) {
    if (depth > 512) invalid("A format record is nested too deeply.");
    if (value === null) { parts.push("null"); return; }
    switch (typeof value) {
      case "string": parts.push(quote(value)); return;
      case "boolean": parts.push(value ? "true" : "false"); return;
      case "number":
        if (!Number.isSafeInteger(value)) invalid("Native JSON numbers must be safe integers.");
        parts.push(value || 0);
        return;
      case "object":
        if (Array.isArray(value)) {
          parts.push("[");
          for (let i = 0; i < value.length; i++) {
            if (i) parts.push(",");
            write(value[i], depth + 1, parts);
          }
          parts.push("]");
          return;
        }
        if (object(value)) {
          let next = "{";
          for (const key of writtenKeys(value)) {
            parts.push(next, quote(key), ":");
            write(value[key], depth + 1, parts);
            next = ",";
          }
          parts.push(next === "{" ? "{}" : "}");
          return;
        }
    }
    invalid("A native value must be JSON.");
  }
  function freeze(value) {
    if (value !== null && typeof value === "object") {
      for (const v of Object.values(value)) freeze(v);
      Object.freeze(value);
    }
    return value;
  }
  function readVersion(version) {
    const match = typeof version === "string" && /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.exec(version);
    if (!match) invalid("Invalid formatVersion.");
    return [+match[1], +match[2]];
  }
  const [currentMajor, currentMinor] = readVersion(FORMAT);
  function manifestVersion(header, records, projectRecord = row => row) {
    if (header.kind !== "project") return header.formatVersion;
    const [major, minor] = readVersion(header.formatVersion);
    if (major !== currentMajor) return header.formatVersion;
    let required = minor;
    for (const row of records) {
      const kind = projectRecord(row)?.kind;
      if (own(manifestAdditions, kind)) required = Math.max(required, manifestAdditions[kind]);
    }
    return required === minor ? header.formatVersion : major + "." + required;
  }
  // Archived snapshot members retain their own versions. This comparison is for live references.
  function checkMemberVersion(manifest, member) {
    const [rootMajor, rootMinor] = readVersion(manifest.header.formatVersion);
    const [major, minor] = readVersion(member.header.formatVersion);
    if (major !== rootMajor) throw new FormatError("invalid-member", "The live member and its manifest use different native major versions.");
    if (minor > rootMinor) throw new FormatError("invalid-member", "The manifest version is lower than its member.");
    const required = member.header.requires?.includes(tableFeature) === true;
    const reference = manifest.get(member.header.id);
    if (required !== (Array.isArray(reference?.requires) && reference.requires.includes(tableFeature)) ||
        required && !manifest.header.requires?.includes(tableFeature))
      throw new FormatError("invalid-member", "The table owner and its manifest declaration disagree.");
  }
  function recordIdentity(record, opaque = false) {
    if (!object(record) || typeof record.kind !== "string" || !record.kind ||
        typeof record.id !== "string" || !record.id || /[\ud800-\udfff]/u.test(record.id) || /[\ud800-\udfff]/u.test(record.kind)) {
      invalid("Every native record needs a kind and an ID.");
    }
    if (!opaque && record.order !== undefined && (typeof record.order !== "string" || !/^[0-9A-Za-z]*[1-9A-Za-z]$/.test(record.order))) {
      invalid("Invalid persisted order key.");
    }
  }
  function checkHeader(header, options) {
    recordIdentity(header);
    if (byteLength(header.id) > 1024) invalid("The native file ID is too long.");
    const [major, minor] = readVersion(header.formatVersion);
    if (options.kind !== undefined && options.kind !== header.kind) invalid("The file kind differs from its reference.");
    if (options.id !== undefined && options.id !== header.id) invalid("The file ID differs from its reference.");
    if (header.compatibleWith !== undefined) readVersion(header.compatibleWith);
    const declaredSubset = header.compatibleWith === FORMAT;
    if (major < currentMajor || major > currentMajor && !declaredSubset) {
      throw new FormatError("unsupported-version", "Unsupported native format " + header.formatVersion + ".");
    }
    const table = Array.isArray(header.requires) && header.requires.includes(tableFeature);
    if (table && (!["project","schematic"].includes(header.kind) || major !== 2 || minor < 1 || header.compatibleWith !== undefined))
      invalid("The notebook table feature needs a guarded native 2.1 schematic or manifest.");
    const qualifiedTable = table && minor === 1 &&
      (header.readerRequires?.[tableFeature] === undefined || header.readerRequires[tableFeature] === "2.1");
    if (header.tableBaseVersion !== undefined &&
        (!qualifiedTable || header.kind !== "project" || header.tableBaseVersion !== "2.1"))
      invalid("Only an upgraded table project can declare its preserved native 2.1 base.");
    const newer = major > currentMajor || minor > (qualifiedTable ? 1 : currentMinor);
    const opaque = !fileKinds.has(header.kind);
    if (opaque && (!newer || options.opaque !== true)) invalid("Unknown native file kind " + header.kind + ".");
    if (header.kind === "project" && (typeof header.name !== "string" || !header.name)) invalid("The project header needs a name.");
    const features = new Set(options.features);
    if (qualifiedTable) features.add(tableFeature);
    else if (table) features.delete(tableFeature);
    const required = header.requires === undefined ? [] : header.requires;
    if (!Array.isArray(required) || required.some(v => typeof v !== "string" || !v || /[\ud800-\udfff]/u.test(v))) {
      invalid("Invalid required feature list.");
    }
    const requiredSet = new Set(required);
    if (requiredSet.size !== required.length) invalid("Invalid required feature list.");
    const readerRequires = header.readerRequires;
    if (readerRequires !== undefined) {
      if (!object(readerRequires) || Object.keys(readerRequires).some(token => !requiredSet.has(token))) {
        invalid("Invalid required reader versions.");
      }
      for (const version of Object.values(readerRequires)) readVersion(version);
    }
    const requirement = token => Object.freeze({token,
      minimumReaderVersion: readerRequires && own(readerRequires, token) ? readerRequires[token] : null});
    if (requiredSet.has(continuationFeature)) {
      throw new FormatError("unsupported-feature", featureMessage(requirement(continuationFeature), header.formatVersion));
    }
    const unsupportedFeatures = Object.freeze(required.filter(token => !features.has(token)).map(requirement));
    return {newer, readOnly: opaque || major > currentMajor || unsupportedFeatures.length > 0, unsupportedFeatures};
  }
  function featureMessage({token, minimumReaderVersion}, formatVersion) {
    return "Unsupported required feature " + token + ". " + (minimumReaderVersion ?
      "A reader supporting native format " + minimumReaderVersion + " is required." : "The file declares native format " + formatVersion + ".");
  }
  function unsupportedMessage(file) {
    return (file.unsupportedFeatures ?? []).map(requirement => featureMessage(requirement,file.header.formatVersion)).join(" ");
  }
  function byteLength(line) { return ascii.test(line) ? line.length : utf8Encode.encode(line).byteLength; }
  // One line of a file: its text without the delimiter, and its record. A released file packs canonical blocks
  // into LZ4-compressed UTF-8 bytes and unpacks only the blocks a lookup or delta touches.
  class Row {
    constructor(record, text, bytes = byteLength(text) + 1) {
      this.held = record;
      this.text = text;
      this.bytes = bytes;
      this.id = record ? record.id : "";
      this.kind = record ? record.kind : "";
      this.order = record ? record.order : undefined;
      this.orderKnown = record !== null;
      this.crlf = false;
    }
    get record() { return this.held ?? freeze(JSON.parse(this.text)); }
    get line() { return this.text + "\n"; }
    get physical() { return this.text + (this.crlf ? "\r\n" : "\n"); }
  }
  function row(record, text) { return new Row(freeze(record), text); }
  function writeRow(record) {
    recordIdentity(record);
    const text = canonical(record);
    return row(JSON.parse(text), text);
  }
  // A record as a reader of its file has it: JSON.parse(canonical(record)), without the text. An array that is the same
  // written as it is given is not copied.
  function written(record) { recordIdentity(record); return asWritten(record, 0); }
  function asWritten(value, depth) {
    if (depth > 512) invalid("A format record is nested too deeply.");
    if (typeof value === "string") return repaired(value);
    if (typeof value === "number" && Number.isSafeInteger(value)) return value || 0;
    if (value === null || typeof value === "boolean") return value;
    if (Array.isArray(value)) {
      let copy = value;
      for (let i = 0; i < value.length; i++) {
        const part = asWritten(value[i], depth + 1);
        if (copy === value && !Object.is(part, value[i])) copy = value.slice(0, i);
        if (copy !== value) copy[i] = part;
      }
      return copy;
    }
    if (!object(value)) { canonical(value, depth); invalid("A native value must be JSON."); } // canonical names what is wrong with it
    const copy = {};
    for (const key of writtenKeys(value)) {
      const name = repaired(key), part = asWritten(value[key], depth + 1);
      if (name === "__proto__") Object.defineProperty(copy, name, {value: part, writable: true, enumerable: true, configurable: true});
      else copy[name] = part;
    }
    return copy;
  }
  function isCompactASCII(value, doFreeze, depth = 0) {
    if (depth > 512) return false;
    if (typeof value === "number") return Number.isSafeInteger(value);
    if (value === null || typeof value !== "object") return true;
    if (Array.isArray(value)) {
      for (const element of value) if (!isCompactASCII(element, doFreeze, depth + 1)) return false;
    } else {
      let previous = "", previousRank = -1;
      for (const key of Object.keys(value)) {
        const rank = keyRank(key);
        if (previousRank > rank || previousRank === rank && previous >= key ||
            !isCompactASCII(value[key], doFreeze, depth + 1)) return false;
        previous = key;
        previousRank = rank;
      }
    }
    if (doFreeze) Object.freeze(value);
    return true;
  }
  const unknownKind = (record, options) => options.knownKinds && !options.knownKinds.has(record?.kind);
  function readRow(text, index, options, releaseRow = false) {
    let record;
    try { record = JSON.parse(text); } catch { invalid("Invalid JSON at line " + index + "."); }
    const opaque = index !== 1 && unknownKind(record, options);
    recordIdentity(record, opaque);
    // For sorted, unescaped ASCII, the engine uses our exact compact encoding.
    // Retain the full encoder for escapes, Unicode and integer-index property enumeration.
    // Each row holds a text of its own: a slice would keep the whole file's text in memory.
    let kept;
    if (!escapedOrNonASCII.test(text) && isCompactASCII(record, !releaseRow) && (kept = JSON.stringify(record)) === text) {
      const entry = new Row(releaseRow ? null : record, kept, kept.length + 1);
      if (releaseRow) { entry.id = record.id; entry.kind = record.kind; entry.order = record.order; entry.orderKnown = true; }
      return entry;
    }
    const retain = opaque || typeof options.nativeField === "function";
    try {
      if ((kept = canonical(record)) === text) {
        const entry = new Row(releaseRow ? null : freeze(record), kept);
        if (releaseRow) { entry.id = record.id; entry.kind = record.kind; entry.order = record.order; entry.orderKnown = true; }
        return entry;
      }
    } catch (error) {
      if (!retain || error?.code !== "invalid-format") throw error;
    }
    if (!retain) invalid("Noncanonical native JSON at line " + index + ".");
    const syntax = retainedSyntax(text, record, index, opaque ? null : options.nativeField, !opaque);
    return Object.assign(row(record, JSON.parse(JSON.stringify(text))),
      {retained:true, syntax, projected: opaque ? null : freeze(projectable(record))});
  }

  // Parse only the already-validated line to locate raw JSON tokens. The ordinary
  // canonical path needs no spans. An escaped key must be unique after decoding.
  function retainedSyntax(text, record, line, nativeField, keepSpans = true) {
    let cursor = 0;
    const path = [];
    const skip = () => { while (/^[ \t\r]$/.test(text[cursor] ?? "")) cursor++; };
    function stringToken() {
      const begin = cursor++;
      while (text[cursor] !== '"') cursor += text[cursor] === "\\" ? 2 : 1;
      return text.slice(begin, ++cursor);
    }
    function scan(value) {
      if (path.length > 512) invalid("A format record is nested too deeply.");
      const start = cursor, initial = text[cursor];
      let entries = null;
      if (initial === "{" || initial === "[") {
        const keyed = initial === "{", end = keyed ? "}" : "]", seen = keyed ? new Set() : null;
        if (keepSpans) entries = [];
        cursor++;
        let begin = cursor, index = 0;
        skip();
        while (text[cursor] !== end) {
          const spelling = keyed ? stringToken() : null;
          const key = keyed ? JSON.parse(spelling) : index++;
          if (keyed) {
            if (seen.has(key)) invalid("Noncanonical native JSON at line " + line + ": duplicate key.");
            if (line === 1 && path.length === 0 && headerFields.has(key) && spelling !== quote(key)) {
              invalid("Noncanonical structural field in the native header.");
            }
            seen.add(key);
            skip(); cursor++; skip();
          }
          path.push(key);
          const token = scan(value[key]);
          path.pop();
          skip();
          if (keepSpans) entries.push({key, begin, end:cursor, token});
          if (text[cursor] === end) break;
          begin = ++cursor;
          skip();
        }
        cursor++;
      } else if (initial === '"') {
        const spelling = stringToken();
        if (line === 1 && path.length === 1 && headerStringFields.has(path[0]) && spelling !== quote(value)) {
          invalid("Noncanonical structural value in the native header.");
        }
      }
      else {
        do { cursor++; } while (cursor < text.length && !/[\s,}\]]/.test(text[cursor]));
        if (typeof value === "number" && nativeField?.(record.kind, path) === "integer" &&
            (!Number.isSafeInteger(value) || String(value) !== text.slice(start, cursor))) {
          invalid("Native geometry needs an exact safe integer at line " + line + ".");
        }
      }
      return keepSpans ? {start, end:cursor, entries} : null;
    }
    skip();
    return scan(record);
  }

  // An editor projection cannot safely use a JSON number beyond its numeric
  // range or an unpaired surrogate. The corresponding raw token remains stored.
  const unavailable = Symbol();
  function projectable(value) {
    if (typeof value === "number" && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) ||
        typeof value === "string" && /[\ud800-\udfff]/u.test(value)) return unavailable;
    if (Array.isArray(value)) {
      const projected = value.map(projectable);
      return projected.includes(unavailable) ? unavailable : projected;
    }
    if (!object(value)) return value;
    const fields = [];
    for (const [key, part] of Object.entries(value)) {
      const projected = projectable(part);
      if (projected !== unavailable && !/[\ud800-\udfff]/u.test(key)) fields.push([key,projected]);
    }
    return Object.fromEntries(fields);
  }

  function rewriteRetained(before, next, header, options) {
    const text = before.line;
    const append = (entry, previous, value) => text.slice(entry.begin, entry.token.start) +
      render(entry.token, previous, value) + text.slice(entry.token.end, entry.end);
    function render(token, previous, value) {
      const unchanged = () => text.slice(token.start, token.end);
      if (Object.is(previous, value)) return unchanged();
      const keyed = object(previous) && object(value), array = Array.isArray(previous) && Array.isArray(value);
      if (!keyed && !array) return canonical(value);
      const entries = token.entries, surviving = [], seen = new Set();
      if (array && previous.length && previous.every(item => typeof item?.id === "string") &&
          value.every(item => typeof item?.id === "string")) {
        const identities = new Map(entries.map(entry => [previous[entry.key].id, entry]));
        if (identities.size === entries.length) return "[" + value.map(item => {
          const entry = identities.get(item.id);
          return entry ? append(entry, previous[entry.key], item) : canonical(item);
        }).join(",") + "]";
      }
      for (const entry of entries) {
        const {key} = entry;
        if (!own(value, key)) continue;
        seen.add(key);
        surviving.push(append(entry, previous[key], value[key]));
      }
      const added = (array ? Array.from(value, (_, index) => index) : Object.keys(value)).filter(key => !seen.has(key));
      if (keyed) added.sort(keyOrder);
      for (const key of added) surviving.push((keyed ? quote(key) + ":" : "") + canonical(value[key]));
      if (surviving.length === 0 && entries.length === 0) return unchanged();
      return (keyed ? "{" : "[") + surviving.join(",") + (keyed ? "}" : "]");
    }
    const root = before.syntax;
    const updated = text.slice(0, root.start) + render(root, before.record, next) + text.slice(root.end, -1);
    return readRow(updated, header ? 1 : 2, options);
  }

  // Fast synchronous LZ4 block codec for compact released blocks (~3x smaller, ~0.2 ms/block decode).
  const LZ4_HASH_BITS = 14, LZ4_HASH_SHIFT = 32 - LZ4_HASH_BITS;
  const lz4Table = new Int32Array(1 << LZ4_HASH_BITS);
  let lz4Scratch = new Uint8Array(0);
  function lz4Compress(src) {
    const len = src.length;
    if (len < 32) return null;
    const maxOut = len + Math.floor(len / 255) + 16;
    if (lz4Scratch.length < maxOut) lz4Scratch = new Uint8Array(Math.max(maxOut, 131072));
    const dst = lz4Scratch;
    const fail = () => { if (lz4Scratch.length > 262144) lz4Scratch = new Uint8Array(0); return null; };
    lz4Table.fill(-1);
    let ip = 0, anchor = 0, op = 0;
    const mflimit = len - 12, matchlimit = len - 5;
    while (ip < mflimit) {
      const v = src[ip] | (src[ip + 1] << 8) | (src[ip + 2] << 16) | (src[ip + 3] << 24);
      const h = Math.imul(v, 2654435761) >>> LZ4_HASH_SHIFT;
      const ref = lz4Table[h];
      lz4Table[h] = ip;
      if (ref < 0 || ip - ref > 65535 || src[ref] !== src[ip] || src[ref + 1] !== src[ip + 1] ||
          src[ref + 2] !== src[ip + 2] || src[ref + 3] !== src[ip + 3]) { ip++; continue; }
      const litLen = ip - anchor;
      const litHead = 1 + (litLen >= 15 ? Math.floor((litLen - 15) / 255) + 1 : 0);
      if (op + litHead + litLen + 2 >= len) return fail();
      const tokenPos = op++;
      if (litLen >= 15) {
        dst[tokenPos] = 0xf0;
        let rem = litLen - 15;
        while (rem >= 255) { dst[op++] = 255; rem -= 255; }
        dst[op++] = rem;
      } else dst[tokenPos] = litLen << 4;
      if (litLen > 0) {
        if (litLen <= 32) { for (let i = 0; i < litLen; i++) dst[op++] = src[anchor + i]; }
        else { dst.set(src.subarray(anchor, ip), op); op += litLen; }
      }
      const offset = ip - ref;
      dst[op++] = offset & 0xff; dst[op++] = (offset >>> 8) & 0xff;
      ip += 4;
      let rp = ref + 4;
      while (ip < matchlimit && src[ip] === src[rp]) { ip++; rp++; }
      const matchLen = ip - (anchor + litLen) - 4;
      if (matchLen >= 15) {
        const matchExtra = Math.floor((matchLen - 15) / 255) + 1;
        if (op + matchExtra >= len) return fail();
        dst[tokenPos] |= 0x0f;
        let rem = matchLen - 15;
        while (rem >= 255) { dst[op++] = 255; rem -= 255; }
        dst[op++] = rem;
      } else dst[tokenPos] |= matchLen;
      anchor = ip;
    }
    const lastLit = len - anchor;
    const lastHead = 1 + (lastLit >= 15 ? Math.floor((lastLit - 15) / 255) + 1 : 0);
    if (op + lastHead + lastLit >= len) return fail();
    const tokenPos = op++;
    if (lastLit >= 15) {
      dst[tokenPos] = 0xf0;
      let rem = lastLit - 15;
      while (rem >= 255) { dst[op++] = 255; rem -= 255; }
      dst[op++] = rem;
    } else dst[tokenPos] = lastLit << 4;
    if (lastLit > 0) {
      if (lastLit <= 32) { for (let i = 0; i < lastLit; i++) dst[op++] = src[anchor + i]; }
      else { dst.set(src.subarray(anchor, len), op); op += lastLit; }
    }
    const result = dst.slice(0, op);
    if (lz4Scratch.length > 262144) lz4Scratch = new Uint8Array(0);
    return result;
  }
  function lz4Decompress(src, outLen) {
    const dst = new Uint8Array(outLen);
    let ip = 0, op = 0;
    const sLen = src.length;
    while (ip < sLen) {
      const token = src[ip++];
      let litLen = token >>> 4;
      if (litLen === 15) { let b; do { b = src[ip++]; litLen += b; } while (b === 255); }
      if (litLen > 0) {
        if (litLen <= 32) {
          for (let i = 0; i < litLen; i++) dst[op++] = src[ip++];
        } else {
          dst.set(src.subarray(ip, ip + litLen), op);
          ip += litLen; op += litLen;
        }
      }
      if (ip >= sLen) break;
      const offset = src[ip] | (src[ip + 1] << 8);
      ip += 2;
      let matchLen = (token & 0x0f) + 4;
      if (matchLen === 19) { let b; do { b = src[ip++]; matchLen += b; } while (b === 255); }
      let mp = op - offset;
      if (matchLen <= 32 || offset < matchLen) {
        for (let i = 0; i < matchLen; i++) dst[op++] = dst[mp++];
      } else {
        dst.set(dst.subarray(mp, mp + matchLen), op);
        op += matchLen;
      }
    }
    return dst;
  }

  // Immutable sorted blocks hold canonical row slices and their byte lengths.
  // Edits share untouched blocks by reference; release() packs canonical blocks into LZ4 bytes.
  const BLOCK_MAX_ROWS = 128, BLOCK_MAX_BYTES = 16384;
  const fastKindId = /^\{"kind":"([^"\\]+)","id":"([^"\\]+)"/;
  const physicalBytes = row => row ? row.bytes + Number(row.crlf) : 0;
  const blockPhysical = block => block.bytes + block.crlf;
  const unpackedCache = new Map();
  function cacheUnpacked(block, list) {
    if (block.rawLen > BLOCK_MAX_BYTES) return;
    if (unpackedCache.has(block)) unpackedCache.delete(block);
    else if (unpackedCache.size >= 32) unpackedCache.delete(unpackedCache.keys().next().value);
    unpackedCache.set(block, list);
  }
  // Exact top-level "order" extraction from a canonical JSON line without invoking JSON.parse.
  function topLevelOrder(line) {
    if (!line.includes('"order":"')) return undefined;
    let i = 1, n = line.length;
    while (i < n && line.charCodeAt(i) === 34) {
      let end = i + 1;
      while (end < n && line.charCodeAt(end) !== 34) end += line.charCodeAt(end) === 92 ? 2 : 1;
      const isOrder = end - i === 6 && line.slice(i + 1, end) === "order";
      i = end + 2; // skip closing '"' and ':'
      if (isOrder) {
        if (line.charCodeAt(i) !== 34) return undefined;
        let vEnd = i + 1;
        while (vEnd < n && line.charCodeAt(vEnd) !== 34) vEnd += line.charCodeAt(vEnd) === 92 ? 2 : 1;
        return line.slice(i + 1, vEnd);
      }
      // Skip value at top level (canonical JSON has no whitespace outside strings).
      let depth = 0, inStr = false;
      while (i < n) {
        const c = line.charCodeAt(i++);
        if (inStr) { if (c === 92) i++; else if (c === 34) inStr = false; }
        else if (c === 34) inStr = true;
        else if (c === 123 || c === 91) depth++;
        else if (c === 125 || c === 93) { if (depth === 0) return undefined; depth--; }
        else if (c === 44 && depth === 0) break;
      }
    }
    return undefined;
  }
  function unpackRows(block) {
    if (block.rows) return block.rows;
    const cached = unpackedCache.get(block);
    if (cached) return cached;
    const raw = block.compressed ? lz4Decompress(block.data, block.rawLen) : block.data;
    const text = utf8Decode.decode(raw);
    const isAscii = raw.length === text.length;
    const list = new Array(block.count);
    let start = 0, idx = 0;
    while (start < text.length) {
      const lf = text.indexOf("\n", start);
      const crlf = lf > start && text.charCodeAt(lf - 1) === 13;
      const line = text.slice(start, crlf ? lf - 1 : lf);
      const entry = new Row(null, line, (isAscii ? line.length : byteLength(line)) + 1);
      entry.crlf = crlf;
      const m = fastKindId.exec(line);
      if (m) { entry.kind = m[1]; entry.id = m[2]; }
      else { const parsed = JSON.parse(line); entry.kind = parsed.kind; entry.id = parsed.id; }
      list[idx++] = entry;
      start = lf + 1;
    }
    cacheUnpacked(block, list);
    return list;
  }
  function packBlock(block) {
    if (!block.rows) return;
    if (block.retainsSyntax) { for (const r of block.rows) r.held = null; return; }
    const raw = utf8Encode.encode(block.rows.map(r => r.physical).join(""));
    const comp = lz4Compress(raw);
    block.data = comp || raw;
    block.rawLen = raw.length;
    block.compressed = !!comp;
    block.rows = null;
  }
  function makeBlock(list, opaque, rawBytes = null) {
    let bytes = 0, crlf = 0, tailOrder = "", retainsSyntax = false;
    const kinds = new Set();
    for (const r of list) {
      bytes += r.bytes;
      if (r.crlf) crlf++;
      if (r.retained) retainsSyntax = true;
      kinds.add(r.kind);
      if (!r.opaque && !(opaque?.has(r.id))) {
        const ord = r.orderKnown ? r.order : topLevelOrder(r.text);
        if (typeof ord === "string" && ord > tailOrder) tailOrder = ord;
      }
    }
    const block = {
      firstId: list[0].id, lastId: list[list.length - 1].id,
      count: list.length, bytes, crlf, tailOrder, retainsSyntax, kinds,
      rows: list, data: null, rawLen: 0, compressed: false,
    };
    if (rawBytes && !retainsSyntax) {
      const comp = lz4Compress(rawBytes);
      block.data = comp || rawBytes.slice();
      block.rawLen = rawBytes.length;
      block.compressed = !!comp;
      block.rows = null;
    }
    return block;
  }
  function blocksFromRows(list, opaque) {
    const out = [];
    let start = 0;
    while (start < list.length) {
      let end = start, b = 0;
      while (end < list.length && (end === start || end - start < BLOCK_MAX_ROWS && b + list[end].bytes <= BLOCK_MAX_BYTES)) {
        b += list[end].bytes;
        end++;
      }
      out.push(makeBlock(list.slice(start, end), opaque));
      start = end;
    }
    return out;
  }
  function findBlockIndex(blocks, id) {
    let lo = 0, hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(blocks[mid].lastId, id) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function locate(blocks, id) {
    const bi = findBlockIndex(blocks, id);
    let offset = 0;
    for (let i = 0; i < bi; i++) offset += blockPhysical(blocks[i]);
    if (bi >= blocks.length) return {offset, row: null};
    const block = blocks[bi];
    if (compare(id, block.firstId) < 0) return {offset, row: null};
    const list = unpackRows(block);
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = compare(list[mid].id, id);
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    for (let i = 0; i < lo; i++) offset += physicalBytes(list[i]);
    return lo < list.length && list[lo].id === id ? {offset, row: list[lo]} : {offset, row: null};
  }
  function countBefore(blocks, id) {
    const bi = findBlockIndex(blocks, id);
    let count = 0;
    for (let i = 0; i < bi; i++) count += blocks[i].count;
    if (bi >= blocks.length || compare(id, blocks[bi].firstId) <= 0) return count;
    const list = unpackRows(blocks[bi]);
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(list[mid].id, id) < 0) lo = mid + 1;
      else hi = mid;
    }
    return count + lo;
  }
  function *rows(blocks) {
    for (const block of blocks) for (const r of unpackRows(block)) yield r;
  }
  function blockHasKind(block, kinds) {
    for (const k of block.kinds) if (kinds.has(k)) return true;
    return false;
  }
  // kinds (optional, a Set): only the records of these kinds, so other blocks and rows of a released file are skipped.
  function *records(blocks, kinds) {
    for (const block of blocks) {
      if (kinds && !blockHasKind(block, kinds)) continue;
      for (const r of unpackRows(block)) if (!kinds || kinds.has(r.kind)) yield r.record;
    }
  }
  // Lets go of the records and uncompressed text of a file that was read or written.
  function release(file) {
    unpackedCache.clear();
    for (const block of get(file).blocks) packBlock(block);
  }
  function get(file) {
    const data = stored.get(file);
    if (!data) invalid("Expected a parsed native file.");
    return data;
  }
  function handle(header, blocks, options, policy, opaque) {
    let totalSize = 0, totalBytes = header.bytes, tailOrder = "", hasCrlf = header.crlf, retainsSyntax = !!header.syntax;
    for (const b of blocks) {
      totalSize += b.count;
      totalBytes += b.bytes;
      if (b.tailOrder > tailOrder) tailOrder = b.tailOrder;
      if (b.crlf) hasCrlf = true;
      if (b.retainsSyntax) retainsSyntax = true;
    }
    const find = id => id === header.id ? header : locate(blocks, id).row;
    const file = Object.freeze({
      header: header.record,
      projectedHeader: header.projected ?? header.record,
      size: totalSize,
      byteLength: totalBytes,
      tailOrder,
      transport: hasCrlf ? "crlf" : "lf",
      readOnly: policy.readOnly,
      newer: policy.newer,
      unsupportedFeatures: policy.unsupportedFeatures,
      retainsSyntax,
      get(id) { return locate(blocks, id).row?.record; },
      countRange(start,end) { return countBefore(blocks,end)-countBefore(blocks,start); },
      records(kinds) { return records(blocks, kinds); },
      *projectedRecords() { for (const entry of rows(blocks)) yield entry.projected ?? entry.record; },
      isOpaque(id) { return opaque.has(id); },
      hasRetainedSyntax(id) { return !!find(id)?.retained; },
      rawRecord(id) { return find(id)?.physical; },
      projectRecord(id) { const entry = find(id); return entry && (entry.projected ?? entry.record); },
    });
    stored.set(file, {header, blocks, options, policy, opaque});
    return file;
  }
  function checkedRows(header, entries, options, policy) {
    let past = null;
    const opaque = new Set();
    const headerId = header.id, headerKind = header.kind;
    const allowTable = headerKind === "schematic" && header.record.requires?.includes(tableFeature);
    for (const entry of entries) {
      if (entry.id === headerId || past !== null && compare(past, entry.id) >= 0) {
        invalid("Native record IDs must be unique and sorted.");
      }
      if (tableKinds.has(entry.kind) && !allowTable)
        invalid("Table records require the notebook.table.v1 schematic feature.");
      if (unknownKind(entry, options)) { entry.opaque = true; opaque.add(entry.id); }
      past = entry.id;
    }
    return handle(header, blocksFromRows(entries, opaque), options, policy, opaque);
  }
  function parseOptions(options) {
    return {...options, knownKinds: options.knownKinds == null ? null : new Set(options.knownKinds)};
  }
  function create(header, data = [], options = {}) {
    const explicit = documentKinds.has(header?.kind) && header.formatVersion === FORMAT && header.requires === undefined;
    const entries = Array.from(data, writeRow).sort((a, b) => compare(a.id, b.id));
    if (header?.kind === "project") {
      const formatVersion = manifestVersion(header, entries, entry => entry);
      if (formatVersion !== header.formatVersion) header = {...header, formatVersion};
    }
    const head = writeRow(explicit ? {...header, requires: []} : header);
    if (head.bytes > headerLimit) invalid("The native file header is too large.");
    const settings = parseOptions(options);
    const policy = checkHeader(head.record, settings);
    if (policy.unsupportedFeatures.length) {
      throw new FormatError("unsupported-feature", "Unsupported required feature " + policy.unsupportedFeatures[0].token + ".");
    }
    return checkedRows(head, entries, settings, policy);
  }
  function decode(input) {
    if (typeof input === "string") return input;
    if (!ArrayBuffer.isView(input) && !(input instanceof ArrayBuffer)) invalid("Expected native project bytes.");
    try { return utf8Decode.decode(input); }
    catch { invalid("The native file is not valid UTF-8."); }
  }
  function splitHeader(input) {
    const string = typeof input === "string";
    if (!string) {
      if (ArrayBuffer.isView(input)) input = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (input instanceof ArrayBuffer) input = new Uint8Array(input);
      else invalid("Expected native project bytes.");
    }
    const limit = string ? input.slice(0, headerLimit) : input.subarray(0, headerLimit);
    const lf = limit.indexOf(string ? "\n" : 10);
    if (lf === -1) invalid("A native file needs a bounded first-line header and final LF.");
    const header = string ? limit.slice(0, lf) : decode(limit.subarray(0, lf));
    if (header.charCodeAt(0) === 0xfeff || byteLength(header) >= headerLimit) {
      invalid("A native file needs a bounded UTF-8 header without a BOM.");
    }
    return {header, lf, binary: string ? null : input, body: () => string ? input.slice(lf + 1) : decode(input.subarray(lf + 1))};
  }
  function parse(input, {onDecoded, onChunk, release: packImmediate = false, ...options} = {}) {
    const settings = parseOptions(options);
    const parts = splitHeader(input), crlfHeader = parts.header.endsWith("\r");
    const header = readRow(crlfHeader ? parts.header.slice(0,-1) : parts.header, 1, settings);
    header.crlf = crlfHeader;
    const policy = checkHeader(header.record, settings);
    if (!settings.knownKinds && settings.kindsByFile && own(settings.kindsByFile, header.record.kind)) {
      settings.knownKinds = new Set(settings.kindsByFile[header.record.kind]);
    }
    if (parts.binary && !onDecoded) {
      const bytes = parts.binary, bodyStart = parts.lf + 1, total = bytes.length;
      if (bodyStart < total && bytes[total - 1] !== 10) invalid("A native file needs final LF.");
      onChunk?.(parts.header);
      const blocks = [], opaque = new Set(), headerId = header.id;
      const allowTable = header.kind === "schematic" && header.record.requires?.includes(tableFeature);
      let pos = bodyStart, line = 1, past = null;
      while (pos < total) {
        const chunkStart = pos;
        let rowsInChunk = 0;
        while (pos < total && (rowsInChunk === 0 || rowsInChunk < BLOCK_MAX_ROWS && pos - chunkStart < BLOCK_MAX_BYTES)) {
          const nextLf = bytes.indexOf(10, pos);
          if (nextLf === -1) invalid("A native file needs final LF.");
          pos = nextLf + 1;
          rowsInChunk++;
        }
        const chunkBytes = bytes.subarray(chunkStart, pos);
        const chunkText = decode(chunkBytes);
        onChunk?.(chunkText);
        const list = new Array(rowsInChunk);
        let start = 0, idx = 0;
        while (start < chunkText.length) {
          const lf = chunkText.indexOf("\n", start);
          const crlf = lf > start && chunkText.charCodeAt(lf - 1) === 13;
          const value = readRow(chunkText.slice(start, crlf ? lf - 1 : lf), ++line, settings, packImmediate);
          value.crlf = crlf;
          if (value.id === headerId || past !== null && compare(past, value.id) >= 0) {
            invalid("Native record IDs must be unique and sorted.");
          }
          if (tableKinds.has(value.kind) && !allowTable)
            invalid("Table records require the notebook.table.v1 schematic feature.");
          if (unknownKind(value, settings)) { value.opaque = true; opaque.add(value.id); }
          past = value.id;
          list[idx++] = value;
          start = lf + 1;
        }
        blocks.push(makeBlock(list, opaque, packImmediate ? chunkBytes : null));
      }
      return handle(header, blocks, settings, policy, opaque);
    }
    const text = parts.body();
    if (text && !text.endsWith("\n")) invalid("A native file needs final LF.");
    onDecoded?.(parts.header, text);
    onChunk?.(parts.header);
    onChunk?.(text);
    let start = 0, line = 1;
    const entries = [];
    while (start < text.length) {
      const lf = text.indexOf("\n", start);
      const crlf = text.charCodeAt(lf - 1) === 13;
      const value = readRow(text.slice(start, crlf ? lf - 1 : lf), ++line, settings, packImmediate);
      value.crlf = crlf;
      entries.push(value);
      start = lf + 1;
    }
    const file = checkedRows(header, entries, settings, policy);
    if (packImmediate) release(file);
    return file;
  }
  function *lines(file, physical = false) {
    const {header, blocks} = get(file);
    yield physical ? header.physical : header.line;
    for (const r of rows(blocks)) yield physical ? r.physical : r.line;
  }
  function rowTokens(file, id) {
    const {header, blocks} = get(file), entry = header.id === id ? header : locate(blocks, id).row;
    if (!entry) return null;
    const syntax = entry.syntax ?? retainedSyntax(entry.line, entry.record, entry === header ? 1 : 2);
    return freeze({text:entry.physical, ...syntax});
  }
  function serializeRows(file, physical) {
    const {header, blocks} = get(file);
    let total = physical ? physicalBytes(header) : header.bytes;
    for (const b of blocks) total += physical ? blockPhysical(b) : b.bytes;
    const out = new Uint8Array(total);
    const headBytes = utf8Encode.encode(physical ? header.physical : header.line);
    out.set(headBytes, 0);
    let at = headBytes.length;
    for (const b of blocks) {
      if (!b.rows) {
        const raw = b.compressed ? lz4Decompress(b.data, b.rawLen) : b.data;
        if (physical || b.crlf === 0) {
          out.set(raw, at);
          at += raw.length;
        } else {
          for (let i = 0; i < raw.length; i++) {
            if (raw[i] === 13 && i + 1 < raw.length && raw[i + 1] === 10) continue;
            out[at++] = raw[i];
          }
        }
      } else {
        const chunk = utf8Encode.encode(b.rows.map(r => physical ? r.physical : r.line).join(""));
        out.set(chunk, at);
        at += chunk.length;
      }
    }
    return out;
  }
  function serialize(file) {
    // Logical project framing reverses a Git CRLF checkout. Physical writers
    // use serializePhysical to retain the original delimiter on every row.
    return serializeRows(file, false);
  }
  function serializePhysical(file) { return serializeRows(file, true); }
  function addSplice(splices, offset, remove, insert) {
    const last = splices.at(-1);
    if (last && last.offset + last.remove === offset) {
      last.remove += remove;
      last.insert += insert;
    } else splices.push({offset, remove, insert});
  }
  function mergeBlockEdits(blocks, edits, opaque) {
    if (!edits.length) return blocks;
    const out = [];
    let bi = 0, ei = 0;
    while (ei < edits.length) {
      const target = findBlockIndex(blocks, edits[ei].id);
      const copyEnd = Math.min(target, blocks.length);
      for (; bi < copyEnd; bi++) out.push(blocks[bi]);
      const curBlock = bi < blocks.length ? blocks[bi++] : null;
      const limitId = curBlock && bi < blocks.length ? curBlock.lastId : null;
      const baseRows = curBlock ? unpackRows(curBlock) : [];
      const merged = [];
      let ri = 0;
      while (ei < edits.length && (limitId === null || compare(edits[ei].id, limitId) <= 0)) {
        const {id, after} = edits[ei++];
        while (ri < baseRows.length && compare(baseRows[ri].id, id) < 0) merged.push(baseRows[ri++]);
        if (ri < baseRows.length && baseRows[ri].id === id) ri++;
        if (after) merged.push(after);
      }
      while (ri < baseRows.length) merged.push(baseRows[ri++]);
      if (merged.length) {
        const rebuilt = blocksFromRows(merged, opaque);
        for (const b of rebuilt) out.push(b);
      }
    }
    for (; bi < blocks.length; bi++) out.push(blocks[bi]);
    return out;
  }
  function applyDelta(file, {put = [], remove = [], header, featureChange} = {}) {
    const base = get(file);
    if (file.readOnly) readonly("This native file is read-only.");
    const proposed = header ?? file.header;
    const wantsTable = proposed.requires?.includes(tableFeature) === true;
    const changedFeature = wantsTable !== (file.header.requires?.includes(tableFeature) === true);
    if (!changedFeature && (proposed.formatVersion !== file.header.formatVersion || proposed.tableBaseVersion !== file.header.tableBaseVersion))
      invalid("The edit cannot change the owner identity or format.");
    const retainOptional = changedFeature && !wantsTable && proposed.kind === "project";
    let versionRecords = put;
    if (retainOptional) {
      const replaced = new Set([...remove,...put.map(row => row.id)]);
      versionRecords = [...put,...Array.from(file.records()).filter(row => !replaced.has(row.id))];
    }
    const formatVersion = manifestVersion(proposed, versionRecords);
    if (formatVersion !== proposed.formatVersion) header = {...proposed, formatVersion};
    const head = header === undefined ? base.header : base.header.syntax ?
      rewriteRetained(base.header, header, true, base.options) : writeRow(header);
    if (head !== base.header) head.crlf = base.header.crlf;
    if (head.bytes > headerLimit) invalid("The native file header is too large.");
    if (changedFeature) {
      const expected = withTable(file.header, wantsTable);
      if (featureChange !== tableFeature || manifestVersion(expected,versionRecords) !== head.record.formatVersion ||
          expected.tableBaseVersion !== head.record.tableBaseVersion ||
          canonical(expected.requires || []) !== canonical(head.record.requires || []) ||
          canonical(expected.readerRequires || {}) !== canonical(head.record.readerRequires || {}))
        invalid("The table upgrade needs explicit native feature authorization.");
    }
    if (head.record.id !== file.header.id || head.record.kind !== file.header.kind ||
        head.record.formatVersion !== formatVersion) invalid("The edit cannot change the owner identity or format.");
    const policy = head.text === base.header.text ? base.policy : checkHeader(head.record, base.options);
    if (policy.readOnly) readonly("The edited header requires a newer reader.");
    const replacements = new Map();
    for (const id of remove) {
      if (typeof id !== "string" || !id || id === file.header.id) invalid("Invalid removed record ID.");
      replacements.set(id, null);
    }
    for (const record of put) {
      recordIdentity(record);
      const {id, kind} = record;
      if (id === file.header.id || replacements.has(id)) invalid("The patch repeats a record ID.");
      if (tableKinds.has(kind) && (head.record.kind !== "schematic" || !head.record.requires?.includes(tableFeature)))
        invalid("Table records require the notebook.table.v1 schematic feature.");
      if (base.options.knownKinds && !base.options.knownKinds.has(kind)) readonly("The record kind cannot be authored.");
      replacements.set(id, record);
    }
    const headerChanged = head.text !== base.header.text;
    const splices = [], applied = [];
    if (headerChanged) addSplice(splices, 0, physicalBytes(base.header), head.physical);
    let changedRows = 0;
    for (const id of Array.from(replacements.keys()).sort(compare)) {
      if (base.opaque.has(id)) readonly("This record requires a newer reader.");
      const before = locate(base.blocks, id), record = replacements.get(id);
      let after = null;
      if (record) {
        after = before.row?.syntax ? rewriteRetained(before.row, record, false, base.options) : writeRow(record);
        after.crlf = (before.row ?? base.header).crlf;
      }
      if (before.row?.text === after?.text) continue;
      applied.push({id, after});
      addSplice(splices, physicalBytes(base.header) + before.offset, physicalBytes(before.row), after?.physical ?? "");
      changedRows++;
    }
    const nextBlocks = mergeBlockEdits(base.blocks, applied, base.opaque);
    if (changedFeature && !head.record.requires?.includes(tableFeature) && head.record.kind === "schematic")
      for (const block of nextBlocks) for (const k of block.kinds) if (tableKinds.has(k)) invalid("Remove all of the owned table records before removing notebook.table.v1.");
    if (!headerChanged && changedRows === 0) return {file, splices: [], physicalSplices: [], changedRows, headerChanged};
    return {
      file: handle(head, nextBlocks, base.options, policy, base.opaque),
      splices: file.transport === "lf" ? splices : null, // for a save, which writes a CRLF file whole
      physicalSplices: splices,
      changedRows,
      headerChanged,
    };
  }
  function edit(file, delta) { return applyDelta(file, delta).file; }

  // Use a fixed, locale-independent key for portable path collisions.
  // Dotless i is a separate fold class. Handle both forms of sharp S.
  function pathKey(path) {
    if (ascii.test(path)) return path.toLowerCase();
    return Array.from(path, ch => ch === "\u0131" ? ch :
      ch === "\u00df" || ch === "\u1e9e" ? "ss" : ch.toUpperCase().toLowerCase()).join("").normalize("NFC");
  }
  function portablePath(path) {
    if (typeof path !== "string" || (!ascii.test(path) && path !== path.normalize("NFC")) ||
        /[\\<>:"|?*\u0000-\u001f\u007f-\u009f]|[\ud800-\udfff]/u.test(path)) invalid("Invalid portable project path.");
    const parts = path.split("/");
    for (const [index, component] of parts.entries()) {
      if (!component || /[. ]$/.test(component) || pathKey(component) === ".git" ||
          /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(component)) {
        invalid("Invalid portable project path component.");
      }
      if (index < parts.length - 1 && /\.(?:wsch|wpcb|wdraw|wpanel|wlib)$/i.test(component)) {
        invalid("A native document path cannot be used as a directory.");
      }
    }
    return path;
  }
  function memberPath(path) {
    portablePath(path);
    const separator = path.indexOf("/");
    const root = pathKey(separator < 0 ? path : path.slice(0,separator));
    if (root === ".waffle" && !path.startsWith(".waffle/imports/")) invalid("Private paths are outside the version closure.");
    return path;
  }
  function manifestMembers(manifest) {
    if (manifest.header.kind !== "project") invalid("Expected a project manifest.");
    const result = [], seen = new Set();
    const tables = manifest.header.requires?.includes(tableFeature) === true;
    let hasTable = false;
    for (const record of manifest.records()) {
      const {kind, id, path, docKind, name, order} = record;
      let type, suffix, fileKind;
      if (kind === "document") {
        type = docKind;
        suffix = own(documentSuffix, docKind) && documentSuffix[docKind];
        if (typeof name !== "string" || !name) invalid("Invalid manifest document reference.");
        if (!suffix) {
          if (!manifest.newer || typeof docKind !== "string" || !docKind || fileKinds.has(docKind)) {
            invalid("Invalid manifest document reference.");
          }
          type = "opaque";
          fileKind = docKind;
        }
      } else if (kind === "library") { type = "library"; suffix = ".wlib"; }
      else if (kind === "layoutBlock") { type = "block"; suffix = ".wblock"; }
      else if (kind === "importIndex") type = "import-index";
      else continue;
      memberPath(path);
      if (suffix && !path.endsWith(suffix) ||
          kind === "document" && suffix && path.slice(path.lastIndexOf("/") + 1,-suffix.length) !== name ||
          (kind === "library" || kind === "layoutBlock") && !path.startsWith("libraries/") ||
          kind === "importIndex" && !path.startsWith(".waffle/imports/")) invalid("Invalid manifest member path.");
      const key = pathKey(path);
      if (seen.has(key)) {
        if (kind === "document") throw new FormatError("duplicate-name", "The name " + name + " is taken by another document. Rename one of them.");
        invalid("Duplicate manifest member path " + path + ".");
      }
      seen.add(key);
      if (Array.isArray(record.requires) && record.requires.includes(tableFeature)) {
        if (!tables || kind !== "document" || type !== "schematic") invalid("The table member has no matching project requirement.");
        hasTable = true;
      }
      const ref = {path,id,kind:type};
      if (fileKind) ref.fileKind = fileKind;
      if (name !== undefined) ref.name = name;
      if (order !== undefined) ref.order = order;
      result.push(Object.freeze(ref));
    }
    if (tables && !hasTable) invalid("The table project needs a declared schematic owner.");
    return result;
  }
  function sha256(input) { return globalThis.WaffleSourceFile.sha256(input); }
  function checkDigest(digest) {
    if (typeof digest !== "string" || !digestRE.test(digest)) invalid("Expected a lowercase SHA-256 digest.");
    return digest;
  }
  function digestBytes(digest) {
    checkDigest(digest);
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(digest.slice(2 * i, 2 * i + 2), 16);
    return bytes;
  }
  function projectDigest(manifest, members) {
    const prefix = utf8Encode.encode("WAFFLE-PROJECT-V1\0");
    const body = serialize(manifest);
    const required = manifestMembers(manifest);
    const seen = new Set(), paths = new Set();
    let length = prefix.length + 16 + body.length;
    const entries = Array.from(members, ({path, sha256: digest}) => {
      const name = utf8Encode.encode(memberPath(path));
      const key = pathKey(path);
      if (seen.has(key)) invalid("Duplicate project member path.");
      seen.add(key);
      paths.add(path);
      length += 4 + name.length + 32;
      return {path, name, digest: digestBytes(digest)};
    }).sort((a, b) => compare(a.path, b.path));
    for (const ref of required) {
      if (!paths.has(ref.path)) throw new FormatError("missing-member", "Missing project member " + ref.path + ".");
    }
    const framed = new Uint8Array(length), view = new DataView(framed.buffer);
    let at = 0;
    function write(bytes) { framed.set(bytes, at); at += bytes.length; }
    function u32(value) { view.setUint32(at, value); at += 4; }
    function u64(value) { u32(Math.floor(value / 0x100000000)); u32(value >>> 0); }
    write(prefix);
    u64(body.length);
    write(body);
    u64(entries.length);
    for (const entry of entries) {
      u32(entry.name.length);
      write(entry.name);
      write(entry.digest);
    }
    return sha256(framed);
  }

  return Object.freeze({FORMAT, textRepairs, textRepairNote, repaired, tableFeature, withTable, tableReference, documentSuffix, headerKinds, isOptionalManifestKind:kind => own(manifestAdditions,kind),
    FormatError, compare, canonical, written, portablePath, memberPath, pathKey,
    sha256, checkDigest, readVersion, checkMemberVersion, unsupportedMessage, decodeText: decode, parse, create, release, applyDelta, edit,
    lines, rowTokens, serialize, serializePhysical, manifestMembers, projectDigest});
})();
