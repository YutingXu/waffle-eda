"use strict";
if (!globalThis.WaffleAltiumRecords) { if (typeof importScripts === "function" && !globalThis.WaffleEmbeddedTranslatorScripts) importScripts("../../shared/parsers/altium-records.js"); else if (typeof require === "function") require("../../shared/parsers/altium-records.js"); }
if (!globalThis.WafflePartBody && typeof require === "function") require("../mcad-dxf/part-body.js");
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
  const MIL = AR.MIL, DXP = AR.DXP, TICK = AR.TICK;
  const encode = AR.encodeCp1252, clean = AR.cleanField, record = AR.record;
  const T = AR.T, TRUE = AR.TRUE, n4 = AR.n4, uniqueId = AR.uniqueId, guid = AR.guid, mod = AR.mod;
  const dxp = AR.dxp, mil = AR.mil;
  const concatBytes = AR.concatBytes, u32Bytes = AR.u32Bytes, binaryFrame = AR.binaryFrame;
  const textBlock = AR.textBlock, shortStringBlock = AR.shortStringBlock;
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
      if (k === "net" || k === "sourceDrillTool" || k === "sourceRecord" || k === "shapeRecord" || k === "sourceTextBox" || k === "nativeId" || k === "nativeIdOwner" || k === "id" || extraSkip?.has(k)) continue;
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
  function canonicalBody(b, bodyModels, digest) {
    if (!b || typeof b !== "object") return stripInstanceNoise(b);
    const copy = {...b};
    delete copy.ownerSide;
    if (copy.type === "extruded") {
      delete copy.angle;
      delete copy.modelId;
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
        if (typeof payload === "string") {
          copy._payloadDigest = digest(payload);
          delete copy.modelId;
        } else if (actual && (actual.file || actual.checksum != null)) {
          copy._modelRef = [actual.file || "", actual.checksum ?? ""];
          delete copy.modelId;
        }
      }
    }
    return stripInstanceNoise(copy);
  }
  const canonSet = (list, mapFn = stripInstanceNoise) => (list || []).map(x => JSON.stringify(mapFn(x))).sort();
  function collectBoardFootprintExtras(project) {
    const byDef = new Map();
    if (!project?.documents) return byDef;
    const defsById = new Map((project.library || []).filter(Boolean).map(d => [d.id, d])), M = A().pcbMirror, lies = M.lying(project);
    for (const d of project.documents) {
      if (d?.kind !== "pcb") continue;
      const docModels = new Map((d.bodyModels || []).map(a => [a.id, a]));
      for (const item of d.items || []) {
        if (item.kind !== "part" || !item.def) continue;
        const rawDef = defsById.get(item.def), below = item.layer === "Bottom", drawn = own => M.bodiesDrawn(own, rawDef, defsById, below);
        const isMirrored = !!rawDef?.mirrorOf;
        const canonId = rawDef?.mirrorOf || item.def;
        const existing = byDef.get(canonId);
        const hasPayload = Boolean(item.bodies3d?.length || item.model3d);
        if (existing && (existing._hasPayload && (!existing._fromMirror || isMirrored || !hasPayload))) continue;
        if (item.bodies3d?.length) {
          const twin = lies(defsById.get(canonId)) === "Bottom" ? M.mechanicalTwin(rawDef, d.layerNames) : layer => layer;
          byDef.set(canonId, {bodies3d: drawn({bodies3d: item.bodies3d}).bodies3d.map(b => ({...b, layer: twin(b.layer)})), bodyModels: docModels, height: item.height ?? existing?.height, _fromMirror: isMirrored, _hasPayload: true});
        } else if (item.model3d) {
          byDef.set(canonId, {...drawn({model3d: item.model3d}), height: item.height ?? existing?.height, _fromMirror: isMirrored, _hasPayload: true});
        } else if (!existing && Number.isFinite(item.height)) {
          byDef.set(canonId, {height: item.height, _fromMirror: isMirrored, _hasPayload: false});
        }
      }
    }
    return byDef;
  }
  // How many placed parts of a project have each footprint, and which definitions a board file holds, one for each of its parts.
  const useKey = (def, fp) => def.id + "\u0000" + (fp.name || "");
  function footprintUse(project) {
    const defs = new Map((project?.library || []).filter(Boolean).map(d => [d.id, d])), parts = new Map();
    const boards = (project?.documents || []).filter(d => d?.kind === "pcb"), files = new Set(boards.map(d => d.sourceName).filter(Boolean));
    for (const d of boards) for (const item of d.items || []) {
      if (item.kind !== "part") continue;
      const placed = defs.get(item.def), def = placed?.mirrorOf && defs.get(placed.mirrorOf) || placed, fp = def && A().resolveFootprint(def, item);
      if (!fp) continue;
      parts.set(useKey(def, fp), (parts.get(useKey(def, fp)) || 0) + 1);
    }
    return {parts: row => parts.get(useKey(row.def, row.fp)) || 0, ofBoard: def => files.has(def.sourceName)};
  }
  // The copy of a footprint that a board file holds for one part: `key`, a text that is the same for every part of one
  // library footprint, and `finish`, the mask, paste and tenting of its pads and shapes, in the order of `parts`. What belongs to the placed part is left out of the key: its 3D bodies and height, its mask and paste openings, the place of lettering that is turned to be read,
  // the mechanical layer of its side, and where and in which direction a line or ring starts.
  const FINISH = ["tent", "maskExpansion", "pasteExpansion"];
  const OF_PART = new Set([...FINISH, "style", "mirrored", "justify", "regionShape"]);
  function placedSignature(fp) {
    // To a micrometre, as turning a part rounds; the steps lie between the points of a grid in mil or mm.
    const near = v => Math.floor(v * 1000 + .49) / 1000 + 0, at = (x, y) => [near(x), near(y)];
    const angle = (a, full = 360) => mod(near(a || 0), full);
    const text = o => JSON.stringify(stripInstanceNoise(o, OF_PART));
    const pad = p => text({...p, at: at(p.x || 0, p.y || 0), x: 0, y: 0,
      angle: p.shape === "round" && p.w === p.h ? 0 : angle(p.angle, p.poly || p.padStack ? 360 : 180)});
    const arcKey = arc => {
      const ends = arc.ccw ? [arc.start, arc.end] : [arc.end, arc.start], open = mod(near(ends[1] - ends[0]), 360);
      return [...at(...arc.c), near(arc.r), ...(open ? ends.map(a => angle(a)) : [])];
    };
    // The edges of an outline, each from either end.
    const edges = contour => contour.map(g => g.kind === "arc" ? arcKey(g).join() : [at(...g.a).join(), at(...g.b).join()].sort())
      .filter(e => typeof e === "string" || e[0] !== e[1]).map(String).sort();
    const shape = ({points, arc, ...s}) => {
      if (/^mechanical ?\d+$/i.test(s.layer || "")) s.layer = "Mechanical";
      if (s.kind === "text") Object.assign(s, {x: 0, y: 0, angle: 0});
      else if (s.x != null) { s.at = at(s.x, s.y); s.x = s.y = 0; }
      // A region is its outline and its holes: how the plain polygon is cut open to reach a hole depends on how the part lies.
      const region = globalThis.WaffleBoardShape?.regionOf?.({...s, points});
      if (arc?.kind === "arc") s.arc = arcKey(arc);
      else if (region) s.points = [edges(region.contour), (region.cutouts || []).map(edges).map(String).sort()];
      else if (points) {
        const lines = points.map((b, k) => ({kind: "line", a: points.at(k - 1), b}));
        s.points = edges(s.closed || s.fill || s.cutout ? lines : lines.slice(1));
      }
      return text(s);
    };
    const order = (a, b) => a < b ? -1 : +(a > b), finish = o => JSON.stringify(stripInstanceNoise(FINISH.map(k => o[k] ?? null)));
    const keyed = (list, key) => (list || []).map(o => ({o, key: key(o), finish: finish(o)})).sort((a, b) => order(a.key, b.key) || order(a.finish, b.finish));
    const pads = keyed(fp.pads, pad), shapes = keyed(fp.shapes, shape), parts = [...pads, ...shapes];
    return {key: JSON.stringify([pads, shapes].map(list => list.map(p => p.key))), finish: parts.map(p => p.finish).join(), parts: parts.map(p => p.o)};
  }
  // `row` with the mask, paste and tenting of `from`, the row of another part with the same footprint.
  function withFinish(row, from) {
    const theirs = new Map(row.copy.parts.map((o, k) => [o, from.copy.parts[k]]));
    const set = list => (list || []).map(o => ({...o, ...Object.fromEntries(FINISH.map(k => [k, theirs.get(o)[k]]))}));
    return {...row, fp: {...row.fp, pads: set(row.fp.pads), shapes: set(row.fp.shapes)}};
  }
  // The name every Altium file gives a footprint of `def`, {name, fullName}: the one it has in the PcbLib, by which Altium
  // and KiCad find it, and its own. `patterns` is the map of deduplicateFootprints.
  const namedBy = patterns => (def, fp) => {
    const own = String(fp?.name || def?.name || ""), plain = AR.plainName(own);
    const name = patterns?.get(fp) || patterns?.get((def?.mirrorOf || def?.id) + "\u0000" + plain.toLowerCase()) || patterns?.get("\u0000" + clean(own).trim()) || plain;
    return name ? {name, fullName: plain ? AR.numberedName(own, name) : name} : null;
  };
  // namedBy for the board and the sheets of a project, made at its first use. A part that came with one of its boards or
  // sheets keeps its name, which is the one in the user's own library: Altium lets two parts of one name differ. A note
  // names each footprint that changes its name.
  function footprintNames(project, report) {
    const own = namedBy(null), sources = new Set((project.documents || []).map(d => d?.sourceName).filter(Boolean));
    const files = new Set((project.library || []).filter(d => sources.has(d?.sourceName)).map(d => d.id));
    let made;
    return (def, fp) => {
      const out = (files.has(def?.mirrorOf || def?.id) ? own : made ||= namedBy(deduplicateFootprints(extractDefs(project, "footprint"), project).defToPattern))(def, fp);
      const before = clean(fp?.name || def?.name || "").trim();
      if (out && before && out.name !== before) report?.("Footprint \"" + before + "\" is named \"" + out.name + "\", its name in the Altium library of this project.");
      return out;
    };
  }
  function deduplicateFootprints(defs, project, report) {
    const boardExtras = collectBoardFootprintExtras(project), use = footprintUse(project);
    const entries = [];
    const defToPattern = new Map(); // by definition id, footprint, id and plain name, and the footprint's own name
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
    const drawn = A().pcbMirror.libraryDrawings(project);
    const rows = defs.map(own => ({own, def: drawn(own)})).flatMap(({own, def}, idx) => allFor(def).map(({fp, primary}, fi) => {
      const name = String(fp.name || (primary ? def.name : "") || "Footprint_" + (idx + 1) + (fi ? "_" + (fi + 1) : "")).trim();
      const base = AR.plainName(name) || "Footprint_" + (idx + 1);
      return {def, below: def !== own, fp, primary, name, base, baseKey: base.toLowerCase(), extra: primary ? boardExtras.get(def.id) : null};
    }));
    const bases = new Map(); // The rows of one name, in lower case.
    for (const row of rows) { const list = bases.get(row.baseKey); if (list) list.push(row); else bases.set(row.baseKey, [row]); }
    const digests = new Map(), digest = payload => {
      if (!digests.has(payload)) digests.set(payload, uniqueId(payload) + ":" + payload.length);
      return digests.get(payload);
    };
    // What tells two footprints of one name apart.
    const signature = ({def, fp, primary, extra}) => {
      const bodies = fp.bodies3d?.length ? fp.bodies3d : extra?.bodies3d || [];
      const ownModels = new Map((fp.bodyModels || []).map(a => [a.id, a])), bodyModels = {get: id => ownModels.get(id) || extra?.bodyModels?.get(id)};
      const m3 = (primary ? def.model3d : null) || fp.model3d || extra?.model3d || null;
      const height = Number(fp.height) || (primary ? Number(def.height) : 0) || Number(extra?.height) || 0;
      const m3Digest = m3 ? (
        m3.sha256 || m3.model?.sha256 ||
        (typeof m3.stepText === "string" ? digest(m3.stepText) : "") ||
        (typeof m3.zlib === "string" ? digest(m3.zlib) : "") ||
        (typeof m3.model?.zlib === "string" ? digest(m3.model.zlib) : "")
      ) : "";
      return JSON.stringify([
        canonSet(fp.pads),
        canonSet(fp.shapes, canonicalShape),
        canonSet(bodies, b => canonicalBody(b, bodyModels, digest)),
        m3 ? [m3Digest, m3.file || "", stripInstanceNoise(m3.offset || null), stripInstanceNoise(m3.rotation || null), m3.flip || "", stripInstanceNoise(m3.more || null)] : "",
        round4(height)
      ]);
    };
    const patterns = new Set(bases.keys());
    for (const [baseKey, same] of bases) {
      const placed = same.some(row => use.ofBoard(row.def)), variants = new Map();
      for (const row of same) {
        if (placed && same.length > 1) row.copy = placedSignature(row.fp);
        const sig = row.copy?.key ?? (same.length < 2 ? "" : signature(row));
        let variant = variants.get(sig);
        if (!variant) variants.set(sig, variant = {rows: [], parts: 0, shown: row});
        // A part on the top lies as the library has it, on the layers of the library.
        else if (variant.shown.below && !row.below) variant.shown = row;
        variant.rows.push(row); variant.parts += use.parts(row);
      }
      // Of the footprints a board file has under one name, the one of most parts is the library's.
      const list = placed ? [...variants.values()].sort((a, b) => b.parts - a.parts) : [...variants.values()], numbered = [];
      let n = 1, mixed = false;
      for (const variant of list) if (variant.rows[0].copy) {
        const finishes = new Map();
        for (const row of variant.rows) {
          const finish = finishes.get(row.copy.finish) || {row, parts: 0};
          finish.parts += use.parts(row);
          finishes.set(row.copy.finish, finish);
        }
        if (finishes.size < 2) continue;
        const {row} = [...finishes.values()].sort((a, b) => b.parts - a.parts)[0];
        variant.shown = withFinish(variant.shown, row);
        mixed = true;
      }
      if (mixed) report?.("Parts with the footprint \"" + list[0].shown.base + "\" have different solder mask, paste mask or tenting settings. The library has those that most of them use.");
      for (const variant of list) {
        const {def, fp, primary, name, base, extra} = variant.shown;
        let pattern = base;
        if (variant !== list[0]) {
          do pattern = base + "_" + (++n); while (patterns.has(pattern.toLowerCase()));
          patterns.add(pattern.toLowerCase());
          numbered.push(pattern);
          if (!placed) report?.("Distinct footprint sharing name \"" + base + "\" exported as \"" + pattern + "\".");
        }
        if (base !== name) report?.("Footprint \"" + name + "\" is named \"" + pattern + "\", because an Altium library names footprints in at most 255 Windows-1252 characters. Its description starts with its own name.");
        variant.entry = {def, fp, pattern, fullName: base === AR.plainName(name) ? AR.numberedName(name, pattern) : pattern, extra, primary};
        for (const row of variant.rows) {
          const mapKey = row.def.id || row.def, own = "\u0000" + clean(row.name).trim();
          row.variant = variant;
          if (row.primary) defToPattern.set(mapKey, pattern);
          defToPattern.set(row.fp, pattern);
          if (typeof mapKey === "string") defToPattern.set(mapKey + "\u0000" + baseKey, pattern);
          if (!defToPattern.has(own)) defToPattern.set(own, pattern);
          row.copy = null;
        }
      }
      if (placed && numbered.length) report?.("Parts with the footprint \"" + list[0].shown.base + "\" differ. The library has the one that most of them use under this name, and " + numbered.length + " other" + (numbered.length > 1 ? "s" : "") + " as \"" + numbered[0] + (numbered.length > 1 ? "\" to \"" + numbered.at(-1) : "") + "\".");
    }
    for (const {variant} of rows) if (variant.entry) { entries.push(variant.entry); variant.entry = null; }
    return {entries, defToPattern};
  }

  // ---------------------------------------------------------------- .SchLib binary writer
  const binaryPinPayload = AR.writeBinaryPin;

  // Resolve SchLib grid and display unit from explicit options, project.schLibGrid,
  // the project's schematic sheet, or imported symbol schLibGrid (standalone/library-only),
  // falling back to Altium's standard 100 mil (2.54 mm) / mm defaults.
  function schLibGridFields(Atr, project, defs, options) {
    const optGrid = options.schLibGrid && typeof options.schLibGrid === "object" ? options.schLibGrid : null;
    const projectGrid = project?.schLibGrid && typeof project.schLibGrid === "object" ? project.schLibGrid : null;
    const sheet = project?.documents?.find?.(d => d?.kind === "schematic") || null;
    const paper = sheet?.schDrawing || sheet?.schRestored?.sheet || null;
    const defGrid = defs.find(d => d.schLibGrid && typeof d.schLibGrid === "object")?.schLibGrid || null;
    const pos = v => Number.isFinite(v) && v > 0 ? v : null;
    const bool = v => typeof v === "boolean" ? v : null;
    const unitInt = v => Number.isInteger(v) && v >= 0 ? v : null;
    const snapGrid = pos(options.snapGrid) ?? pos(options.grid) ?? pos(optGrid?.grid) ?? pos(projectGrid?.grid) ??
      pos(sheet?.grid) ?? pos(defGrid?.grid) ?? 2.54;
    const snapGridOn = bool(options.snapGridOn) ?? bool(optGrid?.snapGridOn) ?? bool(projectGrid?.snapGridOn) ??
      (sheet ? (Atr?.snapStep ? Atr.snapStep(sheet) > 0 : sheet.snapGridOn !== false) : (bool(defGrid?.snapGridOn) ?? true));
    const visibleGrid = pos(options.visibleGrid) ?? pos(optGrid?.visibleGrid) ?? pos(projectGrid?.visibleGrid) ??
      (sheet ? (pos(sheet.visibleGrid) ?? pos(paper?.grid) ?? snapGrid) : (pos(defGrid?.visibleGrid) ?? 2.54));
    const visibleGridOn = bool(options.visibleGridOn) ?? bool(optGrid?.visibleGridOn) ?? bool(projectGrid?.visibleGridOn) ??
      (sheet ? (paper?.showGrid !== false) : (bool(defGrid?.visibleGridOn) ?? true));
    const displayUnit = unitInt(options.displayUnit) ?? unitInt(optGrid?.displayUnit) ?? unitInt(projectGrid?.displayUnit) ??
      (sheet ? (project?.units === "mil" ? 0 : 4) : (unitInt(defGrid?.displayUnit) ?? (project?.units === "mil" ? 0 : 4)));
    const flag = (key, on) => on ? [[key, "T"]] : [];
    return {
      gridFields: [...flag("SNAPGRIDON", snapGridOn), ...dxp("SNAPGRIDSIZE", snapGrid), ...flag("VISIBLEGRIDON", visibleGridOn), ...dxp("VISIBLEGRIDSIZE", visibleGrid)],
      displayUnit
    };
  }

  function exportSchLib(input, options = {}) {
    const Atr = A(), project = Array.isArray(input) ? options.project || null : input;
    const defs = extractDefs(input, "symbol");
    if (!defs.length) throw Error("No schematic symbols are available to export.");
    const notes = notebook(), report = notes.add, onFeature = options.onFeature;
    const counts = {components: 0, pins: 0, shapes: 0, parameters: 0};
    const libName = options.name || project?.name || "Library";

    // The footprint names of the PcbLib written with this library, or of the one that would be.
    const named = namedBy(options.patternMap || deduplicateFootprints(extractDefs(project || input, "footprint"), project, report).defToPattern);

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

    const streams = [], {strokeFields: stroke, fillFields: fill} = AR, fonts = AR.fontTable();
    const {gridFields, displayUnit} = schLibGridFields(Atr, project, defs, options);
    const pinFont = fonts.id(defs.find(d => d.schDrawing?.pinFont)?.schDrawing.pinFont); // a library has one for all pins
    const headerFields = [
      ["HEADER", "Protel for Windows - Schematic Library Editor Binary File Version 5.0"],
      ["WEIGHT", 0], ["MINORVERSION", 9], ["UNIQUEID", uniqueId("schlib/" + libName)],
      ["USEMBCS", "T"], ["ISBOC", "T"], ["SHEETSTYLE", 9], ["BORDERON", "T"], ["SHEETNUMBERSPACESIZE", 4],
      ["AREACOLOR", 16317695], ...gridFields,
      ["CUSTOMX", 2000], ["CUSTOMY", 2000], ["USECUSTOMSHEET", "T"], ["DISPLAY_UNIT", displayUnit], ["SYSTEMFONT", pinFont],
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
      if (def.description) headerFields.push(["COMPDESCR" + idx, String(def.description)]);
      headerFields.push(["PARTCOUNT" + idx, partCount]);

      const frames = [];
      const pushText = fields => { frames.push(textBlock(record(fields, report))); return frames.length - 1; };
      const owned = (owner, part, mode, fields) => pushText([
        ...fields.slice(0, 1), ["OWNERINDEX", owner], ["ISNOTACCESIBLE", "T"],
        ["OWNERPARTID", part], ...(mode ? [["OWNERPARTDISPLAYMODE", mode]] : []), ...fields.slice(1)
      ]);

      pushText([
        ["RECORD", 1], ["LIBREFERENCE", ref],
        ...(def.description ? [["COMPONENTDESCRIPTION", String(def.description)]] : []),
        ["PARTCOUNT", partCount], ["DISPLAYMODECOUNT", modeCount],
        ["OWNERPARTID", -1], ["CURRENTPARTID", 1], ["SHOWHIDDENFIELDS", "F"], ["SHOWHIDDENPINS", "F"],
        ...AR.componentKindFields(Waffle.componentKind(def), sym.netTie),
        ["AREACOLOR", 11599871], ["COLOR", 128], ["PARTIDLOCKED", "F"], ["DESIGNITEMID", ref]
      ]);
      counts.components++;
      onFeature?.("Library symbol", "kept", def.id || ref);

      function curveRec(partId, mode, s) {
        let c, a, b, sweep;
        const C = globalThis.WaffleSchCurves, arc = Atr.pathArc(s), bezier = !arc && C?.bezier(s);
        if (bezier) return owned(0, partId, mode, [["RECORD", 5], ...stroke(s.schPaint), ...pts(bezier)]);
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
          ...stroke(s.schPaint), ...fill(s)]);
        return owned(0, partId, mode, [["RECORD", round ? 12 : 11], ...dxp("LOCATION.X", centre[0]), ...dxp("LOCATION.Y", centre[1]), ...dxp("RADIUS", rx),
          ...(round ? [] : dxp("SECONDARYRADIUS", ry)), ...stroke(s.schPaint), ["STARTANGLE", from], ["ENDANGLE", to]]);
      }
      function shapeRec(partId, mode, s) {
        const exact = s.kind === "path" ? curveRec(partId, mode, s) : -1;
        if (exact >= 0) { counts.shapes++; return exact; }
        if (s.kind === "path" && s.points?.length >= 2) {
          let ps = s.points;
          if (ps.length === 2 && Atr.same(ps[0], ps[1])) return -1;
          const closed = s.closed || s.fill;
          if (closed && ps.length >= 3) {
            if (Atr.same(ps[0], ps.at(-1))) ps = ps.slice(0, -1);
            counts.shapes++;
            return owned(0, partId, mode, [["RECORD", 7], ...stroke(s.schPaint), ...fill(s), ...pts(ps)]);
          }
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 6], ...stroke(s.schPaint), ...pts(ps)]);
        }
        if (s.kind === "circle") {
          const q = P([s.x, s.y]);
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 8], ...dxp("LOCATION.X", q[0]), ...dxp("LOCATION.Y", q[1]), ...dxp("RADIUS", s.r), ...dxp("SECONDARYRADIUS", s.r),
            ...stroke(s.schPaint), ...fill(s)]);
        }
        if (s.kind === "text" && s.text) {
          if (Atr.isPinText(s)) return -1;
          counts.shapes++;
          return owned(0, partId, mode, [["RECORD", 4], ...at("LOCATION", [s.x, s.y]), ...fonts.text(s.schPaint), ["TEXT", String(s.text)]]);
        }
        return -1;
      }

      // Detect 2-point pin leads per (part, mode) so Altium draws the pin stem properly.
      const shapes = sym.shapes || [];
      const usedLeads = new Set(); // "mode:shapeIdx"
      const leadsAt = AR.pinLeads(shapes);

      const pinText = Atr.pinTextShown(def, sym.pins || []), drawn = def.schDrawing;
      const pinTexts = Atr.shownPinText(def), paired = new Set();
      if ((sym.pins || []).some(pin => {
        const shown = !pin.hidden && pinText.get(pin), t = shown && Atr.pinTextFor(pin, pinTexts, paired);
        return shown && [[shown.name, t?.nameFont, t?.nameMargin], [shown.number, t?.numberFont, t?.numberMargin]]
          .some(([on, font, margin]) => on && (margin != null || fonts.id(font || drawn?.pinFont) !== pinFont));
      }))
        report("Pin names and numbers with another font than the library's pin font, or a margin of their own, are written with that font and Altium's margins.");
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
            for (const k of leadsAt(hot)) {
              if (usedLeads.has(pinMode + ":" + k)) continue;
              const sh = shapes[k];
              const shPart = sym.parts > 1 ? (sh.part > 0 ? sh.part : 0) : 1;
              const shMode = modeOf(sh);
              const shMatchesMode = !hasAlt || shMode == null || shMode === pinMode;
              if (shPart !== pinPart || !shMatchesMode) continue;
              const other = Atr.same(sh.points[0], hot) ? sh.points[1] : sh.points[0];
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
          const flags = rot | (pin.hidden ? 4 : 0) | (pinText.get(pin).name ? 8 : 0) | (pinText.get(pin).number ? 16 : 0);
          const q = P(body);
          const xDxp = q[0] / DXP, yDxp = q[1] / DXP, lenDxp = len / DXP;
          const rxDxp = Math.round(xDxp), ryDxp = Math.round(yDxp), rlDxp = Math.round(lenDxp);
          const inInt16 = pinPart >= -32768 && pinPart <= 32767 && Math.abs(rxDxp) <= 32767 && Math.abs(ryDxp) <= 32767 && rlDxp >= 0 && rlDxp <= 32767;
          const isExactInt = inInt16 && Math.abs(xDxp - rxDxp) < 1e-4 && Math.abs(yDxp - ryDxp) < 1e-4 && Math.abs(lenDxp - rlDxp) < 1e-4;
          const functions = AR.pinFunctions(pin); // only the text record holds them
          if (isExactInt && asciiSimple && !functions.length) {
            frames.push(binaryFrame(binaryPinPayload({
              ownerPartId: pinPart, displayMode: pinMode, electrical, conglomerate: flags,
              lengthDxp: rlDxp, xDxp: rxDxp, yDxp: ryDxp, color: 0, name: nameStr, designator: desigStr, swapIdPin, swapIdPart: swapIdPartBin
            }), 1));
          } else {
            // Fractional 10-mil positions, out-of-int16 coords or non-Win1252 text use text RECORD=2 with _FRAC/%UTF8%.
            pushText([
              ["RECORD", 2], ["OWNERINDEX", 0], ["ISNOTACCESIBLE", "T"], ["OWNERPARTID", pinPart], ["OWNERPARTDISPLAYMODE", pinMode],
              ["ELECTRICAL", electrical], ["PINCONGLOMERATE", flags], ...dxp("PINLENGTH", len), ...at("LOCATION", body),
              ["NAME", nameStr], ["DESIGNATOR", desigStr], ...(swapIdPin ? [["SWAPIDPIN", swapIdPin]] : []), ...(swapIdPart ? [["SWAPIDPART", swapIdPart]] : []), ...functions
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
      for (const f of AR.componentParameters(def, null, def.value || undefined)) {
        pushText([["RECORD", 41], ["OWNERINDEX", 0], ["OWNERPARTID", -1], ...at("LOCATION", [box[0], box[3] + (f.shown ? 2.54 : 5.08)]), ["COLOR", 8388608], ["FONTID", 1],
          ...(f.shown ? [] : [["ISHIDDEN", "T"]]), ["TEXT", f.text], ["NAME", linkName(f.name)]]);
        if (!f.shown) counts.parameters++;
      }

      // Footprint / SPICE / IBIS model links (RECORD=44 container + RECORD=45/46/47/48 entries),
      // under the footprint names the PcbLib written with this library uses.
      const link = (fp, pinMap) => fp ? {...named(def, fp), pinMap} : null;
      AR.modelRecords((owner, fields) => pushText([fields[0], ["OWNERINDEX", owner], ["OWNERPARTID", -1], ...fields.slice(1)]), 0, def, [
        link(def.footprint, def.footprint?.pinMap || def.pinMap),
        link(def.footprintName && {name: def.footprintName}, def.pinMap),
        ...(def.footprints || []).map(alt => alt?.name ? link(alt, alt.pinMap) : null),
        ...(def.footprintModels || []).map(m => m?.name ? {...m, ...link(m, m.pinMap)} : m)]);

      totalWeight += frames.length;
      streams.push([key + "/Data", concatBytes(frames)]);
    });

    headerFields[1][1] = totalWeight;
    headerFields.splice(4, 0, ...fonts.fields());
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
  // Footprint primitives use the shared Altium record encoders (altium-records.js), the layout the
  // PcbDoc patch writes and Altium itself writes; values out of range are clamped to the tick range.
  // A pad: full per-layer stacks become Top / first inner / Bottom; `anchor` writes a round pad of
  // that size under a custom pad's region.
  function binPad(o, anchor, report) {
    const drill = o.drill || 0;
    const layerByte = drill > 0 ? 74 : pcbLayerByte(o.layer || "Top");
    const stack = o.padStack;
    let rows;
    if (anchor != null) rows = {top: {w: anchor, h: anchor, shape: "round"}};
    else if (o.stackMode === "tmb" && ["Top", "Mid", "Bottom"].every(k => stack?.[k])) rows = {top: stack.Top, mid: stack.Mid, bottom: stack.Bottom, tmb: true};
    else if (o.stackMode === "full" && stack?.Top && stack?.Bottom) rows = {top: stack.Top, mid: Object.entries(stack).find(([k]) => /^Inner /.test(k))?.[1] || stack.Top, bottom: stack.Bottom, tmb: true};
    else rows = {top: {w: o.holeOnly ? 0 : o.w, h: o.holeOnly ? 0 : o.h, shape: String(o.shape || "round").toLowerCase()}};
    if (anchor == null) {
      if (Object.values(rows).some(r => r.shape && !AR.PAD_SHAPE_TO_BYTE[String(r.shape).toLowerCase()])) report?.("Custom-shaped pads export as rectangles of their extent; redraw them in Altium.");
      if (Object.values(rows).some(r => AR.isRoundRectShape(r.shape) && !AR.wholeCornerPercent(o, r))) report?.(AR.CORNER_NOTE);
    }
    if (anchor == null && o.stackMode === "full") report?.("Full per-layer pad stacks export as Top/Middle/Bottom stacks in binary .PcbLib.");
    return AR.padRecord(o, rows, layerByte);
  }
  const regionRecord = (type, layerByte, rings, propsFields, report, {keepout = false} = {}) =>
    AR.contourRecord(type, layerByte, rings, null, record(propsFields, report).slice(1), false, {keepout}); // binary props omit the leading '|'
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

    // A drilled custom pad has its copper on every signal layer of the project's boards.
    const S = globalThis.WaffleStackup, boards = S ? (project?.documents || []).filter(d => d.kind === "pcb") : [], library = new Map(boards.length ? project.library.map(d => [d.id, d]) : []);
    const mids = Math.min(30, Math.max(0, ...boards.map(d => S.copperOf(S.get(d, library)).filter(l => l.type === "Signal" && /^Inner /.test(l.key)).length)));
    const drilledLayers = ["Top", ...Array.from({length: mids}, (_, k) => "Inner " + (k + 1)), "Bottom"];
    const fpStreams = [], tocLines = [];
    entries.forEach(({def, fp, pattern, fullName, extra, primary}, idx) => {
      const key = keys[idx], primitives = [], wideStrings = [];
      const addWide = s => {
        const wIdx = wideStrings.length;
        wideStrings.push(["ENCODEDTEXT" + wIdx, AR.encodeWideText(s)]);
        return wIdx;
      };
      const byModelId = new Map([...(extra?.bodyModels?.entries() || []), ...(fp.bodyModels || []).map(a => [a.id, a])]);
      let customPadSeq = 0;

      // Footprint graphics
      for (const s of (fp.shapes || []).flatMap(s => [s, ...AR.edgeStrokes(s, globalThis.WaffleBoardShape)])) {
        const isKeepoutLayer = /^keep-?out/i.test(s.layer || "");
        const keep = s.keepout === true || isKeepoutLayer;
        const raw = s.layer || (s.style === "package" ? "Mechanical 13" : "Silk");
        const layerByte = isKeepoutLayer ? 56 : pcbLayerByte(raw);
        const layerName = isKeepoutLayer ? "KEEPOUT" : pcbLayerName(raw);
        if (!layerByte || !layerName) { report("Footprint graphics on unsupported layer (" + raw + ") omitted."); continue; }
        const keepOpts = {keepout: keep, keepoutRestrictions: s.keepoutRestrictions};
        if (AR.ownOpening(s)) report(AR.OPENING_NOTE);
        if (s.kind === "text" || s.kind === "label") {
          const wIdx = addWide(s.text || "");
          primitives.push(AR.textRecord(s, layerByte, wIdx, null, {}, AR.ticks, globalThis.WafflePCBText));
          counts.texts++;
          continue;
        }
        if (s.kind === "circle") {
          if (s.fill && s.r > 0) {
            const ring = [], r = s.r + (s.width > 0 ? s.width / 2 : 0);
            for (let k = 0; k < 32; k++) {
              const a = (k / 32) * Math.PI * 2;
              ring.push([s.x + r * Math.cos(a), s.y + r * Math.sin(a)]);
            }
            const rec = regionRecord(11, layerByte, [ring], [
              ["V7_LAYER", layerName], ["KIND", 0], ["SUBPOLYINDEX", -1],
              ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", "FALSE"],
              ...(keep ? [["KEEPOUT", "TRUE"], ...(s.keepoutRestrictions != null ? [["KEEPOUTRESTRICTIONS", s.keepoutRestrictions]] : [])] : []),
              ...AR.expansionFields(s)
            ], report, keepOpts);
            if (rec) { primitives.push(rec); counts.regions++; }
          } else {
            primitives.push(AR.arcRecord([s.x, s.y], s.r, 0, 360, layerByte, s.width ?? .12, keepOpts));
            counts.arcs++;
          }
          continue;
        }
        const arc = Atr.pathArc(s);
        if (arc && !s.fill) {
          const start = mod(arc.ccw ? arc.start : arc.end, 360);
          const full = Math.abs(Atr.arcSweep(arc)) === 360;
          const end = full ? start + 360 : mod(arc.ccw ? arc.end : arc.start, 360);
          primitives.push(AR.arcRecord(arc.c, arc.r, start, end, layerByte, s.width ?? .1, keepOpts));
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
                primitives.push(AR.fillRecord(cx - rw / 2, cy + rh / 2, cx + rw / 2, cy - rh / 2, ang, layerByte, keepOpts));
                counts.fills++;
                handledFill = true;
              }
            }
          }
          if (!handledFill) {
            const contour = shape?.contour?.some(e => e.kind === "arc") ? shape.contour : null; // the stored outline draws its arcs as chords
            const outerRing = shape?.contour?.length ? flattenContourRing(shape.contour) : pts;
            const holeRings = (shape?.cutouts || []).map(flattenContourRing);
            const rings = [outerRing, ...holeRings];
            if (shape?.cutouts?.some(c => c.some(e => e.kind === "arc"))) report("Arcs in the holes of a region are written as short lines.");
            const propsFields = [
              ["V7_LAYER", layerName], ["KIND", s.cutout ? 1 : 0], ["SUBPOLYINDEX", -1],
              ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", contour ? "TRUE" : "FALSE"],
              ...(contour ? [["MAINCONTOURVERTEXCOUNT", contour.length], ...AR.contourFields(contour, AR.mil, y => AR.mil(-y))] : []),
              ...(keep ? [["KEEPOUT", "TRUE"], ...(s.keepoutRestrictions != null ? [["KEEPOUTRESTRICTIONS", s.keepoutRestrictions]] : [])] : []),
              ...AR.expansionFields(s)
            ];
            const rec = regionRecord(11, layerByte, rings, propsFields, report, keepOpts);
            if (rec) { primitives.push(rec); counts.regions++; }
          }
          continue;
        }
        const closed = (s.closed || s.fill) && pts.length >= 3 && !Atr.same(pts[0], pts.at(-1)) ? [...pts, pts[0]] : pts;
        // A two-point stroke on one spot is a dot (a zero-length track, as Altium draws one).
        for (let k = 1; k < closed.length; k++) {
          if (closed.length > 2 && Atr.same(closed[k - 1], closed[k])) continue;
          primitives.push(AR.trackRecord(closed[k - 1], closed[k], layerByte, s.width ?? .1, keepOpts));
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
          const simplified = p.backdrill || [p, ...Object.values(p.padStack || {})].some(row => row?.shape && row.shape !== "round");
          if (simplified) {
            counts.simplifiedVias++;
            report("Footprint via shape or back-drill settings were simplified in the binary .PcbLib record.");
          }
          primitives.push(AR.viaRecord(p, [p.x, p.y]));
          counts.vias++;
          fpPadIdx++;
          onFeature?.("Via", simplified ? "approximated" : "kept", padRef, simplified ? "Footprint via shape or back-drill simplified in binary .PcbLib." : undefined);
          continue;
        }
        const drill = p.drill || 0;
        if (!(drill > 0) && !pcbLayerByte(p.layer || "Top")) {
          counts.skippedPads++; report("Pads on unsupported layer " + p.layer + " omitted."); onFeature?.("Pad", "dropped", padRef, "The pad's layer has no Altium layer."); continue;
        }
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
          primitives.push(binPad(p, anchor, report));
          const localPadIdx = fpPadIdx++;
          fpEmittedPads++;
          counts.pads++;
          counts.customPads++;
          onFeature?.("Pad", "kept", padRef);
          const tag = "fpcp" + (++customPadSeq);
          const padFrame = {x: p.x, y: p.y, angle: p.angle || 0};
          const ring = customPoly.map(q => Atr.world(q, padFrame));
          if (drill > 0 && !boards.length) report("Drilled custom pads have their shape on the top and bottom layers only: no board says how many inner layers there are.");
          const targetLayers = drill > 0 ? drilledLayers : [p.layer || "Top"];
          for (const tl of targetLayers) {
            const lb = pcbLayerByte(tl), ln = pcbLayerName(tl);
            const rec = regionRecord(11, lb, [ring], [
              ["V7_LAYER", ln], ["KIND", 0], ["SUBPOLYINDEX", -1], ["ISBOARDCUTOUT", "FALSE"], ["ISSHAPEBASED", "FALSE"],
              ["WAFFLE.CUSTOMPAD", tag], ["WAFFLE.CUSTOMPADINDEX", localPadIdx],
              ["WAFFLE.CUSTOMPADW", mil(pw)], ["WAFFLE.CUSTOMPADH", mil(ph)],
              ...AR.expansionFields(p)
            ], report);
            if (rec) { primitives.push(rec); counts.regions++; }
          }
        } else {
          const isFull = p.stackMode === "full";
          if (isFull) counts.fullStackPads++;
          primitives.push(binPad(p, null, report));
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
          ["MODEL.2D.ROTATION", 0],
          ["MODEL.3D.ROTX", n4(b.rotation?.[0] || 0)], ["MODEL.3D.ROTY", n4(b.rotation?.[1] || 0)], ["MODEL.3D.ROTZ", n4(AR.bodyRotZ(b.type === "extruded", b.side, b.angle || 0, b.rotation?.[2] || 0))],
          ["MODEL.3D.DZ", mil(b.dz || 0)]
        ];
        if (b.type === "extruded") fields.push(["MODEL.EXTRUDED.MINZ", mil(b.minZ || 0)], ["MODEL.EXTRUDED.MAXZ", mil(b.maxZ || 0)]);
        if (b.type === "step") {
          fields.push(["MODEL.EMBED", embedded ? "TRUE" : "FALSE"]);
          if (embedded) fields.push(["MODEL.CHECKSUM", embedded.checksum], ["MODEL.NAME", embedded.file]);
          else if (b.file) fields.push(["MODEL.NAME", sanitizeModelFile(b.file)]);
        }
        const rec = regionRecord(12, lb, b.rings || [], fields, report);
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
        for (const [bi, b] of WafflePartBody.altiumModels(fpBodies, report).entries()) {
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
                  const rawBytes = rawAsset?.checksum == null ? globalThis.WaffleZip?.stepBytes?.(actual) || null : null;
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
        const first = (primary ? def.model3d : null) || fp.model3d || extra?.model3d;
        for (const m3 of WafflePartBody.altiumModels(WafflePartBody.modelsOf(null, first, first, fp), report)) {
          const resolved = AR.resolveStepModel(m3, project);
          const m3Ref = (def.id || pattern) + "/3D body " + (m3.file || "");
          if (resolved?.key && !resolved.corrupt) {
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
          } else {
            counts.skippedBodies3d++;
            const reason = resolved?.corrupt ? "STEP model payload was corrupt." : "STEP model payload was unavailable.";
            onFeature?.("3D body", "dropped", m3Ref, reason);
            report(WafflePartBody.omitted(m3, "A footprint's", resolved?.corrupt));
          }
        }
      }

      const heightVal = Number(fp.height) || (primary ? Number(def.height) : 0) || Number(extra?.height) || 0;
      const said = clean(fp.description || def.description || ""), description = fullName === pattern ? said : AR.nameFirst(fullName, said);
      const paramStr = AR.pcbRecord([
        ["PATTERN", pattern],
        ...(heightVal > 0 ? [["HEIGHT", mil(heightVal)]] : []),
        ["DESCRIPTION", description]
      ], report);
      fpStreams.push([key + "/Header", u32Bytes(primitives.length)]);
      fpStreams.push([key + "/Parameters", textBlock(paramStr)]);
      fpStreams.push([key + "/WideStrings", wideStrings.length ? textBlock(record(wideStrings, report)) : textBlock("|")]);
      fpStreams.push([key + "/Data", concatBytes([shortStringBlock(pattern), ...primitives])]);
      tocLines.push("Name=" + clean(pattern) + "|Pad Count=" + fpEmittedPads + "|Height=" + n4(heightVal / MIL) + "|Description=" + description);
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

  return Object.freeze({exportSchLib, exportPcbLib, footprintNames, zlibCompress});
})();
