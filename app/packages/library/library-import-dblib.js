"use strict";
if (!globalThis.WaffleLibraryPairing && typeof require === "function") require("./library-pairing.js");
if (!globalThis.WaffleReleasePreview && typeof require === "function") require("../../shell/project-io-staging/release-preview.js");
if (!globalThis.WaffleXML && typeof require === "function") require("../../shared/parsers/mcad-xml.js");

// Altium Database Library (.DbLib / .SVNDbLib) CSV/XLSX migration wizard.
// Parses INI field mappings, reads CSV (WaffleReleasePreview.csvRows) and XLSX
// (WaffleImportFormats.unzip + WaffleXML.parse) tables, resolves referenced symbol and footprint
// entries from chosen files or open folder libraries, and emits atomic draft definitions.
globalThis.WaffleLibraryImportDbLib = (() => {
  const clone = v => JSON.parse(JSON.stringify(v));
  const today = () => { try { return new Date().toISOString().slice(0, 10); } catch { return ""; } };
  const norm = s => String(s ?? "").trim().toLowerCase();
  const cleanVal = v => {
    const s = String(v ?? "").trim();
    return /^"(.*)"$/.test(s) ? s.slice(1, -1) : s;
  };
  const isTrue = v => /^(?:1|true|t|yes|y)$/i.test(String(v ?? "").trim());
  const baseName = p => String(p ?? "").replace(/\\/g, "/").split("/").filter(Boolean).pop() || "";
  const relNorm = p => String(p ?? "").replace(/\\/g, "/").replace(/^(?:[A-Za-z]:)?\/+/, "").replace(/^(?:\.\.?\/)+/, "").toLowerCase();

  function decodeText(input) {
    if (typeof input === "string") return input.replace(/^\uFEFF/, "");
    const b = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
    try { return new TextDecoder("utf-8", {fatal: true}).decode(b).replace(/^\uFEFF/, ""); }
    catch { return new TextDecoder("windows-1252").decode(b).replace(/^\uFEFF/, ""); }
  }

  // ------------------------------------------------------------------ .DbLib / .SVNDbLib INI
  const RESERVED_TARGETS = new Map([
    ["[library ref]", "symbolRefField"], ["library ref", "symbolRefField"], ["libraryref", "symbolRefField"],
    ["[symbol ref]", "symbolRefField"], ["symbol ref", "symbolRefField"], ["symbolref", "symbolRefField"],
    ["[library path]", "symbolPathField"], ["library path", "symbolPathField"], ["librarypath", "symbolPathField"],
    ["[symbol path]", "symbolPathField"], ["symbol path", "symbolPathField"], ["symbolpath", "symbolPathField"],
    ["[footprint ref]", "footprintRefField"], ["footprint ref", "footprintRefField"], ["footprintref", "footprintRefField"],
    ["[footprint path]", "footprintPathField"], ["footprint path", "footprintPathField"], ["footprintpath", "footprintPathField"],
    ["[description]", "descriptionField"], ["description", "descriptionField"],
    ["[comment]", "commentField"], ["comment", "commentField"], ["[value]", "commentField"], ["value", "commentField"]
  ]);

  function parseIni(text) {
    const decoded = decodeText(text);
    if (decoded.includes("\0")) throw Error("This .DbLib file is not valid text.");
    const sections = [];
    let current = {name: "", entries: {}};
    sections.push(current);
    for (const raw of decoded.split(/\r\n|\r|\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith(";") || line.startsWith("#")) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        current = {name: line.slice(1, -1).trim(), entries: {}};
        sections.push(current);
        continue;
      }
      const eq = line.indexOf("=");
      if (eq < 1) continue;
      const k = line.slice(0, eq).trim(), v = cleanVal(line.slice(eq + 1));
      current.entries[k.toLowerCase()] = {key: k, value: v};
    }
    return sections;
  }

  function parseDbLib(input, fileName = "") {
    const sections = parseIni(input);
    const out = {
      name: fileName,
      isSvn: /\.svndblib$/i.test(fileName),
      databaseType: "",
      connectionString: "",
      dataSourceHint: "",
      tableName: "",
      svnRepo: "",
      workingCopyRoot: "",
      keyField: "",
      symbolRefField: "",
      symbolPathField: "",
      footprintRefField: "",
      footprintPathField: "",
      descriptionField: "",
      commentField: "",
      links: [],
      parameters: [],
      tables: []
    };
    const linkMap = new Map();
    const recordLink = (idx, kind, field) => {
      if (!field) return;
      let l = linkMap.get(idx);
      if (!l) linkMap.set(idx, l = {index: idx, descField: "", urlField: ""});
      l[kind === "url" ? "urlField" : "descField"] = field;
    };
    const applyDirectField = (targetKey, fieldName) => {
      const slot = RESERVED_TARGETS.get(norm(targetKey));
      if (slot && fieldName) { out[slot] ||= fieldName; return true; }
      const lk = /^\[?componentlink(\d+)(description|url)\]?$/i.exec(String(targetKey || "").trim());
      if (lk && fieldName) { recordLink(Number(lk[1]), lk[2].toLowerCase(), fieldName); return true; }
      return false;
    };

    for (const sec of sections) {
      const sname = sec.name.toLowerCase(), e = sec.entries;
      const get = (...keys) => { for (const k of keys) if (e[k]?.value) return e[k].value; return ""; };
      if (/^(?:databaselinks|outputdatabaselinkfile|svndblib|table\d*|connection)?$/.test(sname) || sname === "") {
        out.databaseType ||= get("databasetype", "dbtype");
        out.connectionString ||= get("connectionstring");
        out.tableName ||= get("tablename", "defaulttablename", "table");
        out.svnRepo ||= get("svnrepository", "repositorypath", "repository");
        out.workingCopyRoot ||= get("workingcopyrootpath", "libraryrootpath");
        out.keyField ||= get("singlekeyfield", "key", "keyfield");
        if (sname.startsWith("table") && get("tablename")) out.tables.push(get("tablename"));
        for (const {key, value} of Object.values(e)) applyDirectField(key, value);
      }
      if (/^(?:fieldmap|mapping)\d*$/.test(sname) || /^field\d+$/.test(sname)) {
        const field = get("fieldname", "field", "databasefieldname", "column");
        const param = get("parametername", "param", "target", "name");
        const isKey = isTrue(get("iskey", "key"));
        const tbl = get("tablename");
        if (tbl && !out.tables.includes(tbl)) out.tables.push(tbl);
        if (isKey && field) out.keyField ||= field;
        if (field && param && !applyDirectField(param, field)) {
          out.parameters.push({field, name: param.replace(/^\[(.*)\]$/, "$1"), visible: isTrue(e.visibleonadd?.value ?? "true")});
        }
      } else if (/^(?:parameters|fieldmappings)$/.test(sname)) {
        for (const {key, value} of Object.values(e)) {
          if (!value) continue;
          if (!applyDirectField(value, key)) out.parameters.push({field: key, name: value, visible: true});
        }
      }
    }
    const dsMatch = /(?:^|;)\s*(?:Data Source|DBQ)\s*=\s*([^;]+)/i.exec(out.connectionString);
    if (dsMatch) out.dataSourceHint = cleanVal(dsMatch[1]);
    out.links = [...linkMap.values()].sort((a, b) => a.index - b.index);
    const hint = (out.dataSourceHint || out.databaseType || "").toLowerCase();
    out.needsExternalExport = !!hint && !/\.(?:csv|xlsx|tsv)$/i.test(hint) && !/\b(?:csv|excel)\b/i.test(out.databaseType);
    return out;
  }

  // ------------------------------------------------------------------ CSV & XLSX
  function tableFromGrid(grid) {
    const clean = (grid || []).filter(r => r.some(c => String(c ?? "").trim() !== ""));
    if (!clean.length) return {headers: [], rows: []};
    const rawHeaders = clean[0].map(c => String(c ?? "").trim());
    const headers = [], seen = new Map();
    for (let i = 0; i < rawHeaders.length; i++) {
      let h = rawHeaders[i] || `Column${i + 1}`;
      const count = seen.get(h) || 0;
      seen.set(h, count + 1);
      if (count > 0) h = `${h}_${count + 1}`;
      headers.push(h);
    }
    const rows = clean.slice(1).map(r => {
      const obj = {};
      for (let i = 0; i < headers.length; i++) obj[headers[i]] = String(r[i] ?? "").trim();
      return obj;
    });
    return {headers, rows};
  }

  function parseCsv(input, fileName = "") {
    const text = decodeText(input);
    const firstLine = text.split(/\r\n|\r|\n/).find(l => l.trim()) || "";
    const sep = /\.tsv$/i.test(fileName) || (firstLine.includes("\t") && !firstLine.includes(",")) ? "\t" : ",";
    const grid = globalThis.WaffleReleasePreview?.csvRows?.(text, Infinity, sep);
    if (!grid) throw Error("CSV parser is unavailable in this build.");
    return tableFromGrid(grid);
  }

  function colIndex(ref) {
    const m = /^[A-Z]+/i.exec(String(ref || ""));
    if (!m) return -1;
    let n = 0;
    for (const ch of m[0].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  function cellText(node) {
    let out = "";
    for (const c of node?.children || []) {
      if (c.local === "t") out += c.text || "";
      else if (c.local === "r") out += cellText(c);
    }
    return out;
  }

  function resolveZipTarget(baseDir, target) {
    const raw = String(target || "").replace(/\\/g, "/").trim();
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
    const parts = raw.startsWith("/") ? [] : baseDir.split("/").filter(Boolean);
    for (const seg of raw.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (parts.length) parts.pop(); }
      else parts.push(seg);
    }
    return parts.join("/");
  }

  function parseXlsx(bytes, opts = {}) {
    const unzip = globalThis.WaffleImportFormats?.unzip;
    const XML = globalThis.WaffleXML;
    if (!unzip || !XML) throw Error("XLSX parsing requires WaffleImportFormats and WaffleXML.");
    const entries = unzip(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0));
    const entryMap = new Map();
    for (const [k, v] of entries) entryMap.set(resolveZipTarget("", k), v);
    const xmlOf = path => {
      const raw = entryMap.get(path);
      return raw ? XML.parse(new TextDecoder("utf-8").decode(raw)) : null;
    };

    // Shared strings
    const shared = [];
    const ssDoc = xmlOf("xl/sharedStrings.xml");
    if (ssDoc) for (const si of ssDoc.children || []) if (si.local === "si") shared.push(cellText(si));

    // Sheet list via workbook.xml + workbook.xml.rels
    const rels = new Map();
    const relsDoc = xmlOf("xl/_rels/workbook.xml.rels");
    if (relsDoc) {
      for (const rel of relsDoc.children || []) {
        if (rel.local === "Relationship" && rel.attrs.Id && rel.attrs.Target) {
          const resolved = resolveZipTarget("xl", rel.attrs.Target);
          const target = resolved && !entryMap.has(resolved) && resolved.startsWith("xl/xl/") && entryMap.has(resolved.slice(3))
            ? resolved.slice(3) : resolved;
          if (target) rels.set(rel.attrs.Id, target);
        }
      }
    }
    const wbDoc = xmlOf("xl/workbook.xml");
    const sheetSpecs = [];
    const sheetsEl = wbDoc?.children?.find(c => c.local === "sheets");
    for (const sh of sheetsEl?.children || []) {
      if (sh.local !== "sheet") continue;
      const rid = sh.attrs["r:id"] || sh.attrs.id || "";
      const target = rels.get(rid) || `xl/worksheets/sheet${sheetSpecs.length + 1}.xml`;
      if (entryMap.has(target)) sheetSpecs.push({name: sh.attrs.name || `Sheet${sheetSpecs.length + 1}`, path: target});
    }
    if (!sheetSpecs.length) {
      for (const path of [...entryMap.keys()].filter(k => /^(?:xl\/)?worksheets\/sheet\d+\.xml$/i.test(k)).sort()) {
        sheetSpecs.push({name: path.split("/").pop().replace(/\.xml$/i, ""), path});
      }
    }
    if (!sheetSpecs.length) throw Error("No worksheets were found in this .xlsx workbook.");

    const sheets = [];
    for (const spec of sheetSpecs) {
      const shDoc = xmlOf(spec.path);
      const dataEl = shDoc?.children?.find(c => c.local === "sheetData");
      const grid = [];
      let maxCol = 0;
      for (const rowEl of dataEl?.children || []) {
        if (rowEl.local !== "row") continue;
        const row = [];
        let fallbackIdx = 0;
        for (const c of rowEl.children || []) {
          if (c.local !== "c") continue;
          const idx = c.attrs.r ? colIndex(c.attrs.r) : fallbackIdx;
          fallbackIdx = idx + 1;
          let val = "";
          const t = c.attrs.t || "n";
          const vEl = c.children?.find(k => k.local === "v");
          if (t === "s") val = shared[Number(vEl?.text)] ?? "";
          else if (t === "inlineStr") val = cellText(c.children?.find(k => k.local === "is"));
          else if (t === "b") val = vEl?.text === "1" ? "TRUE" : "FALSE";
          else val = vEl?.text ?? "";
          row[idx] = val;
          if (idx + 1 > maxCol) maxCol = idx + 1;
        }
        grid.push(row);
      }
      for (const r of grid) for (let i = 0; i < maxCol; i++) if (r[i] === undefined) r[i] = "";
      sheets.push({name: spec.name, ...tableFromGrid(grid)});
    }
    const chosen = (opts.sheet && sheets.find(s => norm(s.name) === norm(opts.sheet))) || sheets.find(s => s.rows.length) || sheets[0];
    return {sheets, sheetName: chosen.name, headers: chosen.headers, rows: chosen.rows};
  }

  // ------------------------------------------------------------------ Resolution & Build
  function autoMapping(config, headers) {
    const findHeader = (...cands) => {
      for (const cand of cands) {
        if (!cand) continue;
        const hit = headers.find(h => norm(h) === norm(cand));
        if (hit) return hit;
      }
      return "";
    };
    return {
      keyField: findHeader(config?.keyField, "Part Number", "Key", "Name", "Component", "ID"),
      symbolRefField: findHeader(config?.symbolRefField, "Library Ref", "Symbol Ref", "Symbol", "SchLib Ref"),
      symbolPathField: findHeader(config?.symbolPathField, "Library Path", "Symbol Path", "SchLib Path"),
      footprintRefField: findHeader(config?.footprintRefField, "Footprint Ref", "Footprint", "Package", "PcbLib Ref"),
      footprintPathField: findHeader(config?.footprintPathField, "Footprint Path", "PcbLib Path"),
      descriptionField: findHeader(config?.descriptionField, "Description"),
      commentField: findHeader(config?.commentField, "Comment", "Value")
    };
  }

  function parseSourceFile(f) {
    if (f.parsed) return f.parsed;
    if (Array.isArray(f.library)) return (f.parsed = {library: f.library, sourceKind: f.sourceKind});
    const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes || 0);
    const name = String(f.name || "");
    if (/\.(?:schlib|pcblib|intlib)$/i.test(name) && globalThis.WaffleAltiumIO?.read) {
      const r = WaffleAltiumIO.read(name, bytes, {sha256: f.sha256});
      return (f.parsed = {library: r.library || [], sourceKind: /\.intlib$/i.test(name) ? "altium-intlib" : /\.pcblib$/i.test(name) ? "altium-pcblib" : "altium-schlib"});
    }
    if (/\.(?:lbr|kicad_sym|kicad_mod)$/i.test(name) && globalThis.WaffleImportFormats?.read) {
      const r = WaffleImportFormats.read(name, bytes);
      return (f.parsed = {library: r.library || [], sourceKind: /\.lbr$/i.test(name) ? "eagle-lbr" : undefined});
    }
    return (f.parsed = {library: []});
  }

  function collectPools(sourceFiles = [], libraries = []) {
    const entries = [];
    for (const f of sourceFiles) {
      const p = parseSourceFile(f);
      const filePath = relNorm(f.path || f.name), fileBase = baseName(f.name).toLowerCase();
      for (const d of p.library || []) {
        entries.push({
          def: d, file: f.name, sha256: f.sha256 || null, filePath, fileBase,
          fpFile: f.name, fpSha256: f.sha256 || null, fpPath: filePath, fpBase: fileBase,
          sourceKind: p.sourceKind || d.source?.kind
        });
      }
    }
    for (const lib of libraries) {
      for (const d of lib.defs || []) {
        const srcFile = d.source?.file || d.stub?.files?.[0] || d.stub?.footprint || "";
        const fpSrcFile = d.source?.footprint?.file || d.stub?.footprint || srcFile;
        const sha256 = d.source?.sha256 || (srcFile && lib.digests?.[srcFile]) || null;
        const fpSha256 = d.source?.footprint?.sha256 || (fpSrcFile && lib.digests?.[fpSrcFile]) || sha256;
        entries.push({
          def: d, lib, file: srcFile || lib.name, sha256,
          filePath: relNorm(srcFile), fileBase: baseName(srcFile).toLowerCase(),
          fpFile: fpSrcFile || lib.name, fpSha256,
          fpPath: relNorm(fpSrcFile), fpBase: baseName(fpSrcFile).toLowerCase(),
          sourceKind: d.source?.kind || d.stub?.kind
        });
      }
    }
    return entries;
  }

  function applyMaterialized(entry, full) {
    if (!full) return;
    entry.def = full;
    const srcFile = full.source?.file || entry.file;
    const fpFile = full.source?.footprint?.file || full.source?.file || entry.fpFile;
    entry.file = srcFile;
    entry.sha256 = full.source?.sha256 || entry.sha256;
    entry.filePath = relNorm(srcFile);
    entry.fileBase = baseName(srcFile).toLowerCase();
    entry.fpFile = fpFile;
    entry.fpSha256 = full.source?.footprint?.sha256 || full.source?.sha256 || entry.fpSha256;
    entry.fpPath = relNorm(fpFile);
    entry.fpBase = baseName(fpFile).toLowerCase();
    entry.sourceKind = full.source?.kind || entry.sourceKind;
  }

  function findMatch(entries, ref, pathHint, kind) {
    const wantRef = norm(ref);
    if (!wantRef) return null;
    const isKind = e => kind === "symbol" ? !!e.def.symbol : !!e.def.footprint;
    const nameMatch = e => norm(e.def.name) === wantRef || (kind === "footprint" && norm(e.def.footprint?.name) === wantRef);
    const candidates = entries.filter(e => isKind(e) && nameMatch(e));
    if (!candidates.length) return null;
    if (pathHint) {
      const wantRel = relNorm(pathHint), wantBase = baseName(pathHint).toLowerCase();
      const pathOf = e => kind === "footprint" ? (e.fpPath ?? e.filePath) : e.filePath;
      const baseOf = e => kind === "footprint" ? (e.fpBase ?? e.fileBase) : e.fileBase;
      const byPath = candidates.filter(e => {
        const ep = pathOf(e), eb = baseOf(e);
        return (ep && (ep === wantRel || ep.endsWith("/" + wantRel))) || (wantBase && eb === wantBase);
      });
      if (byPath.length) return byPath[0];
    }
    return candidates[0];
  }

  function buildFromEntries({config, rows = [], headers = [], existing = [], fileName = "", sha256 = null, tableName = ""}, entries, map) {
    const existingKeys = new Set((existing || []).filter(d => d.source?.kind === "altium-dblib").map(d => norm(d.source.file) + "\0" + norm(d.source.entry)));
    const controlCols = new Set([map.keyField, map.symbolRefField, map.symbolPathField, map.footprintRefField, map.footprintPathField, map.descriptionField, map.commentField].filter(Boolean).map(norm));
    const configuredParams = new Map((config?.parameters || []).map(p => [norm(p.field), p.name]));
    const sourceFile = fileName || config?.name || tableName || "Database.DbLib";
    const report = {total: 0, paired: 0, symbolOnly: 0, footprintOnly: 0, skipped: 0, unmatched: [], mismatches: [], notes: []};
    const library = [], previews = [], A = globalThis.Waffle;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const symRef = map.symbolRefField ? String(row[map.symbolRefField] ?? "").trim() : "";
      const fpRef = map.footprintRefField ? String(row[map.footprintRefField] ?? "").trim() : "";
      const keyVal = map.keyField ? String(row[map.keyField] ?? "").trim() : "";
      const entryName = keyVal || symRef || fpRef;
      if (!entryName) continue;
      report.total++;

      const symPath = map.symbolPathField ? String(row[map.symbolPathField] ?? "").trim() : "";
      const fpPath = map.footprintPathField ? String(row[map.footprintPathField] ?? "").trim() : "";
      const symHit = symRef ? findMatch(entries, symRef, symPath, "symbol") : null;
      const fpHit = fpRef ? findMatch(entries, fpRef, fpPath, "footprint") : null;

      if (!symHit && !fpHit) {
        report.unmatched.push({entry: entryName, symbol: symRef, footprint: fpRef, reason: symRef ? "Symbol not found" : "No symbol or footprint reference"});
        previews.push({key: entryName, symbol: symRef || "—", footprint: fpRef || "—", status: "Missing", tone: "danger"});
        continue;
      }
      if (fpRef && !fpHit) {
        report.unmatched.push({entry: entryName, symbol: symRef, footprint: fpRef, reason: "Footprint " + fpRef + " not found"});
      }
      if (existingKeys.has(norm(sourceFile) + "\0" + norm(entryName))) {
        report.skipped++;
        previews.push({key: entryName, symbol: symRef || "—", footprint: fpRef || "—", status: "Existing", tone: "neutral"});
        continue;
      }

      const symDef = symHit?.def, fpDef = fpHit?.def;
      const params = Object.assign({}, symDef?.parameters || {});
      for (const col of headers.length ? headers : Object.keys(row)) {
        const nc = norm(col);
        if (controlCols.has(nc)) continue;
        const val = String(row[col] ?? "").trim();
        if (!val) continue;
        const paramName = configuredParams.get(nc) || col;
        if (!/^(__proto__|constructor|prototype)$/i.test(paramName)) params[paramName] = val;
      }
      for (const link of config?.links || []) {
        const url = link.urlField ? String(row[link.urlField] ?? "").trim() : "";
        const desc = link.descField ? String(row[link.descField] ?? "").trim() : "";
        if (url) params[`ComponentLink${link.index}URL`] = url;
        if (desc) params[`ComponentLink${link.index}Description`] = desc;
      }

      const description = (map.descriptionField ? String(row[map.descriptionField] ?? "").trim() : "") || symDef?.description || "";
      const value = (map.commentField ? String(row[map.commentField] ?? "").trim() : "") || params.Value || params.Comment || symDef?.value || entryName;
      const footprint = fpDef?.footprint ? clone(fpDef.footprint) : (symDef?.footprint && !fpRef ? clone(symDef.footprint) : null);
      const src = {
        kind: "altium-dblib",
        file: sourceFile,
        ...(sha256 ? {sha256} : {}),
        entry: entryName,
        ...(tableName ? {table: tableName} : {}),
        date: today(),
        ...(symHit ? {symbol: {file: symHit.file, ...(symHit.sha256 ? {sha256: symHit.sha256} : {}), entry: symDef.name}} : {}),
        ...(fpHit ? {footprint: {file: fpHit.fpFile || fpHit.file, ...(fpHit.fpSha256 || fpHit.sha256 ? {sha256: fpHit.fpSha256 || fpHit.sha256} : {}), entry: fpDef.footprint.name || fpDef.name}} : {})
      };

      const def = {
        id: A ? A.id() : "dblib-" + (i + 1) + "-" + Math.random().toString(36).slice(2, 8),
        name: entryName,
        description,
        category: symDef && footprint ? "Imported components" : symDef ? "Imported symbols" : "Imported footprints",
        prefix: symDef?.prefix || "U",
        value,
        ...(symDef?.symbol ? {symbol: clone(symDef.symbol)} : {}),
        ...(symDef?.schDrawing ? {schDrawing: clone(symDef.schDrawing)} : {}),
        ...(symDef?.pinMap ? {pinMap: clone(symDef.pinMap)} : {}),
        ...(symDef?.models ? {models: clone(symDef.models)} : {}),
        ...(footprint ? {footprint, footprintName: footprint.name || fpRef} : (fpRef ? {footprintName: fpRef} : {})),
        parameters: params,
        sourceName: sourceFile,
        state: "draft",
        source: src
      };
      if (fpDef?.footprint?.height && def.footprint && !def.footprint.height) def.footprint.height = fpDef.footprint.height;
      const model3d = fpDef?.model3d || fpDef?.footprint?.model3d;
      if (model3d && !def.model3d) def.model3d = clone(model3d);

      if (def.symbol && def.footprint) {
        const P = globalThis.WaffleLibraryPairing;
        const {noPad, noPin} = P.difference(P.pinsOf(def), P.padsOf(def.footprint), def.pinMap);
        if (noPad.length || noPin.length) report.mismatches.push({name: def.name, noPad, noPin});
        report.paired++;
      } else if (def.symbol) report.symbolOnly++;
      else report.footprintOnly++;

      previews.push({
        key: entryName,
        symbol: symDef ? symDef.name : (symRef ? symRef + " (missing)" : "—"),
        footprint: footprint ? footprint.name : (fpRef ? fpRef + " (missing)" : "—"),
        status: def.symbol && def.footprint ? "Ready" : fpRef && !fpHit ? "No footprint" : "Symbol only",
        tone: fpRef && !fpHit ? "warn" : "ok"
      });
      library.push(def);
    }

    if (report.paired) report.notes.push(`Resolved ${report.paired} atomic component${report.paired === 1 ? "" : "s"} from database table.`);
    if (report.unmatched.length) report.notes.push(`${report.unmatched.length} row${report.unmatched.length === 1 ? "" : "s"} had missing symbol or footprint references.`);
    if (report.mismatches.length) report.notes.push(`${report.mismatches.length} component${report.mismatches.length === 1 ? " has" : "s have"} pin/pad mismatches.`);
    return {library, report, previews};
  }

  function buildDefinitions(opts = {}) {
    const map = opts.mapping || autoMapping(opts.config, opts.headers || []);
    const entries = collectPools(opts.sourceFiles, opts.libraries);
    return buildFromEntries(opts, entries, map);
  }

  async function buildDefinitionsAsync(opts = {}) {
    const S = globalThis.WaffleLibrarySources;
    let libraries = opts.libraries || [];
    if (S?.openMetadata && libraries.some(l => l.unopened)) {
      await Promise.all(libraries.map(l => l.unopened ? S.openMetadata(l.id)?.catch(() => null) : null));
      if (S.libraries) libraries = S.libraries();
    }
    const map = opts.mapping || autoMapping(opts.config, opts.headers || []);
    const entries = collectPools(opts.sourceFiles, libraries);
    const rows = opts.rows || [];
    const matchedStubs = new Set();
    for (const row of rows) {
      const symRef = map.symbolRefField ? String(row[map.symbolRefField] ?? "").trim() : "";
      const fpRef = map.footprintRefField ? String(row[map.footprintRefField] ?? "").trim() : "";
      const symPath = map.symbolPathField ? String(row[map.symbolPathField] ?? "").trim() : "";
      const fpPath = map.footprintPathField ? String(row[map.footprintPathField] ?? "").trim() : "";
      for (const hit of [symRef && findMatch(entries, symRef, symPath, "symbol"), fpRef && findMatch(entries, fpRef, fpPath, "footprint")]) {
        if (hit?.def?.stub && hit.lib) matchedStubs.add(hit);
      }
    }
    if (matchedStubs.size && S?.load) {
      const pending = new Map();
      for (const entry of matchedStubs) {
        let byId = pending.get(entry.lib);
        if (!byId) pending.set(entry.lib, byId = new Map());
        if (!byId.has(entry.def.id)) byId.set(entry.def.id, S.load(entry.lib, entry.def.id));
        applyMaterialized(entry, await byId.get(entry.def.id));
      }
    }
    return buildFromEntries(opts, entries, map);
  }

  // ------------------------------------------------------------------ UI Dialog (WaffleShell.dialog + WaffleUIKit)
  function pickFilesInput(accept, onPick, onError) {
    const input = document.createElement("input");
    input.type = "file"; input.multiple = true; if (accept) input.accept = accept;
    input.hidden = true;
    input.onchange = async () => {
      const list = [...(input.files || [])];
      input.remove();
      if (!list.length) return;
      try { await onPick(list); }
      catch (err) { onError?.(err); }
    };
    input.addEventListener("cancel", () => input.remove());
    document.body.append(input); input.click();
  }

  async function readFileBytes(file) { return new Uint8Array(await file.arrayBuffer()); }

  function openDialog(ctx, opts = {}) {
    const k = globalThis.WaffleUIKit, dialogHost = globalThis.WaffleShell || globalThis.WaffleUI;
    if (!k || !dialogHost?.dialog) throw Error("UI library is unavailable.");

    const state = {
      configFile: null,
      config: null,
      tableFile: null,
      tableBytes: null,
      tableExt: "",
      xlsx: null,
      sheetName: "",
      headers: [],
      rows: [],
      sourceFiles: [],
      mapping: null,
      errorMessage: "",
      built: {library: [], report: {total: 0, paired: 0, unmatched: [], mismatches: []}, previews: []}
    };

    const noticeSlot = k.el("div");
    const dbBadge = k.badge("None selected", "neutral");
    const tableBadge = k.badge("None selected", "neutral");
    const libBadge = k.badge("Open library sources used automatically", "neutral");
    const sheetSelect = k.select([], {label: "Excel sheet", onChange: () => {
      if (!state.xlsx) return;
      state.sheetName = sheetSelect.value;
      const sh = state.xlsx.sheets.find(s => s.name === state.sheetName) || state.xlsx.sheets[0];
      state.headers = sh.headers; state.rows = sh.rows;
      state.mapping = autoMapping(state.config, state.headers);
      syncMappingOptions();
      recompute();
    }});
    sheetSelect.disabled = true;

    const mapKeys = [
      ["keyField", "Key / Part number"],
      ["symbolRefField", "Symbol ref"],
      ["symbolPathField", "Symbol library path"],
      ["footprintRefField", "Footprint ref"],
      ["footprintPathField", "Footprint library path"],
      ["descriptionField", "Description"],
      ["commentField", "Value / Comment"]
    ];
    const mapSelects = {};
    const mappingSection = k.section("Column mapping");
    for (const [key, label] of mapKeys) {
      const sel = k.select([{value: "", label: "(none)"}], {label, onChange: () => {
        if (state.mapping) { state.mapping[key] = sel.value; recompute(); }
      }});
      mapSelects[key] = sel;
      mappingSection.append(k.propRow(label, sel));
    }

    const previewSlot = k.el("div");
    const summaryStatus = k.statusLine("Select a CSV or XLSX table (and optional .DbLib/.SVNDbLib) to preview.");
    const setStatus = (text, toneName) => {
      const target = summaryStatus.querySelector(".ui-status-text") || summaryStatus;
      target.textContent = text;
      if (toneName) summaryStatus.dataset.tone = toneName;
      else delete summaryStatus.dataset.tone;
    };

    function syncNotice() {
      noticeSlot.textContent = "";
      if (state.errorMessage) {
        noticeSlot.append(k.notice({tone: "danger", live: true, title: "Couldn’t read file", text: state.errorMessage}));
      } else if (state.config?.needsExternalExport) {
        noticeSlot.append(k.notice({tone: "warn", title: "External database connection detected",
          text: `${state.config.databaseType || "Database"} (${state.config.dataSourceHint || "ODBC/OLEDB"}) cannot be queried directly in the browser. Export the component table to CSV or XLSX and load it below.`}));
      } else {
        noticeSlot.append(k.notice({tone: "info", text: "Load an optional .DbLib/.SVNDbLib INI manifest, a CSV or XLSX component table, and referenced .SchLib/.PcbLib/.IntLib files."}));
      }
    }

    const importAction = {
      label: "Import components",
      primary: true,
      run: async () => {
        try {
          if (!state.built.library.length) return false;
          const project = ctx.currentProject ? ctx.currentProject() : ctx.project;
          if (!project) return false;
          const added = state.built.library;
          ctx.edit(() => {
            for (const def of added) {
              project.library.push(def);
              globalThis.WaffleLibraryStore?.hoist(project, def);
            }
          }, undefined, [{library: added}, {fields: ["blobs"]}]);   // the new definitions and their 3D models stored once
          ctx.info?.(`Imported ${state.built.library.length} database library component${state.built.library.length === 1 ? "" : "s"} as drafts.`);
          opts.done?.("project");
          return true;
        } catch (err) {
          reportError(err);
          return false;
        }
      }
    };

    function reportError(err) {
      state.errorMessage = err?.message || String(err || "Could not read selected file.");
      syncNotice();
      setStatus(state.errorMessage, "danger");
      if (importAction.button) importAction.button.disabled = true;
    }

    function syncMappingOptions() {
      const optsList = [{value: "", label: "(none)"}, ...state.headers.map(h => ({value: h, label: h}))];
      for (const [key] of mapKeys) {
        const sel = mapSelects[key];
        sel.textContent = "";
        for (const o of optsList) {
          const opt = document.createElement("option");
          opt.value = o.value; opt.textContent = o.label;
          sel.append(opt);
        }
        sel.value = state.mapping?.[key] || "";
        sel.disabled = !state.headers.length;
      }
    }

    let recomputeSeq = 0;
    async function recompute() {
      const seq = ++recomputeSeq;
      syncNotice();
      previewSlot.textContent = "";
      if (!state.rows.length) {
        previewSlot.append(k.empty({text: "No component rows loaded yet."}));
        setStatus(state.errorMessage || "Select a CSV or XLSX table (and optional .DbLib/.SVNDbLib) to preview.", state.errorMessage ? "danger" : null);
        if (importAction.button) { importAction.button.disabled = true; importAction.button.textContent = "Import components"; }
        return;
      }
      if (importAction.button) importAction.button.disabled = true;
      setStatus("Resolving component references…");
      try {
        const libraries = globalThis.WaffleLibrarySources?.libraries?.() || [];
        const project = ctx.currentProject ? ctx.currentProject() : ctx.project;
        const built = await buildDefinitionsAsync({
          config: state.config, rows: state.rows, headers: state.headers, mapping: state.mapping,
          sourceFiles: state.sourceFiles, libraries, existing: project?.library || [],
          fileName: state.configFile || state.tableFile || "", tableName: state.sheetName || state.config?.tableName || ""
        });
        if (seq !== recomputeSeq) return;
        state.built = built;
        const shown = built.previews.slice(0, 50);
        previewSlot.append(k.analysisTable(["Key", "Symbol", "Footprint", "Status"], shown, row => {
          const tr = k.el("tr");
          const stCell = k.el("td"); stCell.append(k.badge(row.status, row.tone));
          tr.append(k.el("td", null, row.key), k.el("td", null, row.symbol), k.el("td", null, row.footprint), stCell);
          return tr;
        }));
        const count = built.library.length;
        setStatus(`${state.rows.length} rows · ${built.report.paired} paired · ${count} ready to import`);
        if (importAction.button) {
          importAction.button.disabled = !count;
          importAction.button.textContent = count ? `Import ${count} component${count === 1 ? "" : "s"}` : "Import components";
        }
      } catch (err) {
        if (seq === recomputeSeq) reportError(err);
      }
    }

    async function ingestFiles(files) {
      try {
        state.errorMessage = "";
        for (const file of files) {
          const bytes = await readFileBytes(file), lower = file.name.toLowerCase();
          if (/\.(?:dblib|svndblib)$/.test(lower)) {
            const config = parseDbLib(bytes, file.name);
            state.configFile = file.name;
            state.config = config;
            dbBadge.textContent = file.name;
            if (state.headers.length) state.mapping = autoMapping(state.config, state.headers);
          } else if (/\.(?:csv|tsv|txt)$/.test(lower)) {
            const parsed = parseCsv(bytes, file.name);
            state.tableFile = file.name; state.tableBytes = bytes; state.tableExt = "csv";
            state.xlsx = null; state.sheetName = "";
            state.headers = parsed.headers; state.rows = parsed.rows;
            sheetSelect.textContent = ""; sheetSelect.disabled = true;
            tableBadge.textContent = `${file.name} (${parsed.rows.length} rows)`;
            state.mapping = autoMapping(state.config, state.headers);
          } else if (/\.xlsx$/.test(lower)) {
            const xlsx = parseXlsx(bytes, {sheet: state.config?.tableName});
            state.tableFile = file.name; state.tableBytes = bytes; state.tableExt = "xlsx";
            state.xlsx = xlsx;
            state.sheetName = xlsx.sheetName;
            state.headers = xlsx.headers; state.rows = xlsx.rows;
            sheetSelect.textContent = "";
            for (const sh of xlsx.sheets) {
              const opt = document.createElement("option");
              opt.value = sh.name; opt.textContent = sh.name;
              sheetSelect.append(opt);
            }
            sheetSelect.value = state.sheetName;
            sheetSelect.disabled = xlsx.sheets.length <= 1;
            tableBadge.textContent = `${file.name} (${state.rows.length} rows)`;
            state.mapping = autoMapping(state.config, state.headers);
          } else if (/\.(?:schlib|pcblib|intlib|lbr|kicad_sym|kicad_mod)$/.test(lower)) {
            const sha = globalThis.WaffleSourceFile?.sha256 ? WaffleSourceFile.sha256(bytes) : null;
            const entry = {name: file.name, path: file.webkitRelativePath || file.name, bytes, sha256: sha};
            parseSourceFile(entry);
            state.sourceFiles = state.sourceFiles.filter(f => f.name !== file.name);
            state.sourceFiles.push(entry);
            libBadge.textContent = `${state.sourceFiles.length} library file${state.sourceFiles.length === 1 ? "" : "s"}`;
          }
        }
        syncMappingOptions();
        await recompute();
      } catch (err) {
        reportError(err);
      }
    }

    const filesSec = k.section("Source files");
    const inline = (...items) => { const row = k.el("div", "lib-prop-inline"); row.append(...items); return row; };
    filesSec.append(
      k.propRow("Manifest", inline(k.button("Choose .DbLib…", {size: "sm", run: () => pickFilesInput(".dblib,.svndblib", ingestFiles, reportError)}), dbBadge)),
      k.propRow("Table", inline(k.button("Choose CSV / XLSX…", {size: "sm", run: () => pickFilesInput(".csv,.tsv,.txt,.xlsx", ingestFiles, reportError)}), tableBadge)),
      k.propRow("Excel sheet", sheetSelect),
      k.propRow("Libraries", inline(k.button("Add .SchLib / .PcbLib…", {size: "sm", run: () => pickFilesInput(".schlib,.pcblib,.intlib,.lbr,.kicad_sym,.kicad_mod", ingestFiles, reportError)}), libBadge))
    );

    const prevSec = k.section("Components");
    prevSec.append(previewSlot, summaryStatus);

    syncMappingOptions();
    recompute();
    const dlg = dialogHost.dialog({
      title: "Import Altium DbLib",
      label: "Import Altium DbLib",
      body: [noticeSlot, filesSec, mappingSection, prevSec],
      actions: [{label: "Cancel"}, importAction]
    });
    if (importAction.button) importAction.button.disabled = true;
    return dlg;
  }

  return Object.freeze({parseDbLib, parseCsv, parseXlsx, autoMapping, buildDefinitions, buildDefinitionsAsync, openDialog});
})();
