"use strict";
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
// Binary Altium Designer® library writers (.SchLib and .PcbLib) inside MS-CFB
// compound documents. Built strictly from public format descriptions and
// Waffle's own Altium importers (sch-import.js, pcb-import.js) via the shared
// WaffleAltiumRecords codec. See CONTRIBUTING.md for permitted sources.
//
//   WaffleAltiumLibraryExport.exportSchLib(input, options) -> {name, bytes, counts, diagnostics}
//   WaffleAltiumLibraryExport.exportPcbLib(input, options) -> {name, bytes, counts, diagnostics, patternMap}
//
// `input` may be a Waffle project (exports all library definitions carrying a
// symbol / footprint) or an array of Waffle library definitions.
globalThis.WaffleAltiumLibraryExport = (() => {
  const A = () => globalThis.Waffle;
  const AR = globalThis.WaffleAltiumRecords;
  const MIL = AR.MIL, DXP = AR.DXP, TICK = AR.TICK, TICK_SCALE = 1 / TICK;
  const encode = AR.encodeCp1252, clean = AR.cleanField, record = AR.record;
  const T = AR.T, TRUE = AR.TRUE, n4 = AR.n4, uniqueId = AR.uniqueId, guid = AR.guid, mod = AR.mod;
  const dxp = AR.dxp, mil = AR.mil, ticks = AR.ticks;
  const concatBytes = AR.concatBytes, u32Bytes = AR.u32Bytes, binaryFrame = AR.binaryFrame;
  const textBlock = AR.textBlock, shortStringBytes = AR.shortStringBytes, shortStringBlock = AR.shortStringBlock;
  function safeBaseName(s, fallback = "Document") {
    const leaf = String(s || "").split(/[\\/]/).pop() || "";
    let cleanName = leaf.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/^[.\s]+|[.\s]+$/g, "");
    if (!cleanName || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleanName)) cleanName = cleanName ? "_" + cleanName : fallback;
    return cleanName;
  }
  const fileName = (s, ext) => safeBaseName(s, "Document") + ext;
  const notebook = () => { const m = new Map(); return {add: s => m.set(s, (m.get(s) || 0) + 1), list: () => [...m].map(([s, k]) => s + (k > 1 ? " (" + k + " instances)" : ""))}; };

  // ---------------------------------------------------------------- checksums, base64, zlib & CFB
  function crc32(bytes) {
    if (globalThis.WaffleZip?.crc32) return globalThis.WaffleZip.crc32(bytes);
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c ^= bytes[i];
      for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function adler32(bytes) {
    let a = 1, b = 0;
    for (let i = 0; i < bytes.length; i++) { a = (a + bytes[i]) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
  }
  function deflateStored(raw) {
    const maxBlock = 65535;
    const chunks = [];
    for (let off = 0; off < raw.length || (off === 0 && raw.length === 0); off += maxBlock) {
      const len = Math.min(maxBlock, raw.length - off);
      const last = off + len >= raw.length ? 1 : 0;
      const hdr = new Uint8Array(5);
      hdr[0] = last;
      hdr[1] = len & 0xff; hdr[2] = (len >>> 8) & 0xff;
      const nlen = (~len) & 0xffff;
      hdr[3] = nlen & 0xff; hdr[4] = (nlen >>> 8) & 0xff;
      chunks.push(hdr, raw.subarray(off, off + len));
      if (raw.length === 0) break;
    }
    return concatBytes(chunks);
  }
  function zlibCompress(raw) {
    const src = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    let deflated = null;
    const ZD = globalThis.WaffleZipDeflate;
    if (typeof ZD === "function") {
      try {
        const writer = new ZD({level: 6});
        const first = writer.append(src), last = writer.flush();
        deflated = first?.length ? concatBytes([first, last]) : last;
      } catch { deflated = null; }
    }
    if (!deflated) deflated = deflateStored(src);
    const out = new Uint8Array(2 + deflated.length + 4);
    out[0] = 0x78; out[1] = 0x9c;
    out.set(deflated, 2);
    const a = adler32(src);
    out[out.length - 4] = (a >>> 24) & 0xff;
    out[out.length - 3] = (a >>> 16) & 0xff;
    out[out.length - 2] = (a >>> 8) & 0xff;
    out[out.length - 1] = a & 0xff;
    return out;
  }
  function decodeBase64(b64) {
    if (globalThis.WaffleBase64?.decode) return globalThis.WaffleBase64.decode(b64);
    const bin = atob(b64), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function cfbLib() {
    if (globalThis.CFB?.utils?.cfb_new) return globalThis.CFB;
    if (typeof require === "function") {
      try {
        const mod = require("../../shared/encoding-crypto/vendor/cfb.min.js");
        if (mod?.utils?.cfb_new) return mod;
      } catch { /* fall through */ }
    }
    throw Error("The MS-CFB compound file writer is unavailable.");
  }
  function buildCfb(streams) {
    const CFB = cfbLib();
    const cfb = CFB.utils.cfb_new();
    for (const [path, bytes] of streams) {
      CFB.utils.cfb_add(cfb, "/" + path.replace(/^\/+/, ""), bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    }
    const written = CFB.write(cfb, {type: "array"});
    return written instanceof Uint8Array ? written : new Uint8Array(written);
  }

  // Altium CFB storage directory names are limited to 31 characters, disallow
  // '/', '\', ':', '!', and must match CP1252 shortStringBlock keys in SectionKeys.
  // Restrict storage keys to printable ASCII and map any altered/long/colliding
  // name through SectionKeys.
  function makeSectionKeys(names, reserved = []) {
    const used = new Set([".", "..", "root entry", ...reserved.map(r => r.toLowerCase())]);
    const keys = [], mapped = [];
    for (const name of names) {
      const asciiOnly = String(name || "Item").replace(/[^ -~]|[\\/:!]/g, "_").trim();
      const sanitized = asciiOnly.replace(/^_+|_+$/g, "") ? asciiOnly : "Item";
      let key = sanitized;
      const needsShort = sanitized !== name || sanitized.length > 31 || used.has(sanitized.toLowerCase());
      if (needsShort) {
        const stem = sanitized.slice(0, 24).replace(/\s+$/, "") || "Item";
        key = stem.slice(0, 31);
        let n = 1;
        while (used.has(key.toLowerCase()) || key.length > 31) {
          const suffix = "_" + (++n);
          key = stem.slice(0, 31 - suffix.length) + suffix;
        }
      }
      used.add(key.toLowerCase());
      keys.push(key);
      if (key !== name) mapped.push([name, key]);
    }
    return {keys, mapped};
  }

  function extractDefs(input, field) {
    const raw = Array.isArray(input) ? input : (input?.library || []);
    return raw.filter(d => d && !d.mirrorOf && (field === "footprint" ? (d.footprint || d.footprints?.length) : d[field]));
  }

  // Canonical footprint deduplication shared by exportPcbLib and exportSchLib so
  // SchLib RECORD=45 MODELNAME references stay synchronized with disambiguated
  // PcbLib pattern names.
  const round4 = v => Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  function stripInstanceNoise(obj, extraSkip = null) {
    if (typeof obj === "number") return round4(obj);
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map(v => stripInstanceNoise(v, extraSkip));
    const out = {};
    for (const k of Object.keys(obj).sort()) {
      if (k === "net" || k === "sourceDrillTool" || k === "sourceRecord" || k === "shapeRecord" || k === "sourceTextBox" || extraSkip?.has(k)) continue;
      let v = obj[k];
      if (k === "angle" && typeof v === "number") v = mod(v, 360);
      out[k] = stripInstanceNoise(v, extraSkip);
    }
    return out;
  }
  function canonicalShape(s) {
    if (s?.kind === "path" && !s.arc && !s.closed && !s.fill && Array.isArray(s.points) && s.points.length === 2) {
      const a = s.points[0].map(round4), b = s.points[1].map(round4);
      const rev = a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
      return stripInstanceNoise(rev ? {...s, points: [b, a]} : s);
    }
    return stripInstanceNoise(s);
  }
  function canonicalBody(b, bodyModels) {
    if (!b || typeof b !== "object") return stripInstanceNoise(b);
    const copy = {...b};
    delete copy.ownerSide;
    if (copy.type === "extruded") {
      delete copy.angle;
    } else if (copy.type === "step") {
      const rot = Array.isArray(copy.rotation) ? copy.rotation : [0, 0, 0];
      if (Math.abs(rot[0] || 0) < 1e-4 && Math.abs(rot[1] || 0) < 1e-4) {
        const sign = copy.side === "Bottom" ? -1 : 1;
        copy.rotation = [0, 0, mod((copy.angle || 0) + sign * (rot[2] || 0), 360)];
        copy.angle = 0;
      }
      if (bodyModels && copy.modelId) {
        const rawAsset = bodyModels.get(copy.modelId);
        const actual = rawAsset?.assetId ? bodyModels.get(rawAsset.assetId) : rawAsset;
        const payload = actual?.zlib || actual?.stepText;
        if (typeof payload === "string") copy._payloadDigest = uniqueId(payload) + ":" + payload.length;
      }
    }
    return stripInstanceNoise(copy);
  }
  const canonSet = (list, mapFn = stripInstanceNoise) => (list || []).map(x => JSON.stringify(mapFn(x))).sort();
  function reflectBodyX(b) {
    const Atr = A(), refl = p => [-p[0], p[1]];
    const flipContour = c => c.map(g => g.kind === "arc" && Atr?.transformArc ? Atr.transformArc(g, refl, 0, true) : {kind: "line", a: refl(g.a), b: refl(g.b)});
    return {
      ...b,
      side: b.side === "Bottom" ? "Top" : "Bottom",
      ownerSide: b.ownerSide === "Bottom" ? "Top" : "Bottom",
      rings: (b.rings || []).map(r => r.map(refl)),
      ...(b.contour ? {contour: flipContour(b.contour)} : {}),
      at: refl([b.at?.[0] || 0, b.at?.[1] || 0]),
      angle: mod(180 - (b.angle || 0), 360)
    };
  }
  function collectBoardFootprintExtras(project) {
    const byDef = new Map();
    if (!project?.documents) return byDef;
    const defsById = new Map((project.library || []).filter(Boolean).map(d => [d.id, d]));
    for (const d of project.documents) {
      if (d?.kind !== "pcb") continue;
      const docModels = new Map((d.bodyModels || []).map(a => [a.id, a]));
      for (const item of d.items || []) {
        if (item.kind !== "part" || !item.def) continue;
        const rawDef = defsById.get(item.def);
        const isMirrored = !!rawDef?.mirrorOf;
        const canonId = rawDef?.mirrorOf || item.def;
        const itemSide = item.layer === "Bottom" ? "Bottom" : "Top";
        const existing = byDef.get(canonId);
        const hasPayload = Boolean(item.bodies3d?.length || item.model3d);
        if (existing && (existing._hasPayload && (!existing._fromMirror || isMirrored || !hasPayload))) continue;
        if (item.bodies3d?.length) {
          // Reflect a body iff its coordinate frame disagrees with the canonical definition's frame:
          // mirrorOf parts have X-reflected pads relative to canonId, while WafflePCBEdit.flip leaves
          // item.bodies3d in its pre-flip ownerSide frame (so bodyFlippedFromItem cancels isMirrored).
          const bodies3d = item.bodies3d.map(b => {
            const bodyFlippedFromItem = Boolean(b.ownerSide && b.ownerSide !== itemSide);
            return isMirrored !== bodyFlippedFromItem ? reflectBodyX(b) : b;
          });
          byDef.set(canonId, {bodies3d, bodyModels: docModels, height: item.height ?? existing?.height, _fromMirror: isMirrored, _hasPayload: true});
        } else if (item.model3d) {
          byDef.set(canonId, {model3d: item.model3d, height: item.height ?? existing?.height, _fromMirror: isMirrored, _hasPayload: true});
        } else if (!existing && Number.isFinite(item.height)) {
          byDef.set(canonId, {height: item.height, _fromMirror: isMirrored, _hasPayload: false});
        }
      }
    }
    return byDef;
  }
  function deduplicateFootprints(defs, project, report) {
    const boardExtras = collectBoardFootprintExtras(project);
    const byBase = new Map(); // baseLower -> [{pattern, sig}]
    const usedPatterns = new Set();
    const entries = [];
    const defToPattern = new Map();
    const allFor = def => {
      const list = [];
      const seen = new Set();
      const pushFp = (fp, primary) => {
        if (!fp || typeof fp !== "object") return;
        const key = clean(fp.name || "").trim().toLowerCase();
        if (key && seen.has(key)) return;
        if (key) seen.add(key);
        list.push({fp, primary});
      };
      if (def.footprint) pushFp(def.footprint, true);
      if (Array.isArray(def.footprints)) for (const alt of def.footprints) pushFp(alt, !def.footprint && !list.length);
      return list;
    };
    for (const [idx, def] of defs.entries()) {
      const extra = boardExtras.get(def.id);
      const mapKey = def.id || def;
      for (const [fi, {fp, primary}] of allFor(def).entries()) {
        const useExtra = primary ? extra : null;
        const bodies = fp.bodies3d?.length ? fp.bodies3d : useExtra?.bodies3d || [];
        const bodyModels = bodies.length ? new Map([...(useExtra?.bodyModels?.entries() || []), ...(fp.bodyModels || []).map(a => [a.id, a])]) : null;
        const m3 = (primary ? def.model3d : null) || fp.model3d || useExtra?.model3d || null;
        const height = Number(fp.height) || (primary ? Number(def.height) : 0) || Number(useExtra?.height) || 0;
        const base = clean(fp.name || (primary ? def.name : "") || "Footprint_" + (idx + 1) + (fi ? "_" + (fi + 1) : "")).trim() || "Footprint_" + (idx + 1);
        const baseKey = base.toLowerCase();
        const m3Digest = m3 ? (
          m3.sha256 || m3.model?.sha256 ||
          (typeof m3.stepText === "string" ? uniqueId(m3.stepText) + ":" + m3.stepText.length : "") ||
          (typeof m3.zlib === "string" ? uniqueId(m3.zlib) + ":" + m3.zlib.length : "") ||
          (typeof m3.model?.zlib === "string" ? uniqueId(m3.model.zlib) + ":" + m3.model.zlib.length : "")
        ) : "";
        const sig = JSON.stringify([
          canonSet(fp.pads),
          canonSet(fp.shapes, canonicalShape),
          canonSet(bodies, b => canonicalBody(b, bodyModels)),
          m3 ? [m3Digest, m3.file || "", stripInstanceNoise(m3.offset || null), stripInstanceNoise(m3.rotation || null), m3.flip || ""] : "",
          round4(height)
        ]);
        const group = byBase.get(baseKey);
        const hit = group?.find(x => x.sig === sig);
        const altKey = (typeof mapKey === "string" ? mapKey : "") + "\u0000" + baseKey;
        if (hit) {
          if (primary) defToPattern.set(mapKey, hit.pattern);
          defToPattern.set(fp, hit.pattern);
          if (typeof mapKey === "string") defToPattern.set(altKey, hit.pattern);
          continue;
        }
        let pattern = base, n = 1;
        while (usedPatterns.has(pattern.toLowerCase())) pattern = base + "_" + (++n);
        if (pattern !== base) report?.("Distinct footprint sharing name \"" + base + "\" exported as \"" + pattern + "\".");
        usedPatterns.add(pattern.toLowerCase());
        const rec = {def, fp, pattern, sig, extra: useExtra, primary};
        entries.push(rec);
        if (primary) defToPattern.set(mapKey, pattern);
        defToPattern.set(fp, pattern);
        if (typeof mapKey === "string") defToPattern.set(altKey, pattern);
        if (group) group.push(rec); else byBase.set(baseKey, [rec]);
      }
    }
    return {entries, defToPattern};
  }

  // ---------------------------------------------------------------- .SchLib binary writer
  const binaryPinPayload = AR.writeBinaryPin;

  function exportSchLib(input, options = {}) {
    const Atr = A(), project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "symbol");
    if (!defs.length) throw Error("No schematic symbols are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const counts = {components: 0, pins: 0, shapes: 0, parameters: 0};
    const libName = options.name || project?.name || "Library";

    // Resolve disambiguated footprint pattern names if a companion PcbLib map is provided or derivable.
    let patternMap = options.patternMap || null;
    if (!patternMap) {
      const fpDefs = extractDefs(project || input, "footprint");
      if (fpDefs.length) patternMap = deduplicateFootprints(fpDefs, project).defToPattern;
    }

    const usedNames = new Set();
    const namedDefs = defs.map((def, idx) => {
      const base = clean(def.name || def.libRef || "Component_" + (idx + 1)).trim() || "Component_" + (idx + 1);
      let ref = base, n = 1;
      while (usedNames.has(ref.toLowerCase())) ref = base + "_" + (++n);
      if (ref !== base) report("Duplicate symbol name \"" + base + "\" exported as \"" + ref + "\".");
      usedNames.add(ref.toLowerCase());
      return {def, ref};
    });
    const {keys, mapped} = makeSectionKeys(namedDefs.map(x => x.ref), ["FileHeader", "Storage", "SectionKeys"]);
    const P = p => [p[0], -p[1]];
    const at = (stem, p) => { const q = P(p); return [...dxp(stem + ".X", q[0]), ...dxp(stem + ".Y", q[1])]; };
    const pts = list => [["LOCATIONCOUNT", list.length], ...list.flatMap((p, i) => { const q = P(p); return [...dxp("X" + (i + 1), q[0]), ...dxp("Y" + (i + 1), q[1])]; })];
    const deg = v => Math.round(mod(v, 360) * 1000) / 1000;
    const linkName = k => String(k).replace(/^componentlink(\d+)(url|description)$/i, (_, n, f) => "ComponentLink" + n + (f.length === 3 ? "URL" : "Description"))
      .replace(/^helpurl$/i, "HelpURL");

    const streams = [];
    const headerFields = [
      ["HEADER", "Protel for Windows - Schematic Library Editor Binary File Version 5.0"],
      ["WEIGHT", 0], ["MINORVERSION", 9], ["UNIQUEID", uniqueId("schlib/" + libName)],
      ["FONTIDCOUNT", 1], ["SIZE1", 10], ["FONTNAME1", "Times New Roman"],
      ["USEMBCS", "T"], ["ISBOC", "T"], ["SHEETSTYLE", 9], ["BORDERON", "T"], ["SHEETNUMBERSPACESIZE", 4],
      ["AREACOLOR", 16317695], ["SNAPGRIDON", "T"], ["SNAPGRIDSIZE", 10], ["VISIBLEGRIDON", "T"], ["VISIBLEGRIDSIZE", 10],
      ["CUSTOMX", 2000], ["CUSTOMY", 2000], ["USECUSTOMSHEET", "T"], ["DISPLAY_UNIT", 4],
      ["COMPCOUNT", namedDefs.length]
    ];
    let totalWeight = 0;

    namedDefs.forEach(({def, ref}, idx) => {
      const sym = def.symbol, partCount = (sym.parts > 1 ? sym.parts : 1) + 1;
      const modeCount = Math.max(Array.isArray(sym.displayModes) ? sym.displayModes.length : 0, sym.alternate ? 2 : 1);
      const hasAlt = modeCount > 1, allModes = Array.from({length: modeCount}, (_, i) => i);
      const modeOf = x => Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : (x?.alt === true ? 1 : x?.alt === false ? 0 : null);
      const key = keys[idx];
      headerFields.push(["LIBREF" + idx, ref]);
      if (def.description) headerFields.push(["COMPDESCR" + idx, clean(def.description)]);
      headerFields.push(["PARTCOUNT" + idx, partCount]);

      const frames = [];
      const pushText = fields => { frames.push(textBlock(record(fields, report))); return frames.length - 1; };
      const owned = (owner, part, mode, fields) => pushText([
        ...fields.slice(0, 1), ["OWNERINDEX", owner], ["ISNOTACCESIBLE", "T"],
        ["OWNERPARTID", part], ...(mode ? [["OWNERPARTDISPLAYMODE", mode]] : []), ...fields.slice(1)
      ]);

      const kindCode = AR.COMPONENT_KIND_TO_CODE[def.componentKind] || (sym.netTie ? 3 : 0);
      pushText([
        ["RECORD", 1], ["LIBREFERENCE", ref],
        ...(def.description ? [["COMPONENTDESCRIPTION", clean(def.description)]] : []),
        ["PARTCOUNT", partCount], ["DISPLAYMODECOUNT", modeCount],
        ["OWNERPARTID", -1], ["CURRENTPARTID", 1], ["SHOWHIDDENFIELDS", "F"], ["SHOWHIDDENPINS", "F"],
        ...(kindCode ? [["COMPONENTKIND", kindCode]] : []),
        ["AREACOLOR", 11599871], ["COLOR", 128], ["PARTIDLOCKED", "F"], ["DESIGNITEMID", ref]
      ]);
      counts.components++;
      onFeature?.("Library symbol", "kept", def.id || ref);

      function curveRec(partId, mode, s, ink) {
        let c, a, b, sweep;
        const C = globalThis.WaffleSchCurves, arc = Atr.pathArc(s), bezier = !arc && C?.bezier(s);
        if (bezier) return owned(0, partId, mode, [["RECORD", 5], ["LINEWIDTH", 1], ["COLOR", ink], ...pts(bezier)]);
        const symArc = !arc && C?.arc(s), el = !arc && !symArc && C?.ellipse(s);
        if (arc) { const t = Atr.rad(arc.start); c = arc.c; a = [arc.r * Math.cos(t), -arc.r * Math.sin(t)]; b = [-arc.r * Math.sin(t), -arc.r * Math.cos(t)]; sweep = Atr.arcSweep(arc); }
        else if (symArc) { const t = Atr.rad(symArc.start); c = [symArc.x, symArc.y]; a = [symArc.r * Math.cos(t), symArc.r * Math.sin(t)]; b = [-symArc.r * Math.sin(t), symArc.r * Math.cos(t)]; sweep = symArc.end - symArc.start; }
        else if (el) ({c, a, b, sweep} = el);
        else return -1;
        const scale = Math.max(Math.hypot(...a), Math.hypot(...b));
        if (!(scale > 0) || Math.abs(a[0] * a[1] + b[0] * b[1]) > scale * (scale * 1e-5 + 4e-6)) return -1;
        const rx = Math.hypot(a[0], b[0]), ry = Math.hypot(a[1], b[1]);
        const angle = t => { const r = Atr.rad(t), x = a[0] * Math.cos(r) + b[0] * Math.sin(r), y = a[1] * Math.cos(r) + b[1] * Math.sin(r); return Math.atan2(-y / ry, x / rx) * 180 / Math.PI; };
        const ccw = (a[0] * b[1] - a[1] * b[0]) * sweep < 0, full = Math.abs(sweep) >= 360 - 1e-9;
        const [from, to] = full ? [0, 360] : ccw ? [deg(angle(0)), deg(angle(sweep))] : [deg(angle(sweep)), deg(angle(0))];
        const round = Math.abs(rx - ry) <= 1e-6 * scale + 2e-6, centre = P(c);
        if (full && (s.closed || s.fill)) return owned(0, partId, mode, [["RECORD", 8], ...dxp("LOCATION.X", centre[0]), ...dxp("LOCATION.Y", centre[1]), ...dxp("RADIUS", rx), ...dxp("SECONDARYRADIUS", ry),
          ["LINEWIDTH", 1], ["COLOR", ink], ["AREACOLOR", 11599871], ["ISSOLID", T(!!s.fill)]]);
        return owned(0, partId, mode, [["RECORD", round ? 12 : 11], ...dxp("LOCATION.X", centre[0]), ...dxp("LOCATION.Y", centre[1]), ...dxp("RADIUS", rx),
          ...(round ? [] : dxp("SECONDARYRADIUS", ry)), ["LINEWIDTH", 1], ["STARTANGLE", from], ["ENDANGLE", to], ["COLOR", ink]]);
      }
      function shapeRec(partId, mode, s, ink = 128) {
        const exact = s.kind === "path" ? curveRec(partId, mode, s, ink) : -1;
        if (exact >= 0) { counts.shapes++; return exact; }
        if (s.kind === "path" && s.points?.length >= 2) {
          let ps = s.points;
          if (ps.length === 2 && Atr.same(ps[0], ps[1])) return -1;
          const closed = s.closed || s.fill;
          if (closed && ps.length >= 3) {
            if (Atr.same(ps[0], ps.at(-1))) ps = ps.slice(0, -1);
            counts.shapes++;
            return owned(0, partId, mode, [["RECORD", 7], ["LINEWIDTH", 1], ["COLOR", ink], ["AREACOLOR", 11599871], ["ISSOLID", T(!!s.fill)], ...pts(ps)]);
          }
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 6], ["LINEWIDTH", 1], ["COLOR", ink], ...pts(ps)]);
        }
        if (s.kind === "circle") {
          const q = P([s.x, s.y]);
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 8], ...dxp("LOCATION.X", q[0]), ...dxp("LOCATION.Y", q[1]), ...dxp("RADIUS", s.r), ...dxp("SECONDARYRADIUS", s.r),
            ["LINEWIDTH", 1], ["COLOR", ink], ["AREACOLOR", 11599871], ["ISSOLID", T(!!s.fill)]]);
        }
        if (s.kind === "text" && s.text) {
          if (s.schPaint?.pinNameFallback) return -1;
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 4], ...at("LOCATION", [s.x, s.y]), ["COLOR", 8388608], ["FONTID", 1], ["TEXT", clean(s.text)]]);
        }
        return -1;
      }

      // Detect 2-point pin leads per (part, mode) so Altium draws the pin stem properly.
      const shapes = sym.shapes || [];
      const usedLeads = new Set(); // "mode:shapeIdx"
      const leadIndices = shapes.map((s, k) => s.kind === "path" && !s.arc && !s.closed && !s.fill && s.points?.length === 2 && !Atr.same(s.points[0], s.points[1]) ? k : -1).filter(k => k >= 0);

      for (const [pinIdx, pin] of (sym.pins || []).entries()) {
        onFeature?.("Pin", "kept", (def.id || ref) + "/Pin[" + pinIdx + "] " + (pin.number || pin.id || ""));
        const pinPart = sym.parts > 1 ? (pin.part > 0 ? pin.part : 0) : 1;
        const pMode = modeOf(pin);
        const modes = hasAlt && pMode == null ? allModes : [hasAlt && pMode != null ? pMode : 0];
        const hot = [pin.x, pin.y];
        const electrical = AR.pinElectricalCode(pin.electrical);
        const swap = pin.swapGroup ?? pin.pinGroup;
        const swapId = swap == null ? "" : clean(swap).trim();
        const swapIdPin = swapId && swapId !== "0" ? swapId : "";
        const swapIdPart = AR.formatSwapIdPart(pin.partSwapGroup, pin.partSwapSeq);
        const swapIdPartBin = AR.formatSwapIdPart(pin.partSwapGroup, pin.partSwapSeq, "|");
        const nameStr = clean(pin.name || ""), desigStr = clean(pin.number || "");
        const asciiSimple = Array.from(nameStr + desigStr + swapIdPin + swapIdPartBin).every(ch => AR.isCp1252Char(ch.codePointAt(0))) &&
          nameStr.length <= 255 && desigStr.length <= 255 && swapIdPin.length <= 255 && swapIdPartBin.length <= 255;

        for (const pinMode of modes) {
          let body = hot, len = 0;
          if (!pin.hidden) {
            const cands = [];
            for (const k of leadIndices) {
              if (usedLeads.has(pinMode + ":" + k)) continue;
              const sh = shapes[k];
              const shPart = sym.parts > 1 ? (sh.part > 0 ? sh.part : 0) : 1;
              const shMode = modeOf(sh);
              const shMatchesMode = !hasAlt || shMode == null || shMode === pinMode;
              if (shPart !== pinPart || !shMatchesMode) continue;
              const match0 = Atr.same(sh.points[0], hot), match1 = Atr.same(sh.points[1], hot);
              if (!match0 && !match1) continue;
              const other = match0 ? sh.points[1] : sh.points[0];
              if (Math.abs(other[0] - hot[0]) >= 1e-6 && Math.abs(other[1] - hot[1]) >= 1e-6) continue;
              const dist = Math.hypot(hot[0] - other[0], hot[1] - other[1]);
              const isPinPaint = sh.schPaint?.ink === "#000000" && Math.abs((sh.schPaint.width || 0) - 0.254) < 1e-4;
              cands.push({k, other, dist, isPinPaint});
            }
            if (cands.length) {
              cands.sort((a, b) => (b.isPinPaint - a.isPinPaint) || (a.dist - b.dist));
              const best = cands[0];
              usedLeads.add(pinMode + ":" + best.k);
              body = best.other;
              len = best.dist;
            }
          }
          const d = [hot[0] - body[0], hot[1] - body[1]];
          const rot = len ? (Math.abs(d[0]) >= Math.abs(d[1]) ? (d[0] > 0 ? 0 : 2) : (d[1] < 0 ? 1 : 3)) : 0;
          const flags = rot | (pin.hidden ? 4 : 0) | (pin.showName === false ? 0 : 8) | (pin.showDesignator === false ? 0 : 16);
          const q = P(body);
          const xDxp = q[0] / DXP, yDxp = q[1] / DXP, lenDxp = len / DXP;
          const rxDxp = Math.round(xDxp), ryDxp = Math.round(yDxp), rlDxp = Math.round(lenDxp);
          const inInt16 = pinPart >= -32768 && pinPart <= 32767 && Math.abs(rxDxp) <= 32767 && Math.abs(ryDxp) <= 32767 && rlDxp >= 0 && rlDxp <= 32767;
          const isExactInt = inInt16 && Math.abs(xDxp - rxDxp) < 1e-4 && Math.abs(yDxp - ryDxp) < 1e-4 && Math.abs(lenDxp - rlDxp) < 1e-4;
          if (isExactInt && asciiSimple) {
            frames.push(binaryFrame(binaryPinPayload({
              ownerPartId: pinPart, displayMode: pinMode, electrical, conglomerate: flags,
              lengthDxp: rlDxp, xDxp: rxDxp, yDxp: ryDxp, color: 0, name: nameStr, designator: desigStr, swapIdPin, swapIdPart: swapIdPartBin
            }), 1));
          } else {
            // Fractional 10-mil positions, out-of-int16 coords or non-Win1252 text use text RECORD=2 with _FRAC/%UTF8%.
            pushText([
              ["RECORD", 2], ["OWNERINDEX", 0], ["ISNOTACCESIBLE", "T"], ["OWNERPARTID", pinPart], ["OWNERPARTDISPLAYMODE", pinMode],
              ["ELECTRICAL", electrical], ["PINCONGLOMERATE", flags], ...dxp("PINLENGTH", len), ...at("LOCATION", body),
              ["NAME", nameStr], ["DESIGNATOR", desigStr], ...(swapIdPin ? [["SWAPIDPIN", swapIdPin]] : []), ...(swapIdPart ? [["SWAPIDPART", swapIdPart]] : [])
            ]);
          }
          counts.pins++;
        }
      }

      shapes.forEach((s, k) => {
        const shPart = sym.parts > 1 ? (s.part > 0 ? s.part : 0) : 1;
        const shMode = modeOf(s);
        if (hasAlt && shMode == null) {
          for (const m of allModes) if (!usedLeads.has(m + ":" + k)) shapeRec(shPart, m, s);
        } else {
          const mode = hasAlt && shMode != null ? shMode : 0;
          if (!usedLeads.has(mode + ":" + k)) shapeRec(shPart, mode, s);
        }
      });

      // Designator (RECORD=34), Comment (RECORD=41) and parameters (RECORD=41).
      const prefix = clean(def.prefix || "U").trim() || "U";
      const box = Atr.bounds(Atr.symbolPoints(sym)) || [-5.08, -5.08, 5.08, 5.08];
      pushText([["RECORD", 34], ["OWNERINDEX", 0], ["OWNERPARTID", -1], ...at("LOCATION", [box[0], box[1] - 2.54]), ["COLOR", 8388608], ["FONTID", 1],
        ["TEXT", prefix.endsWith("?") ? prefix : prefix + "?"], ["NAME", "Designator"], ["READONLYSTATE", 1]]);
      const commentVal = def.value || def.parameters?.Comment || def.parameters?.Value || "*";
      pushText([["RECORD", 41], ["OWNERINDEX", 0], ["OWNERPARTID", -1], ...at("LOCATION", [box[0], box[3] + 2.54]), ["COLOR", 8388608], ["FONTID", 1],
        ["TEXT", clean(commentVal)], ["NAME", "Comment"]]);
      for (const [pk, pv] of Object.entries(def.parameters || {})) {
        if (/^(comment|value|designator)$/i.test(pk) || pv == null || pv === "") continue;
        pushText([["RECORD", 41], ["OWNERINDEX", 0], ["OWNERPARTID", -1], ...at("LOCATION", [box[0], box[3] + 5.08]), ["COLOR", 8388608], ["FONTID", 1],
          ["ISHIDDEN", "T"], ["TEXT", clean(pv)], ["NAME", clean(linkName(pk))]]);
        counts.parameters++;
      }

      // Footprint / SPICE / IBIS model links (RECORD=44 container + RECORD=45/46/47/48 entries).
      const fpEntries = [], fpSeen = new Set();
      const addFp = (n, pinMap = null) => {
        const s = clean(n || "").trim();
        if (!s || fpSeen.has(s.toLowerCase())) return;
        fpSeen.add(s.toLowerCase());
        fpEntries.push({name: s, pinMap});
      };
      const mappedFp = patternMap?.has(def.id || def) ? patternMap.get(def.id || def) : null;
      const origFpBase = clean(def.footprint?.name || def.name || "").trim();
      if (mappedFp) addFp(mappedFp, def.footprint?.pinMap || def.pinMap || null);
      else if (def.footprint?.name) addFp(def.footprint.name, def.footprint.pinMap || def.pinMap || null);
      if (def.footprintName && (!mappedFp || clean(def.footprintName).trim().toLowerCase() !== origFpBase.toLowerCase())) addFp(def.footprintName, def.pinMap || null);
      for (const alt of def.footprints || []) {
        if (!alt?.name) continue;
        const altBase = clean(alt.name).trim();
        const mappedAlt = patternMap?.get(alt) || (typeof def.id === "string" ? patternMap?.get(def.id + "\u0000" + altBase.toLowerCase()) : null) || altBase;
        addFp(mappedAlt, alt.pinMap || null);
      }
      for (const fm of def.footprintModels || []) {
        if (fm?.name) addFp(fm.name, fm.pinMap || null);
      }
      const extraModels = Array.isArray(def.models) ? def.models.filter(m => m && typeof m === "object") : [];
      const hasSim = extraModels.length > 0 || !!(def.spiceModel || def.ibisModel);
      if (fpEntries.length || hasSim) {
        const listIdx = pushText([["RECORD", 44], ["OWNERINDEX", 0], ["OWNERPARTID", -1]]);
        const writePinMaps = (implIdx, mapObj) => {
          const entriesMap = mapObj && typeof mapObj === "object" ? Object.entries(mapObj).filter(([k, v]) => k && Array.isArray(v) && v.length) : [];
          if (!entriesMap.length) return;
          const mapListIdx = pushText([["RECORD", 46], ["OWNERINDEX", implIdx], ["OWNERPARTID", -1]]);
          for (const [schPin, pads] of entriesMap) {
            pushText([
              ["RECORD", 47], ["OWNERINDEX", mapListIdx], ["OWNERPARTID", -1],
              ["DESINTF", clean(schPin)], ["DESIMPCOUNT", pads.length],
              ...pads.map((pd, pi) => ["DESIMP" + pi, clean(pd)])
            ]);
          }
        };
        const writeModelParams = (implIdx, paramObj) => {
          const entriesParam = paramObj && typeof paramObj === "object" ? Object.entries(paramObj).filter(([k, v]) => k && v != null && v !== "") : [];
          if (!entriesParam.length) return;
          const paramListIdx = pushText([["RECORD", 48], ["OWNERINDEX", implIdx], ["OWNERPARTID", -1]]);
          for (const [pk, pv] of entriesParam) {
            const encoded = AR.encodeParamText ? AR.encodeParamText(pv) : pv;
            pushText([["RECORD", 41], ["OWNERINDEX", paramListIdx], ["OWNERPARTID", -1], ["NAME", clean(pk)], ["TEXT", clean(encoded)]]);
          }
        };
        fpEntries.forEach(({name: fpName, pinMap}, fi) => {
          const implIdx = pushText([
            ["RECORD", 45], ["OWNERINDEX", listIdx], ["OWNERPARTID", -1],
            ["DESCRIPTION", fpName], ["MODELNAME", fpName], ["MODELTYPE", "PCBLIB"],
            ["DATAFILECOUNT", 1], ["MODELDATAFILEENTITY0", fpName], ["MODELDATAFILEKIND0", "PCBLib"],
            ...(fi === 0 ? [["ISCURRENT", "T"]] : [])
          ]);
          const pm = pinMap || (fi === 0 ? def.pinMap : null);
          if (pm) writePinMaps(implIdx, pm);
        });
        for (const m of extraModels) {
          const dfs = Array.isArray(m.dataFiles) ? m.dataFiles : [];
          const implIdx = pushText([
            ["RECORD", 45], ["OWNERINDEX", listIdx], ["OWNERPARTID", -1],
            ...(m.description ? [["DESCRIPTION", clean(m.description)]] : []),
            ["MODELNAME", clean(m.name || "")], ["MODELTYPE", clean(m.type || "SIM").toUpperCase()],
            ...(dfs.length ? [["DATAFILECOUNT", dfs.length], ...dfs.flatMap((df, di) => [["MODELDATAFILEENTITY" + di, clean(df.entity || "")], ["MODELDATAFILEKIND" + di, clean(df.kind || "")]])] : []),
            ...(m.current ? [["ISCURRENT", "T"]] : [])
          ]);
          writePinMaps(implIdx, m.pinMap);
          writeModelParams(implIdx, m.parameters);
        }
        if (!extraModels.some(m => /^sim$/i.test(m.type || "")) && def.spiceModel) {
          const spObj = typeof def.spiceModel === "object" ? def.spiceModel : {name: String(def.spiceModel)};
          const sp = spObj.name || spObj.subckt || "SPICE";
          const spFiles = spObj.file ? [["DATAFILECOUNT", 1], ["MODELDATAFILEENTITY0", clean(spObj.file)], ["MODELDATAFILEKIND0", spObj.kind === "subckt" ? "CKT" : "MDL"]] : [];
          const implIdx = pushText([["RECORD", 45], ["OWNERINDEX", listIdx], ["OWNERPARTID", -1], ["MODELNAME", clean(sp)], ["MODELTYPE", "SIM"], ...spFiles, ["ISCURRENT", "T"]]);
          if (spObj.pinMap && typeof spObj.pinMap === "object") writePinMaps(implIdx, Object.fromEntries(Object.entries(spObj.pinMap).map(([k, v]) => [k, Array.isArray(v) ? v : [String(v)]])));
          const spParams = {};
          for (const k of ["kind", "subckt", "file", "modelText"]) if (spObj[k]) spParams[k] = spObj[k];
          writeModelParams(implIdx, spParams);
        }
        if (!extraModels.some(m => /^si$/i.test(m.type || "")) && def.ibisModel) {
          const ibObj = typeof def.ibisModel === "object" ? def.ibisModel : {file: String(def.ibisModel)};
          const ib = ibObj.model || ibObj.component || ibObj.file || "IBIS";
          const ibFiles = ibObj.file ? [["DATAFILECOUNT", 1], ["MODELDATAFILEENTITY0", clean(ibObj.file)], ["MODELDATAFILEKIND0", "IBIS"]] : [];
          const implIdx = pushText([["RECORD", 45], ["OWNERINDEX", listIdx], ["OWNERPARTID", -1], ["MODELNAME", clean(ib)], ["MODELTYPE", "SI"], ...ibFiles, ["ISCURRENT", "T"]]);
          if (ibObj.pinMap && typeof ibObj.pinMap === "object") writePinMaps(implIdx, Object.fromEntries(Object.entries(ibObj.pinMap).map(([k, v]) => [k, Array.isArray(v) ? v : [String(v)]])));
          const ibParams = {};
          for (const k of ["file", "component", "model", "text"]) if (ibObj[k]) ibParams[k] = ibObj[k];
          writeModelParams(implIdx, ibParams);
        }
      }

      totalWeight += frames.length;
      streams.push([key + "/Data", concatBytes(frames)]);
    });

    headerFields[1][1] = totalWeight;
    const allStreams = [
      ["FileHeader", textBlock(record(headerFields, report))],
      ["Storage", textBlock(record([["HEADER", "Icon storage"], ["WEIGHT", 0]], report))],
      ...(mapped.length ? [["SectionKeys", AR.schLibSectionKeys(mapped, report)]] : []),
      ...streams
    ];
    return {
      name: fileName(libName, ".SchLib"),
      bytes: buildCfb(allStreams),
      counts,
      diagnostics: notes.list()
    };
  }

  // ---------------------------------------------------------------- .PcbLib binary writer
  const pcbLayerByte = AR.pcbLayerToByte;
  const pcbLayerName = AR.pcbLayerToName;
  const padShapeByte = s => AR.PAD_SHAPE_TO_BYTE[String(s || "round").toLowerCase()] || 2;
  // Legacy compatibility shape byte in Pads6 geom[49..51] uses 1=Round, 2=Rect, 3=Octagonal;
  // roundrect (9) and its corner percentage live in block 5 details[532+k]/[564+k].
  const legacyPadShapeByte = s => { const b = padShapeByte(s); return b === 9 ? 2 : b; };
  const v7LayerId = AR.v7LayerId;

  function wrapTyped(type, ...blocks) {
    const parts = [new Uint8Array([type])];
    for (const b of blocks) parts.push(binaryFrame(b, 0));
    return concatBytes(parts);
  }
  function initHeader(buf, layerByte, {keepout = false, tentTop = false, tentBottom = false, testTop = false, testBottom = false} = {}) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    buf[0] = layerByte & 0xff;
    buf[1] = 4 | (tentTop ? 32 : 0) | (tentBottom ? 64 : 0) | (testTop ? 0x80 : 0); // bit 2 = unlocked
    buf[2] = (keepout ? 2 : 0) | (testBottom ? 1 : 0);
    dv.setUint16(3, 0xffff, true); // Net = none
    dv.setUint16(5, 0xffff, true); // Polygon = none
    dv.setUint16(7, 0xffff, true); // Component = none
    dv.setUint16(9, 0xffff, true); // Coordinate = none
    dv.setUint16(11, 0xffff, true); // Dimension = none
    return dv;
  }
  function binTrack(a, b, layerByte, width, opts = {}) {
    const hasKeep = !!(opts.keepout && opts.keepoutRestrictions != null);
    const geom = new Uint8Array(hasKeep ? 46 : 36), dv = initHeader(geom, layerByte, opts);
    dv.setInt32(13, ticks(a[0]), true); dv.setInt32(17, ticks(-a[1]), true);
    dv.setInt32(21, ticks(b[0]), true); dv.setInt32(25, ticks(-b[1]), true);
    dv.setInt32(29, Math.max(1, ticks(width)), true);
    if (hasKeep) {
      dv.setUint32(41, v7LayerId(layerByte), true);
      geom[45] = opts.keepoutRestrictions & 0xff;
    }
    return wrapTyped(4, geom);
  }
  function binArc(c, r, startDeg, endDeg, layerByte, width, opts = {}) {
    const hasKeep = !!(opts.keepout && opts.keepoutRestrictions != null);
    const geom = new Uint8Array(hasKeep ? 57 : 45), dv = initHeader(geom, layerByte, opts);
    dv.setInt32(13, ticks(c[0]), true); dv.setInt32(17, ticks(-c[1]), true);
    dv.setInt32(21, Math.max(1, ticks(r)), true);
    dv.setFloat64(25, startDeg, true);
    dv.setFloat64(33, endDeg, true);
    dv.setInt32(41, Math.max(1, ticks(width)), true);
    if (hasKeep) {
      dv.setUint32(52, v7LayerId(layerByte), true);
      geom[56] = opts.keepoutRestrictions & 0xff;
    }
    return wrapTyped(1, geom);
  }
  function binFill(x1, y1, x2, y2, angleDeg, layerByte, opts = {}) {
    const hasKeep = !!(opts.keepout && opts.keepoutRestrictions != null);
    const geom = new Uint8Array(hasKeep ? 47 : 37), dv = initHeader(geom, layerByte, opts);
    dv.setInt32(13, ticks(x1), true); dv.setInt32(17, ticks(-y1), true);
    dv.setInt32(21, ticks(x2), true); dv.setInt32(25, ticks(-y2), true);
    dv.setFloat64(29, mod(-(angleDeg || 0), 360), true);
    if (hasKeep) {
      dv.setUint32(42, v7LayerId(layerByte), true);
      geom[46] = opts.keepoutRestrictions & 0xff;
    }
    return wrapTyped(6, geom);
  }
  function binVia(o, report) {
    const geom = new Uint8Array(74);
    const dv = initHeader(geom, 74, {
      tentTop: !!o.tent?.top, tentBottom: !!o.tent?.bottom,
      testTop: !!o.fabTestpoint && o.fabTestpoint !== "Bottom",
      testBottom: !!o.fabTestpoint && o.fabTestpoint !== "Top"
    });
    dv.setInt32(13, ticks(o.x), true); dv.setInt32(17, ticks(-o.y), true);
    dv.setInt32(21, ticks(o.diameter), true); dv.setInt32(25, ticks(o.drill), true);
    geom[29] = pcbLayerByte(o.fromLayer || "Top") || 1;
    geom[30] = pcbLayerByte(o.toLayer || "Bottom") || 32;
    if (Number.isFinite(o.maskExpansion)) {
      dv.setInt32(54, ticks(o.maskExpansion), true);
      geom[66] = 2;
    }
    if ((o.stackMode && o.stackMode !== "simple") || o.backdrill || (o.shape && o.shape !== "round")) {
      report?.("Footprint via stack, shape or backdrill settings were simplified in the binary .PcbLib record.");
    }
    return wrapTyped(3, geom);
  }
  function binPad(o, Atr, overrideSize = null, report = null) {
    const drill = o.drill || 0;
    const layerByte = drill > 0 ? 74 : (pcbLayerByte(o.layer || "Top") || 1);
    const rawShape = String(o.shape || "round").toLowerCase();
    const isTmb = overrideSize == null && o.stackMode === "tmb" && ["Top", "Mid", "Bottom"].every(k => o.padStack?.[k]);
    if (overrideSize == null && o.stackMode === "full") {
      report?.("Full per-layer pad stacks export as Top/Middle/Bottom stacks in binary .PcbLib.");
    }
    const isFullAsTmb = !isTmb && overrideSize == null && o.stackMode === "full" && o.padStack?.Top && o.padStack?.Bottom;
    const midFromFull = isFullAsTmb ? (Object.entries(o.padStack).find(([k]) => /^Inner /.test(k))?.[1] || o.padStack.Top) : null;
    const useTmb = isTmb || isFullAsTmb;
    const topR = isTmb ? o.padStack.Top : isFullAsTmb ? o.padStack.Top : {w: o.holeOnly ? 0 : (overrideSize ?? o.w), h: o.holeOnly ? 0 : (overrideSize ?? o.h), shape: overrideSize != null ? "round" : rawShape};
    const midR = isTmb ? o.padStack.Mid : isFullAsTmb ? midFromFull : topR;
    const botR = isTmb ? o.padStack.Bottom : isFullAsTmb ? o.padStack.Bottom : topR;
    const geom = new Uint8Array(120);
    const dv = initHeader(geom, layerByte, {
      tentTop: !!o.tent?.top, tentBottom: !!o.tent?.bottom,
      testTop: !!o.fabTestpoint && o.fabTestpoint !== "Bottom",
      testBottom: !!o.fabTestpoint && o.fabTestpoint !== "Top"
    });
    dv.setInt32(13, ticks(o.x), true); dv.setInt32(17, ticks(-o.y), true);
    dv.setInt32(21, ticks(topR.w), true); dv.setInt32(25, ticks(topR.h), true);
    dv.setInt32(29, ticks(midR.w), true); dv.setInt32(33, ticks(midR.h), true);
    dv.setInt32(37, ticks(botR.w), true); dv.setInt32(41, ticks(botR.h), true);
    dv.setInt32(45, ticks(drill), true);
    geom[49] = legacyPadShapeByte(topR.shape);
    geom[50] = legacyPadShapeByte(midR.shape);
    geom[51] = legacyPadShapeByte(botR.shape);
    dv.setFloat64(52, mod(-(o.angle || 0), 360), true);
    geom[60] = o.plated === false ? 0 : 1;
    geom[62] = useTmb ? 1 : 0; // PadMode: 0 Simple, 1 TopMiddleBottom
    if (Number.isFinite(o.pasteExpansion) && !drill) {
      dv.setInt32(86, ticks(o.pasteExpansion), true);
      geom[101] = 2;
    }
    if (Number.isFinite(o.maskExpansion)) {
      dv.setInt32(90, ticks(o.maskExpansion), true);
      geom[102] = 2;
    }
    const details = new Uint8Array(596);
    const ddv = new DataView(details.buffer);
    if (o.slotLength > drill && drill > 0) {
      details[262] = 2; // Slot
      ddv.setInt32(263, ticks(o.slotLength), true);
      ddv.setFloat64(267, mod(-(o.slotAngle || 0), 360), true);
    }
    const setRoundRect = (layerIdx, row) => {
      if (overrideSize != null) return;
      if (padShapeByte(row.shape) === 9) {
        const pct = Math.min(100, Math.max(0, Math.round((Atr.padCornerRatio ? Atr.padCornerRatio({...o, ...row}) : (row.roundrectRadiusRatio ?? o.roundrectRadiusRatio ?? 0.25)) * 200)));
        details[532 + layerIdx] = 9;
        details[564 + layerIdx] = pct;
      }
    };
    if (useTmb) {
      setRoundRect(0, topR);
      for (let k = 1; k <= 30; k++) setRoundRect(k, midR);
      setRoundRect(31, botR);
    } else if (padShapeByte(rawShape) === 9) {
      for (let k = 0; k < 32; k++) setRoundRect(k, topR);
    }
    // Altium binary Pad blocks 1..3 are shortStrings ("", "|&|0", "").
    const nulStr = shortStringBytes(""), padSig = shortStringBytes("|&|0");
    return wrapTyped(2, shortStringBytes(o.number ?? ""), nulStr, padSig, nulStr, geom, details);
  }
  function binText(o, layerByte, wideIdx) {
    const size = o.size > 0 ? o.size : 1, width = o.width > 0 ? o.width : Math.min(.25, size / 8);
    const geom = new Uint8Array(123), dv = initHeader(geom, layerByte);
    dv.setInt32(13, ticks(o.x), true); dv.setInt32(17, ticks(-o.y), true);
    dv.setInt32(21, ticks(size), true);
    dv.setUint16(25, o.strokeFont === "sans" ? 2 : o.strokeFont === "serif" ? 3 : 1, true);
    dv.setFloat64(27, mod(-(o.angle || 0), 360), true);
    geom[35] = o.mirrored ? 1 : 0;
    dv.setInt32(36, ticks(width), true);
    geom[40] = 0;
    geom[41] = 0;
    if (o.font === "truetype") {
      geom[43] = 1;
      geom[44] = o.bold ? 1 : 0;
      geom[45] = o.italic ? 1 : 0;
      const fam = String(o.family || "Arial").slice(0, 31);
      for (let i = 0; i < fam.length; i++) dv.setUint16(46 + i * 2, fam.charCodeAt(i), true);
      if (o.inverted) {
        geom[110] = 1;
        if (Number.isFinite(o.margin)) dv.setInt32(111, ticks(o.margin), true);
      }
    }
    dv.setUint32(115, wideIdx >>> 0, true);
    return wrapTyped(5, geom, shortStringBytes(o.text || ""));
  }
  function binPolyBody(type, layerByte, rings, propsFields, report, {keepout = false} = {}) {
    const cleanRings = rings.map(ring => ring.length > 3 && Math.hypot(ring[0][0] - ring.at(-1)[0], ring[0][1] - ring.at(-1)[1]) < 1e-8 ? ring.slice(0, -1) : ring).filter(r => r.length >= 3);
    if (!cleanRings.length) return null;
    const propStr = record(propsFields, report).slice(1); // Binary region/body props omit leading '|'
    const propBytes = concatBytes([AR.encodeCp1252(propStr, true), new Uint8Array([0])]);
    const header = new Uint8Array(22);
    const hdv = initHeader(header, layerByte, {keepout});
    hdv.setUint16(14, Math.max(0, cleanRings.length - 1), true);
    hdv.setUint32(18, propBytes.length, true);
    const ringChunks = [];
    for (const ring of cleanRings) {
      const rb = new Uint8Array(4 + ring.length * 16), rdv = new DataView(rb.buffer);
      rdv.setUint32(0, ring.length, true);
      ring.forEach(([x, y], k) => {
        rdv.setFloat64(4 + k * 16, x * TICK_SCALE, true);
        rdv.setFloat64(4 + k * 16 + 8, -y * TICK_SCALE, true);
      });
      ringChunks.push(rb);
    }
    return wrapTyped(type, concatBytes([header, propBytes, ...ringChunks]));
  }
  function pcbLibFileHeader(libName) {
    const title = "PCB 6.0 Binary Library File", uid = uniqueId("pcblib/" + libName);
    const out = new Uint8Array(4 + 1 + title.length + 8 + 4 + 1 + uid.length);
    const dv = new DataView(out.buffer);
    let pos = 0;
    dv.setUint32(pos, title.length, true); pos += 4;
    out[pos++] = title.length;
    out.set(encode(title), pos); pos += title.length;
    dv.setFloat64(pos, 5.01, true); pos += 8;
    dv.setUint32(pos, uid.length, true); pos += 4;
    out[pos++] = uid.length;
    out.set(encode(uid), pos);
    return out;
  }
  function flattenContourRing(contour) {
    if (!contour?.length) return [];
    if (contour.every(e => e.kind === "line")) return contour.map(e => e.a);
    return globalThis.WaffleBoardShape?.flattenContour ? globalThis.WaffleBoardShape.flattenContour(contour) : contour.map(e => e.a || e.c);
  }
  function exportPcbLib(input, options = {}) {
    const Atr = A(), project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "footprint");
    if (!defs.length) throw Error("No PCB footprints are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const counts = {
      footprints: 0, pads: 0, tracks: 0, arcs: 0, vias: 0, fills: 0, texts: 0, regions: 0, bodies3d: 0, models: 0,
      customPads: 0, fullStackPads: 0, simplifiedVias: 0, skippedPads: 0, skippedVias: 0, missingStepBodies: 0, skippedBodies3d: 0
    };
    const libName = options.name || project?.name || "Library";

    const {entries, defToPattern} = deduplicateFootprints(defs, project, report);
    const {keys, mapped} = makeSectionKeys(entries.map(x => x.pattern), ["FileHeader", "Library", "SectionKeys"]);

    // Shared embedded STEP model table for Library/Models/.
    const modelPayloads = new Map(); // contentKey -> {index, id, file, checksum, zlibBytes}
    const usedModelIds = new Set();
    const GUID_RE = /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/;
    const modelList = [];
    let modelBytes = 0;
    const sanitizeModelFile = raw => {
      const leaf = String(raw || "model.step").split(/[\\/]/).pop() || "model.step";
      const ext = /\.(?:stp|step)$/i.exec(leaf)?.[0] || ".step";
      return safeBaseName(leaf.replace(/\.(?:stp|step)$/i, ""), "model") + ext;
    };
    function registerEmbeddedStep(key, meta, getZlibAndRaw) {
      if (modelPayloads.has(key)) return modelPayloads.get(key);
      try {
        const {zlibBytes, rawBytes} = getZlibAndRaw();
        if (!zlibBytes?.length) return null;
        if (modelBytes + zlibBytes.length > 128 * 1048576) { report("The library exceeds the 128 MB embedded STEP limit."); return null; }
        modelBytes += zlibBytes.length;
        const checksum = meta.checksum != null ? (Number(meta.checksum) >>> 0) : (rawBytes ? crc32(rawBytes) : crc32(zlibBytes));
        let id = typeof meta.id === "string" && GUID_RE.test(meta.id) && !usedModelIds.has(meta.id.toUpperCase()) ? meta.id : null;
        if (!id) {
          let seq = modelList.length;
          do { id = guid("pcblib/model/" + (seq++) + "/" + (meta.file || "")); } while (usedModelIds.has(id.toUpperCase()));
        }
        usedModelIds.add(id.toUpperCase());
        const rec = {
          index: modelList.length,
          id,
          file: sanitizeModelFile(meta.file),
          checksum, zlibBytes
        };
        modelList.push(rec);
        modelPayloads.set(key, rec);
        counts.models++;
        return rec;
      } catch (e) { report("Embedded STEP model omitted: " + e.message); return null; }
    }

    const fpStreams = [], tocLines = [];
    entries.forEach(({def, fp, pattern, extra, primary}, idx) => {
      const key = keys[idx], primitives = [], wideStrings = [];
      const addWide = s => {
        const wIdx = wideStrings.length;
        wideStrings.push(["ENCODEDTEXT" + wIdx, AR.encodeWideText(s)]);
        return wIdx;
      };
      const byModelId = new Map([...(extra?.bodyModels?.entries() || []), ...(fp.bodyModels || []).map(a => [a.id, a])]);
      let customPadSeq = 0;

      // Footprint graphics
      for (const s of fp.shapes || []) {
        const isKeepoutLayer = /^keep-?out/i.test(s.layer || "");
        const keep = s.keepout === true || isKeepoutLayer;
        const raw = s.layer || (s.style === "package" ? "Mechanical 13" : "Silk");
        const layerByte = isKeepoutLayer ? 56 : pcbLayerByte(raw);
        const layerName = isKeepoutLayer ? "KEEPOUT" : pcbLayerName(raw);
        if (!layerByte || !layerName) { report("Footprint graphics on unsupported layer (" + raw + ") omitted."); continue; }
        const keepOpts = {keepout: keep, keepoutRestrictions: s.keepoutRestrictions};
        if (s.kind === "text" || s.kind === "label") {
          if (!s.text && s.kind === "text") continue;
          const wIdx = addWide(s.text || "");
          primitives.push(binText(s, layerByte, wIdx));
          counts.texts++;
          continue;
        }
        if (s.kind === "circle") {
          if (s.fill && s.r > 0) {
            const ring = [];
            for (let k = 0; k < 32; k++) {
              const a = (k / 32) * Math.PI * 2;
              ring.push([s.x + s.r * Math.cos(a), s.y + s.r * Math.sin(a)]);
            }
            const rec = binPolyBody(11, layerByte, [ring], [
              ["V7_LAYER", layerName], ["KIND", 0], ["SUBPOLYINDEX", -1],
              ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", "FALSE"],
              ...(keep ? [["KEEPOUT", "TRUE"], ...(s.keepoutRestrictions != null ? [["KEEPOUTRESTRICTIONS", s.keepoutRestrictions]] : [])] : []),
              ...(Number.isFinite(s.maskExpansion) ? [["SOLDERMASKEXPANSION_MODE", "Manual"], ["SOLDERMASKEXPANSION_MANUAL", mil(s.maskExpansion)]] : []),
              ...(Number.isFinite(s.pasteExpansion) ? [["PASTEMASKEXPANSION_MODE", "Manual"], ["PASTEMASKEXPANSION_MANUAL", mil(s.pasteExpansion)]] : [])
            ], report, keepOpts);
            if (rec) { primitives.push(rec); counts.regions++; }
          } else {
            primitives.push(binArc([s.x, s.y], s.r, 0, 360, layerByte, s.width || .12, keepOpts));
            counts.arcs++;
          }
          continue;
        }
        const arc = Atr.pathArc(s);
        if (arc && !s.fill) {
          const start = mod(arc.ccw ? arc.start : arc.end, 360);
          const full = Math.abs(Atr.arcSweep(arc)) === 360;
          const end = full ? start + 360 : mod(arc.ccw ? arc.end : arc.start, 360);
          primitives.push(binArc(arc.c, arc.r, start, end, layerByte, s.width > 0 ? s.width : .1, keepOpts));
          counts.arcs++;
          continue;
        }
        const pts = s.points || [];
        if (pts.length < 2) continue;
        if ((s.fill || s.cutout) && pts.length >= 3) {
          const shape = globalThis.WaffleBoardShape?.regionOf?.(s);
          const hasMaskOverride = Number.isFinite(s.maskExpansion) || Number.isFinite(s.pasteExpansion);
          let handledFill = false;
          if (!shape && !s.cutout && !hasMaskOverride && (s.fillRect || s.width !== 0)) {
            let ps = pts;
            if (ps.length === 5 && Atr.same(ps[0], ps[4])) ps = ps.slice(0, -1);
            if (ps.length === 4) {
              const [a, b, c, d] = ps, u = [b[0] - a[0], b[1] - a[1]], v = [c[0] - b[0], c[1] - b[1]];
              const rw = Math.hypot(...u), rh = Math.hypot(...v);
              if (rw > 0 && rh > 0 && Math.abs(u[0] * v[0] + u[1] * v[1]) <= 1e-7 * rw * rh && Math.hypot(c[0] - u[0] - d[0], c[1] - u[1] - d[1]) <= 1e-6) {
                const cx = (a[0] + c[0]) / 2, cy = (a[1] + c[1]) / 2, ang = Math.atan2(u[1], u[0]) * 180 / Math.PI;
                primitives.push(binFill(cx - rw / 2, cy + rh / 2, cx + rw / 2, cy - rh / 2, ang, layerByte, keepOpts));
                counts.fills++;
                handledFill = true;
              }
            }
          }
          if (!handledFill) {
            const outerRing = shape?.contour?.length ? flattenContourRing(shape.contour) : pts;
            const holeRings = (shape?.cutouts || []).map(flattenContourRing);
            const rings = [outerRing, ...holeRings];
            const propsFields = [
              ["V7_LAYER", layerName], ["KIND", s.cutout ? 1 : 0], ["SUBPOLYINDEX", -1],
              ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", "FALSE"],
              ...(keep ? [["KEEPOUT", "TRUE"], ...(s.keepoutRestrictions != null ? [["KEEPOUTRESTRICTIONS", s.keepoutRestrictions]] : [])] : []),
              ...(Number.isFinite(s.maskExpansion) ? [["SOLDERMASKEXPANSION_MODE", "Manual"], ["SOLDERMASKEXPANSION_MANUAL", mil(s.maskExpansion)]] : []),
              ...(Number.isFinite(s.pasteExpansion) ? [["PASTEMASKEXPANSION_MODE", "Manual"], ["PASTEMASKEXPANSION_MANUAL", mil(s.pasteExpansion)]] : [])
            ];
            const rec = binPolyBody(11, layerByte, rings, propsFields, report, keepOpts);
            if (rec) { primitives.push(rec); counts.regions++; }
          }
          continue;
        }
        const closed = (s.closed || s.fill) && pts.length >= 3 && !Atr.same(pts[0], pts.at(-1)) ? [...pts, pts[0]] : pts;
        for (let k = 1; k < closed.length; k++) {
          if (Atr.same(closed[k - 1], closed[k])) continue;
          primitives.push(binTrack(closed[k - 1], closed[k], layerByte, s.width > 0 ? s.width : .1, keepOpts));
          counts.tracks++;
        }
      }

      // Footprint pads & footprint vias
      onFeature?.("Library footprint", "kept", def.id || pattern);
      let fpPadIdx = 0, fpEmittedPads = 0;
      for (const [padIdx, p] of (fp.pads || []).entries()) {
        const padRef = (def.id || pattern) + "/Pad[" + padIdx + "] " + (p.number || p.id || "");
        if (p.kind === "via") {
          if (!(p.diameter > 0 && p.drill > 0)) { counts.skippedVias++; onFeature?.("Via", "dropped", padRef, "Footprint via has invalid diameter or drill."); continue; }
          const simplified = (p.stackMode && p.stackMode !== "simple") || p.backdrill || (p.shape && p.shape !== "round");
          if (simplified) counts.simplifiedVias++;
          primitives.push(binVia(p, report));
          counts.vias++;
          fpPadIdx++;
          onFeature?.("Via", simplified ? "approximated" : "kept", padRef, simplified ? "Footprint via stack, shape or backdrill simplified in binary .PcbLib." : undefined);
          continue;
        }
        const drill = p.drill || 0;
        const customPoly = !p.holeOnly && String(p.shape || "").toLowerCase() === "custom" && Array.isArray(p.poly) && p.poly.length >= 3 && p.poly.every(q => Number.isFinite(q?.[0]) && Number.isFinite(q?.[1])) ? p.poly : null;
        let pw = p.w || 0, ph = p.h || 0;
        if (customPoly && !(pw > 0 && ph > 0)) {
          const b = Atr.bounds(customPoly);
          if (b) { if (!(pw > 0)) pw = b[2] - b[0]; if (!(ph > 0)) ph = b[3] - b[1]; }
        }
        const validPad = p.holeOnly ? drill > 0 : (pw > 0 && ph > 0);
        if (!validPad) { counts.skippedPads++; onFeature?.("Pad", "dropped", padRef, "Pad has no valid copper size or drill."); continue; }
        if (customPoly) {
          // Ensure at least 1 tick (2.54 nm) anchor in binary PcbLib so the binary pad parser never drops it before the companion region merges.
          const anchor = Math.max(drill > 0 ? drill : TICK, AR.inscribedPadSize(customPoly, pw, ph, drill));
          primitives.push(binPad(p, Atr, anchor, report));
          const localPadIdx = fpPadIdx++;
          fpEmittedPads++;
          counts.pads++;
          counts.customPads++;
          onFeature?.("Pad", "kept", padRef);
          const tag = "fpcp" + (++customPadSeq);
          const padFrame = {x: p.x, y: p.y, angle: p.angle || 0};
          const ring = customPoly.map(q => Atr.world(q, padFrame));
          const targetLayers = drill > 0 ? ["Top", "Bottom"] : [p.layer || "Top"];
          for (const tl of targetLayers) {
            const lb = pcbLayerByte(tl) || 1, ln = pcbLayerName(tl) || "TOP";
            const rec = binPolyBody(11, lb, [ring], [
              ["V7_LAYER", ln], ["KIND", 0], ["SUBPOLYINDEX", -1], ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", "FALSE"],
              ["WAFFLE.CUSTOMPAD", tag], ["WAFFLE.CUSTOMPADINDEX", localPadIdx],
              ["WAFFLE.CUSTOMPADW", mil(pw)], ["WAFFLE.CUSTOMPADH", mil(ph)],
              ...(Number.isFinite(p.maskExpansion) ? [["SOLDERMASKEXPANSION_MODE", "Manual"], ["SOLDERMASKEXPANSION_MANUAL", mil(p.maskExpansion)]] : []),
              ...(Number.isFinite(p.pasteExpansion) ? [["PASTEMASKEXPANSION_MODE", "Manual"], ["PASTEMASKEXPANSION_MANUAL", mil(p.pasteExpansion)]] : [])
            ], report);
            if (rec) { primitives.push(rec); counts.regions++; }
          }
        } else {
          const isFull = p.stackMode === "full";
          if (isFull) counts.fullStackPads++;
          primitives.push(binPad(p, Atr, null, report));
          fpPadIdx++;
          fpEmittedPads++;
          counts.pads++;
          onFeature?.("Pad", isFull ? "approximated" : "kept", padRef, isFull ? "Full per-layer pad stack exported as Top/Middle/Bottom in binary .PcbLib." : undefined);
        }
      }

      // 3D bodies: imported fp.bodies3d, board part.bodies3d (from imported PcbDoc), OR Waffle native def/fp/part model3d
      const emitBody = (b, embedded, bodyRef) => {
        const lb = pcbLayerByte(b.layer || "Mechanical 13") || 69;
        const ln = pcbLayerName(b.layer || "Mechanical 13") || "MECHANICAL13";
        const modelType = b.type === "step" ? 1 : b.type === "extruded" ? 0 : (Number(b.modelType) || 0);
        const fields = [
          ["V7_LAYER", ln], ["NAME", " "], ["KIND", 0], ["SUBPOLYINDEX", -1], ["UNIONINDEX", 0],
          ["ARCRESOLUTION", "0.5mil"], ["ISSHAPEBASED", "FALSE"],
          ["STANDOFFHEIGHT", mil(b.minZ || 0)], ["OVERALLHEIGHT", mil(b.maxZ || 0)],
          ["BODYPROJECTION", b.side === "Bottom" ? 1 : 0],
          ["BODYCOLOR3D", b.color ?? 8421504], ["BODYOPACITY3D", b.opacity ?? 1],
          ["IDENTIFIER", AR.encodeWideText(b.identifier || pattern)],
          ["MODELID", embedded?.id || b.modelId || guid(pattern + "/body/" + counts.bodies3d)],
          ["MODEL.MODELTYPE", modelType],
          ["MODEL.2D.X", mil((b.at?.[0]) || 0)], ["MODEL.2D.Y", mil(-(b.at?.[1] || 0))],
          ["MODEL.2D.ROTATION", n4(b.angle || 0)],
          ["MODEL.3D.ROTX", n4(b.rotation?.[0] || 0)], ["MODEL.3D.ROTY", n4(b.rotation?.[1] || 0)], ["MODEL.3D.ROTZ", n4(b.rotation?.[2] || 0)],
          ["MODEL.3D.DZ", mil(b.dz || 0)]
        ];
        if (b.type === "extruded") fields.push(["MODEL.EXTRUDED.MINZ", mil(b.minZ || 0)], ["MODEL.EXTRUDED.MAXZ", mil(b.maxZ || 0)]);
        if (b.type === "step") {
          fields.push(["MODEL.EMBED", embedded ? "TRUE" : "FALSE"]);
          if (embedded) fields.push(["MODEL.CHECKSUM", embedded.checksum], ["MODEL.NAME", embedded.file]);
          else if (b.file) fields.push(["MODEL.NAME", sanitizeModelFile(b.file)]);
        }
        const rec = binPolyBody(12, lb, b.rings || [], fields, report);
        if (rec) {
          primitives.push(rec); counts.bodies3d++;
          if (b.type === "step" && !embedded) {
            counts.missingStepBodies++;
            onFeature?.("3D body", "approximated", bodyRef, "STEP model payload was unavailable or exceeded the embed limit.");
          } else onFeature?.("3D body", "kept", bodyRef);
        } else {
          counts.skippedBodies3d++;
          onFeature?.("3D body", "dropped", bodyRef, "3D body has no valid outline ring.");
        }
      };

      const hasValidRing = rings => Array.isArray(rings) && rings.some(r => {
        if (!Array.isArray(r) || r.length < 3) return false;
        const trimmed = r.length > 3 && Math.hypot(r[0][0] - r.at(-1)[0], r[0][1] - r.at(-1)[1]) < 1e-8 ? r.length - 1 : r.length;
        return trimmed >= 3;
      });
      const fpBodies = fp.bodies3d?.length ? fp.bodies3d : extra?.bodies3d || [];
      if (fpBodies.length) {
        for (const [bi, b] of fpBodies.entries()) {
          let embedded = null;
          if (b.type === "step" && hasValidRing(b.rings)) {
            const rawAsset = byModelId.get(b.modelId);
            const actual = rawAsset?.assetId ? byModelId.get(rawAsset.assetId) : rawAsset;
            const payloadKey = actual?.zlib || actual?.stepText;
            if (payloadKey) {
              embedded = registerEmbeddedStep(payloadKey, {
                id: b.modelId, file: rawAsset?.file || pattern + ".step", checksum: rawAsset?.checksum
              }, () => {
                if (actual.zlib) {
                  const zlibBytes = decodeBase64(actual.zlib);
                  const rawBytes = rawAsset?.checksum == null ? globalThis.WaffleImportFormats?.stepBytes?.(actual) || null : null;
                  return {zlibBytes, rawBytes};
                }
                const rawBytes = new TextEncoder().encode(actual.stepText);
                return {zlibBytes: zlibCompress(rawBytes), rawBytes};
              });
            }
          }
          emitBody(b, embedded, (def.id || pattern) + "/3D body[" + bi + "] " + (b.identifier || b.modelId || ""));
        }
      } else {
        const m3 = (primary ? def.model3d : null) || fp.model3d || extra?.model3d;
        const resolved = m3 ? AR.resolveStepModel(m3, project) : null;
        const m3Ref = m3 ? (def.id || pattern) + "/3D body " + (m3.file || "") : "";
        if (m3 && resolved?.key && !resolved.corrupt) {
          const box = Atr.bounds(Atr.symbolPoints(fp)) || [-1, -1, 1, 1];
          const x0 = box[0], y0 = box[1], x1 = box[2] > box[0] ? box[2] : box[0] + 1, y1 = box[3] > box[1] ? box[3] : box[1] + 1;
          const off = Array.isArray(m3.offset) ? m3.offset : [0, 0, 0];
          const rot3 = Array.isArray(m3.rotation) ? m3.rotation : [0, 0, 0];
          const height = Number(m3.height) || Number(fp.height) || (primary ? Number(def.height) : 0) || Number(extra?.height) || 1;
          const embedded = registerEmbeddedStep(resolved.key, {
            file: m3.file || pattern + ".step"
          }, () => {
            if (resolved.zlib) return {zlibBytes: decodeBase64(resolved.zlib), rawBytes: resolved.rawBytes};
            return {zlibBytes: zlibCompress(resolved.rawBytes), rawBytes: resolved.rawBytes};
          });
          emitBody({
            type: "step", layer: "Mechanical 13", side: "Top",
            rings: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]],
            identifier: pattern, at: [Number(off[0]) || 0, -(Number(off[1]) || 0)], angle: 0,
            rotation: [Number(rot3[0]) || 0, Number(rot3[1]) || 0, Number(rot3[2]) || 0],
            dz: Number(off[2]) || 0, minZ: 0, maxZ: height, file: m3.file || pattern + ".step"
          }, embedded, m3Ref);
        } else if (m3) {
          counts.skippedBodies3d++;
          const reason = resolved?.corrupt ? "STEP model payload was corrupt." : "STEP model payload was unavailable.";
          onFeature?.("3D body", "dropped", m3Ref, reason);
          report(resolved?.corrupt ? "A footprint's STEP model payload was corrupt and omitted." : "A footprint's STEP model payload was unavailable and omitted.");
        }
      }

      const heightVal = Number(fp.height) || (primary ? Number(def.height) : 0) || Number(extra?.height) || 0;
      const paramStr = record([
        ["PATTERN", pattern],
        ...(heightVal > 0 ? [["HEIGHT", mil(heightVal)]] : []),
        ["DESCRIPTION", clean(fp.description || def.description || "")]
      ], report);
      fpStreams.push([key + "/Header", u32Bytes(primitives.length)]);
      fpStreams.push([key + "/Parameters", textBlock(paramStr)]);
      fpStreams.push([key + "/WideStrings", wideStrings.length ? textBlock(record(wideStrings, report)) : textBlock("|")]);
      fpStreams.push([key + "/Data", concatBytes([shortStringBlock(pattern), ...primitives])]);
      tocLines.push("Name=" + clean(pattern) + "|Pad Count=" + fpEmittedPads + "|Height=" + n4(heightVal / MIL) + "|Description=" + clean(fp.description || def.description || ""));
      counts.footprints++;
    });

    const libProps = record([
      ["FILENAME", fileName(libName, ".PcbLib")],
      ["KIND", "Protel_Advanced_PCB_Library"],
      ["VERSION", "3.00"]
    ], report);
    const libData = concatBytes([
      textBlock(libProps),
      u32Bytes(entries.length),
      ...entries.map(e => shortStringBlock(e.pattern))
    ]);
    const modelDataBlocks = modelList.map(m => textBlock(record([
      ["ID", m.id], ["ROTX", "0"], ["ROTY", "0"], ["ROTZ", "0"], ["DZ", 0],
      ["CHECKSUM", m.checksum | 0], ["EMBED", "TRUE"], ["NAME", m.file]
    ], report)));
    const allStreams = [
      ["FileHeader", pcbLibFileHeader(libName)],
      ["Library/Header", u32Bytes(1)],
      ["Library/Data", libData],
      ["Library/EmbeddedFonts", u32Bytes(0)],
      ["Library/Models/Header", u32Bytes(modelList.length)],
      ["Library/Models/Data", concatBytes(modelDataBlocks)],
      ...modelList.map(m => ["Library/Models/" + m.index, m.zlibBytes]),
      ["Library/ModelsNoEmbed/Header", u32Bytes(0)],
      ["Library/ModelsNoEmbed/Data", new Uint8Array(0)],
      ["Library/ComponentParamsTOC/Header", u32Bytes(1)],
      ["Library/ComponentParamsTOC/Data", textBlock(tocLines.join("\r\n"))],
      ...(mapped.length ? [["SectionKeys", AR.pcbLibSectionKeys(mapped)]] : []),
      ...fpStreams
    ];
    return {
      name: fileName(libName, ".PcbLib"),
      bytes: buildCfb(allStreams),
      counts,
      diagnostics: notes.list(),
      patternMap: defToPattern
    };
  }

  return Object.freeze({exportSchLib, exportPcbLib, zlibCompress});
})();
