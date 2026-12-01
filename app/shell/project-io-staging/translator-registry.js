"use strict";

// File filters and capability discovery work offline in the browser and the desktop hosts.
// translator-table.js is the generated script form of translators.json.
globalThis.WaffleTranslatorRegistry = (() => {
  if (!globalThis.WaffleSlots && typeof importScripts !== "function" && typeof require === "function") {
    require("../../kernel/slots/slot-registry.js");
  }
  const limits = Object.freeze({sniffBytes: 8192, files: 500, fileBytes: 256 * 1048576, totalBytes: 1024 * 1048576});
  const directions = ["import", "export"];
  const suffix = name => /\.[^./\\]+$/.exec(String(name || "").toLowerCase())?.[0] || "";
  let cached = null;

  function ensureStandardDescriptors() {
    const S = globalThis.WaffleSlots;
    if (!S?.register || !S?.providers) return;
    if (S.providers("translator.descriptor").some(p => p.id === "waffle.translators.descriptors")) return;
    S.register({
      id: "waffle.translators.descriptors",
      slot: "translator.descriptor",
      packageId: "waffle.translators",
      name: "Waffle Translators",
      standard: true,
      priority: 0,
      impl: {read: () => globalThis.WaffleTranslatorTable || []},
    });
  }

  try {
    globalThis.WaffleSlots?.onChange?.(ev => {
      if (ev?.type === "reset" || ev?.type === "safeMode" || ev?.slot === "translator.descriptor") cached = null;
    });
  } catch {}

  function normalizeRow(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return null;
    const row = {...raw};
    if (!Array.isArray(row.extensions)) row.extensions = [];
    if (row.modules && typeof row.modules === "object") {
      row.modules = {...row.modules};
      for (const [k, value] of Object.entries(row.modules)) {
        if (Array.isArray(value)) row.modules[k] = Object.freeze([...value]);
        else if (value && typeof value === "object") Object.freeze(value);
      }
      Object.freeze(row.modules);
    }
    for (const value of Object.values(row)) if (value && typeof value === "object" && !Object.isFrozen(value)) Object.freeze(value);
    return Object.freeze(row);
  }

  function index() {
    if (cached) return cached;
    ensureStandardDescriptors();
    const S = globalThis.WaffleSlots;
    const packs = S?.read ? S.read("translator.descriptor") : [{data: globalThis.WaffleTranslatorTable || []}];
    const rows = [], byId = new Map(), byExtension = new Map();
    const libraries = new Set(), projects = new Set([".waffle", ".zip"]);
    for (const pack of packs) {
      const data = pack?.data;
      const items = Array.isArray(data) ? data
        : Array.isArray(data?.descriptors) ? data.descriptors
        : (data && typeof data === "object" && typeof data.id === "string") ? [data] : [];
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const normInput = {
          ...raw,
          ...(Array.isArray(raw.extensions) ? {extensions: raw.extensions.map(e => String(e).toLowerCase())} : {}),
          ...(Array.isArray(raw.libraryExtensions) ? {libraryExtensions: raw.libraryExtensions.map(e => String(e).toLowerCase())} : {}),
          ...(Array.isArray(raw.projectExtensions) ? {projectExtensions: raw.projectExtensions.map(e => String(e).toLowerCase())} : {}),
        };
        const row = normalizeRow(normInput);
        if (!row) continue;
        byId.set(row.id, row);
      }
    }
    for (const row of byId.values()) {
      rows.push(row);
      for (const ext of row.extensions) {
        const key = String(ext).toLowerCase();
        if (!byExtension.has(key)) byExtension.set(key, []);
        byExtension.get(key).push(row);
      }
      if (row.import) {
        for (const ext of row.libraryExtensions || []) libraries.add(String(ext).toLowerCase());
        for (const ext of row.projectExtensions || []) projects.add(String(ext).toLowerCase());
      }
    }
    Object.freeze(rows);
    cached = {rows, byId, byExtension, libraries, projects};
    return cached;
  }

  const list = direction => {
    const rows = index().rows;
    return direction == null ? rows.slice() : directions.includes(direction) ? rows.filter(row => row[direction]) : [];
  };
  const get = id => index().byId.get(id) || null;
  const forName = (name, direction = "import") =>
    (index().byExtension.get(suffix(name)) || []).find(row => direction == null || directions.includes(direction) && row[direction]) || null;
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
  function referencePage(report, {kind, offset = 0, limit = 100} = {}) {
    if (!kind || typeof kind !== "string" || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > 200) throw Error("Choose a report kind, a nonnegative offset and a page size from 1 to 200.");
    const row = report.kinds.find(row => row.kind === kind);
    const total = row?.referenceCount || 0, items = [];
    if (offset < total) for (const ref of references(row, offset)) {
      items.push(ref);
      if (items.length === limit) break;
    }
    return {kind, offset, total, items, nextOffset: offset + items.length < total ? offset + items.length : null};
  }

  return Object.freeze({limits, references, referencePage, get, list, forName, detect, extensions, accept,
    isLibrary: name => index().libraries.has(suffix(name)), isProject: name => index().projects.has(suffix(name))});
})();
