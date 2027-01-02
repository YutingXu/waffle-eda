"use strict";

// File filters and capability discovery work offline in the browser and the desktop hosts.
// translator-table.js is the generated script form of translators.json.
globalThis.WaffleTranslatorRegistry = (() => {
  const CFB = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const limits = Object.freeze({sniffBytes: 8192, files: 500, fileBytes: 256 * 1048576, totalBytes: 1024 * 1048576});
  const directions = ["import", "export"];
  const rows = globalThis.WaffleTranslatorTable;
  const suffix = name => /\.[^./\\]+$/.exec(String(name || "").toLowerCase())?.[0] || "";
  const byId = new Map(), byExtension = new Map(), libraries = new Set(), companions = new Set(), projects = new Set([".waffle",".zip"]), unread = new Set();
  const folderLibraryList = [], byFolderLibrary = new Map();
  for (const row of rows) {
    for (const value of Object.values(row.modules)) Object.freeze(value);
    if (row.folderLibraries != null) {
      if (typeof row.folderLibraries !== "object" || Array.isArray(row.folderLibraries))
        throw Error("Invalid folderLibraries on translator " + row.id + ".");
      const libExts = new Set(row.libraryExtensions || []), allExts = new Set(row.extensions || []);
      for (const [ext, spec] of Object.entries(row.folderLibraries)) {
        if (!libExts.has(ext) || !allExts.has(ext))
          throw Error("Folder library extension " + ext + " on " + row.id + " must appear in libraryExtensions and extensions.");
        if (!spec || typeof spec !== "object" || Array.isArray(spec) || typeof spec.kind !== "string" || !spec.kind ||
            !Number.isInteger(spec.maxBytes) || spec.maxBytes <= 0 || spec.maxBytes > limits.fileBytes ||
            (spec.accept != null && (!Array.isArray(spec.accept) || spec.accept.some(v => typeof v !== "string" || v.toLowerCase() !== ext))))
          throw Error("Invalid folderLibraries entry " + ext + " on " + row.id + ".");
        const accept = Object.freeze([...new Set([ext, ...(spec.accept || [])])]);
        if (spec.accept) Object.freeze(spec.accept);
        Object.freeze(spec);
        if (row.import) {
          if (byFolderLibrary.has(ext)) throw Error("Duplicate folder library extension " + ext + ".");
          const entry = Object.freeze({ext, kind: spec.kind, maxBytes: spec.maxBytes, accept, translator: row.id, group: row.group || null});
          folderLibraryList.push(entry);
          byFolderLibrary.set(ext, entry);
        }
      }
    }
    for (const value of Object.values(row)) if (value && typeof value === "object") Object.freeze(value);
    Object.freeze(row);
    byId.set(row.id, row);
    for (const ext of row.extensions) {
      if (!byExtension.has(ext)) byExtension.set(ext, []);
      byExtension.get(ext).push(row);
    }
    if (row.import) {
      for (const ext of row.libraryExtensions || []) libraries.add(ext);
      for (const ext of row.companionExtensions || []) companions.add(ext);
      for (const ext of row.projectExtensions || []) projects.add(ext);
      for (const ext of row.unreadExtensions || []) unread.add(ext);
    }
  }
  Object.freeze(rows);
  Object.freeze(folderLibraryList);
  const foreignLibraryExts = Object.freeze(folderLibraryList.filter(entry => entry.group === "design").map(entry => entry.ext));
  const foreignLibraryAcceptText = folderLibraryList.filter(entry => entry.group === "design").flatMap(entry => entry.accept).join(",");
  const list = direction => direction == null ? rows.slice() : directions.includes(direction) ? rows.filter(row => row[direction]) : [];
  const get = id => byId.get(id) || null;
  const forName = (name, direction = "import") =>
    (byExtension.get(suffix(name)) || []).find(row => direction == null || directions.includes(direction) && row[direction]) || null;
  const extensions = (direction = "import") => [...new Set(list(direction).flatMap(row => row.extensions))];
  const accept = direction => extensions(direction).join(",");

  function prefix(bytes) {
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
      bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
    return new TextDecoder(encoding).decode(bytes.subarray(0,limits.sniffBytes)).trimStart();
  }

  function jsonHeader(text) {
    let depth = 0, design = false, format, kind, version;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "{" || ch === "[") { depth++; continue; }
      if (ch === "}" || ch === "]") { if (!--depth) break; continue; }
      if (ch !== '"') continue;
      const begin = ++i;
      while (i < text.length && text[i] !== '"') { if (text[i] === "\\") i++; i++; }
      if (depth !== 1 || i - begin > 24) continue;
      const key = text.slice(begin,i), value = /^\s*:\s*/.exec(text.slice(i+1,i+65));
      if (!value) continue;
      const start = i+1+value[0].length;
      if (["documents","library","sheets"].includes(key) && text[start] === "[") design = true;
      if (key === "format" || key === "kind" || key === "formatVersion") {
        const token = /^"([a-zA-Z0-9_.-]{1,48})"/.exec(text.slice(start,start+52))?.[1];
        if (key === "format") format = token;
        if (key === "kind") kind = token;
        if (key === "formatVersion") version = token;
      }
    }
    return {format,kind,version,design};
  }

  // A detector looks only at a bounded header.
  // It selects a parser. That parser still validates the complete file inside the worker.
  function detect(name, input) {
    const bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) :
      input instanceof ArrayBuffer ? new Uint8Array(input) : null;
    if (!bytes) return null;
    const ext = suffix(name);
    const head = prefix(bytes);
    const named = forName(name);
    if (head.startsWith("{")) {
      if (/^\{[^\r\n]*\}\s*[\r\n]\s*\{/.test(head)) return null;
      const header = jsonHeader(head);
      if (header.format === "atrium-library") return get("waffle-library");
      if (header.kind && header.version && !header.design) return null;
    }
    if (/^\(kicad_(?:pcb|sch)\b/.test(head)) return get("kicad");
    if (head.startsWith("<") && /<eagle[\s>]/i.test(head)) return get("eagle");
    if (/^ISO-10303-21\s*;/i.test(head)) return get("step");
    if (/^\.HEADER\b[\s\S]*?\b(?:BOARD|LIBRARY)_FILE\b/im.test(head)) return get("idf");
    if (head.startsWith("<") && /<(?:[\w.-]+:)?EDMDDataSet\b/i.test(head)) return get("idx");
    if (/^\(export\b/i.test(head)) return get("netlist-kicad");
    if (ext === ".net" || ext === ".frp" || ext === ".txt") {
      if (head.startsWith("[") || /^\(\s*[\r\n]/.test(head)) return get("netlist-protel");
      if (ext !== ".txt") return null;
    }
    if (ext === ".csv" || ext === ".txt") {
      const header = head.split(/[\r\n]/, 1)[0].split(",").map(c => c.trim().replace(/^"|"$/g, "").toLowerCase());
      return header.includes("net") && header.some(c => ["designator", "ref", "reference", "component"].includes(c)) ? get("netlist-csv") : null;
    }
    if (ext === ".tsv") return null;
    if (ext === ".xlsx") return bytes[0] === 0x50 && bytes[1] === 0x4b ? get("altium-dblib") : null;
    if (ext === ".xml") return null;
    if (ext === ".dsn" || ext === ".olb") return bytes.length >= 8 && CFB.every((b, i) => bytes[i] === b) ? get("orcad") : null;
    if (ext === ".lst") {
      const len = Math.min(bytes.length, limits.sniffBytes);
      for (let i = 0; i < len; i++) {
        const b = bytes[i];
        if (b === 0 || (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)) return null;
      }
      return /^\(\s*\(\s*"[^"]+"/.test(head) && (
        /\(\s*base(?=\s|\))/i.test(head) ||
        /\(\s*(?:"[^"]+"|[^\s()"=]+)\s+(?:"[^"]+"|[^\s()"=]+)\s*=/.test(head) ||
        /^\(\s*\(\s*"[^"]+"\s*\)/.test(head)
      ) ? get("orcad") : null;
    }
    return named;
  }

  // Expand only the references the document view displays. Numeric record ranges preserve
  // zero padding. An adapter that reports a whole source section retains that section's count.
  function* unpack(values, skip) {
    for (const v of values) {
      if (v && typeof v === "object" && "first" in v) {
        const length = v.last - v.first + 1;
        if (skip >= length) { skip -= length; continue; }
        for (let n = v.first + skip; n <= v.last; n++) yield {object: v.prefix + String(n).padStart(v.width, "0"), count: 1};
        skip = 0;
      } else if (skip) skip--;
      else yield v && typeof v === "object" ? v : {object: v, count: 1};
    }
  }
  function* references(row, offset = 0) {
    for (const ref of row?.references || []) {
      if (!ref.grouped) { if (offset) offset--; else yield ref; continue; }
      if (offset >= ref.referenceCount) { offset -= ref.referenceCount; continue; }
      const ids = ref.ids && unpack(ref.ids, offset);
      for (const {object, count} of unpack(ref.objects, offset)) {
        const id = ids?.next().value?.object;
        yield {source: {file: ref.source.file, ...(object != null ? {object} : {})}, count,
          ...(ref.status ? {status: ref.status} : {}), ...(ref.reason ? {reason: ref.reason} : {}), ...(id != null ? {id} : {})};
      }
      offset = 0;
    }
  }
  // status pages only the kept, approximated, dropped or not applicable references of the kind.
  function referencePage(report, {kind, offset = 0, limit = 100, status} = {}) {
    if (!kind || typeof kind !== "string" || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 200) throw Error("Choose a report kind, a nonnegative offset and a page size from 1 to 200.");
    let row = report.kinds.find(row => row.kind === kind);
    if (row && status != null) {
      const refs = row.references.filter(ref => ref.status === status);
      row = {references: refs, referenceCount: refs.reduce((n, ref) => n + (ref.grouped ? ref.referenceCount : 1), 0)};
    }
    const total = row?.referenceCount || 0, items = [];
    if (offset < total) for (const ref of references(row, offset)) {
      items.push(ref);
      if (items.length === limit) break;
    }
    return {kind, ...(status != null ? {status} : {}), offset, total, items, nextOffset: offset + items.length < total ? offset + items.length : null};
  }

  return Object.freeze({limits, references, referencePage, get, list, forName, detect, extensions, accept,
    folderLibraries: () => folderLibraryList, folderLibrary: name => byFolderLibrary.get(suffix(name)) || null, foreignLibraryExtensions: () => foreignLibraryExts, foreignLibraryAccept: () => foreignLibraryAcceptText,
    isLibrary: name => libraries.has(suffix(name)), isCompanion: name => companions.has(suffix(name)), isProject: name => projects.has(suffix(name)),
    // A file that a design tool keeps beside its documents and Waffle does not read. Opened with them, it is left out and reported.
    isUnread: name => unread.has(suffix(name)), unrecognised: name =>
      Error(suffix(name) === ".dsn"
        ? "This is not an OrCAD Capture design. Other programs, such as Specctra autorouters, also write files named .dsn. Unrecognised input: " + name
        : suffix(name) === ".olb"
        ? "This is not an OrCAD Capture library. Unrecognised input: " + name
        : suffix(name) === ".lst"
        ? "This is not an OrCAD Capture variant list (.lst). Unrecognised input: " + name
        : "Choose a Waffle project or a supported design, library, netlist or mechanical file. Unrecognised input: " + name)});
})();
