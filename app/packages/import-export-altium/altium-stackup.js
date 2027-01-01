"use strict";
if (!globalThis.WaffleStackupMaterials && typeof require === "function") require("../pcb-stackup/stackup-materials.js");
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Altium V8 layer stack parser, for a standalone .stackup file (parse) and the Board6 record of a
// rigid-flex PcbDoc, which holds the same keys (board).
// Reads pipe-delimited Layer Stack Manager files (|KEY=VALUE|), maps Altium V8
// layers (V9 rows where a PcbDoc has them), dielectrics, drill pairs (VIASPAN_V8), impedance profiles
// (IMPEDANCEPROFILE_V8 + TRACEIMPEDANCE_V8), and rigid-flex substacks into
// WaffleStackup records, preserving Altium profile GUIDs and building
// `ruleLayers` for Altium per-layer rules (MIDLAYER1_MAXWIDTH, etc.).
globalThis.WaffleAltiumStackup = (() => {
  const OZ = 0.035;
  const GRAMS_PER_OZ = 28.349523125;
  const TO_MM = {mm: 1, mil: 0.0254, mils: 0.0254, in: 25.4, inch: 25.4, inches: 25.4, um: 0.001, "\u00b5m": 0.001, "\u03bcm": 0.001, oz: OZ};
  const PROFILE_TYPES_V8 = {"0": "single", "1": "diff", "2": "cpw", "3": "cpw-diff"};
  const round = (v, digits = 6) => Number(v.toFixed(digits)) + 0;
  const isCopperType = t => t === "Signal" || t === "Plane";
  const keyAt = (i, n) => i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i;

  // Known Altium V8 LAYER_V8_<n>TYPEID GUIDs (uppercase).
  const TYPE_GUIDS = {
    "{C7EF040E-8D00-490B-B00C-A7E7823FF174}": {type: "Overlay"},
    "{7B384237-13D8-4318-8BCB-ACCD8D9A51E7}": {type: "Solder Mask"},
    "{F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}": {type: "Signal"},
    "{F59FAB94-C5ED-467D-94CD-F60A323C5D5B}": {type: "Plane"},
    "{136C62EF-1FA6-4897-AE71-7E797B632B92}": {type: "Dielectric", dielectric: "Core"},
    "{1A79611A-039D-4D40-A204-53C26C50F8B5}": {type: "Dielectric", dielectric: "Prepreg"}
  };

  const DEFAULT_THICKNESS = {
    Signal: OZ, Plane: OZ, Dielectric: 0.2, "Solder Mask": 0.01016,
    Overlay: 0, "Surface Finish": 0.0001, Coverlay: 0.0125, Adhesive: 0.025, Stiffener: 0.2
  };
  const hasDk = t => WaffleStackupMaterials.hasDk(t);
  const hasDf = t => WaffleStackupMaterials.hasDf(t);

  function decodeInput(input) {
    if (typeof input === "string") return input.replace(/^\uFEFF/, "");
    let bytes = null;
    if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (!bytes) throw Error("Invalid Altium stackup input.");
    let text;
    if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
    else {
      try { text = new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
      catch { text = new TextDecoder("windows-1252").decode(bytes); }
    }
    return text.replace(/^\uFEFF/, "");
  }

  function parseFields(text) {
    const raw = Object.create(null);
    for (const part of text.split(/[|\r\n]+/)) {
      const s = part.trim();
      if (!s) continue;
      const eq = s.indexOf("=");
      if (eq <= 0) continue;
      const key = s.slice(0, eq).trim().toUpperCase();
      if (key === "__PROTO__" || key === "CONSTRUCTOR" || key === "PROTOTYPE") continue;
      raw[key] = s.slice(eq + 1).trim();
    }
    const fields = Object.create(null);
    for (const k of Object.keys(raw)) {
      if (k.startsWith("%UTF8%")) fields[k.slice(6)] = raw[k];
      else if (!(("%UTF8%" + k) in raw)) fields[k] = raw[k];
    }
    return fields;
  }

  // false while board() reads for an import from before doc.sourceDetailVersion, whose Altium copy must find what it holds.
  let detailed = true;
  const decimalComma = s => detailed ? String(s).trim().replace(/^([+-]?\d*),(\d)/, "$1.$2") : String(s).trim();

  function parseLengthMm(text) {
    if (text == null || text === "") return null;
    const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|inch(?:es)?|in|um|\u00b5m|\u03bcm|oz)?\s*$/i.exec(decimalComma(text));
    if (!m || !detailed && /^(?:mils|inches)$/i.test(m[2] || "")) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) return null;
    const factor = m[2] ? TO_MM[m[2].toLowerCase()] : 1;
    if (!factor) return null;
    return round(val * factor, 6);
  }

  function parseCopperWeightMm(text) {
    const direct = parseLengthMm(text);
    if (direct != null || !detailed) return direct;
    if (text == null || text === "") return null;
    const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(?:g|gm|grams?)\s*$/i.exec(decimalComma(text));
    if (!m) return null;
    const val = Number(m[1]);
    return Number.isFinite(val) && val >= 0 ? round(val / GRAMS_PER_OZ * OZ, 6) : null;
  }

  function parseMaskColor(text) {
    if (text == null || text === "") return null;
    const m = /^#(?:[0-9a-f]{2})?([0-9a-f]{6})$/i.exec(String(text).trim());
    return m ? "#" + m[1].toLowerCase() : null;
  }

  function parseNumber(text, suffixRe) {
    if (text == null || text === "") return null;
    const cleaned = decimalComma(suffixRe ? String(text).replace(suffixRe, "") : text);
    const n = Number(cleaned);
    return cleaned !== "" && Number.isFinite(n) ? n : null;
  }

  function parseBool(v) {
    return /^(?:true|t|1)$/i.test(String(v || "").trim());
  }

  function copperIndex(key) {
    if (key === "Top") return 0;
    if (key === "Bottom") return 127;
    const m = /^Inner ([1-9]\d?|1[01]\d|12[0-6])$/.exec(key || "");
    return m ? Number(m[1]) : -1;
  }

  // Maps Altium LAYERID to logical Waffle copper key ("Top", "Bottom", "Inner k") or null for planes/non-copper.
  function logicalCopperKey(layerId) {
    if (!Number.isInteger(layerId)) return null;
    if (layerId === 0x01000001 || layerId === 1) return "Top";
    if (layerId === 0x0100ffff || layerId === 32) return "Bottom";
    if (layerId >= 0x01000002 && layerId <= 0x0100001f) return "Inner " + (layerId - 0x01000001);
    if (layerId >= 2 && layerId <= 31) return "Inner " + (layerId - 1);
    return null;
  }

  function isNonStackupLayer(raw) {
    const typeId = (raw.TYPEID || "").toUpperCase();
    if (typeId && Object.hasOwn(TYPE_GUIDS, typeId)) return false;
    // Preserve records that carry physical stackup thickness or dielectric classification.
    if (raw.COPTHICK != null || raw.DIELHEIGHT != null || raw.DIELTYPE != null) return false;
    const lid = Number(raw.LAYERID);
    if (Number.isInteger(lid)) {
      // Mechanical layers (0x0102xxxx), Paste/Drill/KeepOut/MultiLayer/System (0x0103xxxx), and legacy IDs.
      if (lid >= 0x01020000 && lid <= 0x0102ffff) return true;
      if (lid === 0x01030008 || lid === 0x01030009 || (lid >= 0x0103000c && lid <= 0x0103ffff)) return true;
      if (lid === 35 || lid === 36 || (lid >= 55 && lid <= 82)) return true;
    }
    const name = (raw.NAME || "").trim();
    return /^(?:top|bottom)\s*paste$/i.test(name) ||
      /^mechanical\s*\d*$/i.test(name) ||
      /^keep[\s-]*out(?:\s*layer)?$/i.test(name) ||
      /^drill\s*(?:guide|drawing)$/i.test(name) ||
      /^multi[\s-]*layer$/i.test(name);
  }

  // DIELTYPE 4 is a flexible film. The rigid-flex board named at board() uses it for the coverlays and for the
  // polyimide between its copper layers alike, so its place in the stack (`between` copper) tells them apart.
  function mapLayerType(layer, warnings, between = false) {
    if (parseBool(layer.ISSTIFFENER)) return {type: "Stiffener"};
    const name = layer.NAME || "";
    const dielType = layer.DIELTYPE;
    const typeId = (layer.TYPEID || "").toUpperCase();
    if (typeId && Object.hasOwn(TYPE_GUIDS, typeId)) {
      const mapped = TYPE_GUIDS[typeId];
      if (detailed && mapped.type === "Dielectric") {
        if (/adhesive/i.test(name) || dielType === "5") return {type: "Adhesive"};
        if (/coverlay/i.test(name)) return {type: "Coverlay"};
      }
      return {...mapped};
    }

    const mat = layer.$LSM$MATERIAL || layer.DIELMATERIAL || "";
    const lid = Number(layer.LAYERID);

    if (lid === 0x01030006 || lid === 0x01030007) return {type: "Overlay"};
    if (between && dielType === "4") return {type: "Dielectric", dielectric: "Core"};
    if (/coverlay/i.test(name) || dielType === "4") return {type: "Coverlay"};
    if (/adhesive/i.test(name) || dielType === "5") return {type: "Adhesive"};
    if (/stiffener/i.test(name) || dielType === "6") return {type: "Stiffener"};
    if (/surface\s*finish|\b(?:enig|immersion\s*(?:gold|silver|tin)|hasl|osp)\b/i.test(name)) return {type: "Surface Finish"};
    if (/solder\s*(?:mask|resist)|\b(?:top|bottom)\s*solder\b/i.test(name) || dielType === "3" || lid === 0x0103000a || lid === 0x0103000b) return {type: "Solder Mask"};
    if (/overlay|silkscreen|\bsilk\b/i.test(name)) return {type: "Overlay"};
    if ((lid >= 0x01010001 && lid <= 0x0101ffff) || (lid >= 39 && lid <= 54)) return {type: "Plane"};
    if ((lid >= 0x01000001 && lid <= 0x0100ffff) || (lid >= 1 && lid <= 32)) return {type: "Signal"};
    if (dielType === "2" || (layer.COPTHICK == null && /pre-?preg/i.test(mat + " " + name))) return {type: "Dielectric", dielectric: "Prepreg"};
    if (dielType === "1" || (lid >= 0x01040000 && lid <= 0x0104ffff) || (parseLengthMm(layer.DIELHEIGHT) ?? 0) > 0 || layer.DIELCONST != null) {
      return {type: "Dielectric", dielectric: "Core"};
    }
    if (/\bplane\b/i.test(name)) return {type: "Plane"};
    if (layer.COPTHICK != null || layer.COMPONENTPLACEMENT != null) return {type: "Signal"};

    warnings.push("Unrecognised Altium layer type for \"" + (name || "Layer") + "\"; treated as Core dielectric.");
    return {type: "Dielectric", dielectric: "Core"};
  }

  function buildLayerRecord(raw, warnings, nameOverride, between) {
    const mapped = mapLayerType(raw, warnings, between);
    const type = mapped.type;
    const name = String(nameOverride || raw.NAME || type).trim().slice(0, 80) || type;
    const matRaw = raw.$LSM$MATERIAL ?? raw.DIELMATERIAL ?? "";
    const material = (matRaw ? String(matRaw).trim() : isCopperType(type) ? "Copper" : type === "Solder Mask" ? "Solder Resist" : "").slice(0, 80);

    let thickness = parseLengthMm(raw.$LSM$THICKNESS) ?? parseLengthMm(raw.COPTHICK) ?? parseLengthMm(raw.DIELHEIGHT);
    if (thickness == null && isCopperType(type) && raw.$LSM$WEIGHT) thickness = parseCopperWeightMm(raw.$LSM$WEIGHT);
    if (thickness == null || (thickness <= 0 && (isCopperType(type) || type === "Dielectric" || type === "Coverlay" || type === "Adhesive" || type === "Stiffener"))) {
      const def = DEFAULT_THICKNESS[type] ?? 0.1;
      if (thickness != null || type !== "Overlay") {
        if (type !== "Overlay" && type !== "Surface Finish") warnings.push(name + ": missing thickness; using " + def + " mm.");
      }
      thickness = def;
    }

    const out = {type, name, material, thickness: round(thickness, 6)};
    if (type === "Dielectric") out.dielectric = mapped.dielectric || "Core";
    if (type === "Solder Mask" && detailed) {
      const col = parseMaskColor(raw["$LSM$MATERIAL.COLOR"] ?? raw.$LSM$COLOR);
      if (col) out.color = col;
    }

    if (hasDk(type)) {
      const dk = parseNumber(raw.$LSM$DIELECTRICCONSTANT ?? raw.DIELCONST);
      if (dk != null && dk >= 1 && dk <= 20) out.dk = dk;
    }
    if (hasDf(type)) {
      const df = parseNumber(raw.$LSM$LOSSTANGENT);
      if (df != null && df >= 0 && df <= 1) out.df = df;
      const freqRaw = raw.$LSM$FREQUENCY ?? raw.$LSM$DKFREQUENCY ?? (detailed ? raw["$LSM$MATERIAL.FREQUENCY"] : null);
      if (freqRaw != null && freqRaw !== "") {
        const fm = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(ghz|mhz|khz|hz)?\s*$/i.exec(decimalComma(freqRaw));
        if (fm) {
          const mul = fm[2] ? ({ghz:1, mhz:1e-3, khz:1e-6, hz:1e-9}[fm[2].toLowerCase()] || 1) : 1;
          const fg = Number(fm[1]) * mul;
          if (Number.isFinite(fg) && fg > 0 && fg <= 1000) out.dkFreq = round(fg, 4);
        }
      }
    }
    if (type === "Dielectric") {
      const glass = (raw.$LSM$GLASSSTYLE ?? raw.$LSM$CONSTRUCTION ?? "").trim();
      if (glass) out.glassStyle = glass.slice(0, 32);
      const rc = parseNumber(raw.$LSM$RESINCONTENT, /%$/);
      if (rc != null && rc >= 10 && rc <= 95) out.resinPct = round(rc, 2);
    }
    if (type === "Plane" && detailed) {
      const pb = parseLengthMm(raw.PULLBACKDISTANCE ?? raw.$LSM$PULLBACKDISTANCE);
      if (pb != null && pb >= 0 && pb < 100) out.pullback = pb;
    }
    if (isCopperType(type)) {
      const foil = String(raw.$LSM$PROCESS || "").trim();
      if (foil && detailed) out.foil = foil.slice(0, 32);
      const hrRaw = raw.$LSM$HURAYRADIUS ?? raw.$LSM$SNOWBALLRADIUS;
      const hrMm = hrRaw != null ? parseLengthMm(hrRaw) : null;
      const rqRaw = raw.$LSM$ROUGHNESS ?? raw.$LSM$ROUGHNESSFACTOR ?? raw.COPPERROUGHNESS;
      const rqMm = rqRaw != null ? parseLengthMm(rqRaw) : null;
      const modelRaw = String(raw.$LSM$ROUGHNESSMODEL || "").toLowerCase();
      const model = /huray/.test(modelRaw) ? "huray" : /groisse/.test(modelRaw) ? "groisse" : "hammerstad";
      if (model === "huray") {
        const rqUm = rqMm != null ? round(rqMm * 1000, 4) : (hrMm == null ? 1 : null);
        const hrUm = hrMm != null ? round(hrMm * 1000, 4) : (rqUm != null ? round(rqUm * 0.5, 4) : 0.5);
        out.roughness = {model:"huray", ...(rqUm != null ? {rq:rqUm} : {}), hurayRadius:hrUm, hurayN:14, hurayAhex:9.4};
      } else if (rqMm != null && (rqMm > 0 || (rqMm === 0 && rqRaw != null && rqRaw !== ""))) {
        out.roughness = {model, rq:round(rqMm * 1000, 4)};
      } else if (model === "groisse") {
        out.roughness = {model, rq:1};
      }
    }
    return out;
  }

  function collectIndexed(fields, prefixRe) {
    const map = new Map();
    for (const [k, v] of Object.entries(fields)) {
      const m = prefixRe.exec(k);
      if (!m) continue;
      const idx = Number(m[1]), prop = m[2];
      let rec = map.get(idx);
      if (!rec) map.set(idx, rec = Object.create(null));
      rec[prop] = v;
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }

  // The layer records of a file. A PcbDoc of a newer Altium holds them twice: V9 rows with every layer and its
  // ISSTIFFENER flag, and V8 rows for older versions, which leave out copper without thickness.
  function layerRows(fields) {
    const v9 = collectIndexed(fields, /^V9_STACK_LAYER(\d+)(_.+)$/);
    if (!v9.length) return collectIndexed(fields, /^LAYER_V8_(\d+)(.+)$/);
    return v9.map(raw => Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.startsWith("_{") ? k : k.slice(1), v])));
  }
  // Is the layer part of substack `id` (upper case)? A PcbDoc lists every layer under every substack and sets
  // CONTEXT=1 where the substack leaves it out: "No Stiffener" has 1 on both stiffeners and 0 on all else.
  const contextOf = (raw, id) => String(raw["_" + id + "CONTEXT"] ?? "").trim();
  const isMember = (raw, id) => contextOf(raw, id) !== "1" && Object.keys(raw).some(k => k.startsWith("_" + id));

  function parseV8BackdrillPairs(fields, layerGuidToKey, copperKeys, warnings) {
    const bdMap = new Map();
    for (const [k, v] of Object.entries(fields)) {
      const m = /^DRILLPAIR_V8_(\{[^}]+\}|[^_]+)_(\d+)(.+)$/.exec(k) || /^DRILLPAIR_V8_(\d+)([A-Z$].*)$/.exec(k);
      if (!m) continue;
      const pairKey = m.length === 4 ? (m[1] + "_" + m[2]) : ("_" + m[1]);
      const prop = m.length === 4 ? m[3] : m[2];
      let rec = bdMap.get(pairKey);
      if (!rec) bdMap.set(pairKey, rec = Object.create(null));
      rec[prop] = v;
    }
    const backdrillPairs = [], seen = new Set();
    const add = (side, toLayer, rec) => {
      if (!toLayer || (side === "top" ? toLayer === "Top" : toLayer === "Bottom")) return;
      const id = side + "|" + toLayer;
      if (seen.has(id)) return;
      seen.add(id);
      const entry = {side, toLayer};
      const sm = parseLengthMm(rec.MAXSTUBLENGTH ?? rec.STUBMAX);
      if (sm != null && sm >= 0 && sm < 100) entry.stubMax = sm;
      const dia = parseLengthMm(rec.DIAMETER);
      if (dia != null && dia > 0 && dia < 100) entry.diameter = dia;
      backdrillPairs.push(entry);
    };
    for (const rec of bdMap.values()) {
      if (!parseBool(rec.BACKDRILL)) continue;
      const firstKey = layerGuidToKey.get((rec.FIRSTLAYERID || "").trim().toUpperCase());
      const lastKey = layerGuidToKey.get((rec.LASTLAYERID || "").trim().toUpperCase());
      if (!firstKey || !lastKey || firstKey === lastKey) {
        warnings?.push("Backdrill pair \"" + (rec.NAME || "Backdrill") + "\" references an unknown layer.");
        continue;
      }
      let side = null, toLayer = null;
      if (firstKey === "Top") { side = "top"; toLayer = lastKey; }
      else if (firstKey === "Bottom") { side = "bottom"; toLayer = lastKey; }
      else if (lastKey === "Top") { side = "top"; toLayer = firstKey; }
      else if (lastKey === "Bottom") { side = "bottom"; toLayer = firstKey; }
      else {
        warnings?.push("Backdrill pair \"" + (rec.NAME || "Backdrill") + "\" does not start on an outer copper layer.");
        continue;
      }
      add(side, toLayer, rec);
      if (parseBool(rec.SYMMETRIC) && copperKeys.length >= 2) {
        const idx = copperKeys.indexOf(toLayer);
        const mirrorLayer = idx >= 0 ? copperKeys[copperKeys.length - 1 - idx] : null;
        if (mirrorLayer) add(side === "bottom" ? "top" : "bottom", mirrorLayer, rec);
      }
    }
    return backdrillPairs;
  }

  function backdrillPairsFromBoard(fields) {
    if (!fields || !Object.keys(fields).some(k => k.startsWith("DRILLPAIR_V8_"))) return [];
    const cuRows = layerRows(fields).filter(l => !isNonStackupLayer(l) && isCopperType(mapLayerType(l, []).type));
    if (cuRows.length < 2) return [];
    const layerGuidToKey = new Map(), copperKeys = [];
    cuRows.forEach((raw, i) => {
      const k = keyAt(i, cuRows.length);
      copperKeys.push(k);
      const guid = (raw.ID || "").trim().toUpperCase();
      if (guid) layerGuidToKey.set(guid, k);
    });
    return parseV8BackdrillPairs(fields, layerGuidToKey, copperKeys, null);
  }

  const parse = input => read(parseFields(decodeInput(input)));
  // `used`: the upper-case IDs of the substacks to read. The others are left out, with the layers only they hold.
  function read(fields, used = null) {
    const hasV8 = fields.STACKUPVERSION != null || Object.keys(fields).some(k => k.startsWith("LAYER_V8_") || k.startsWith("LAYERMASTERSTACK_V8"));
    if (!hasV8) throw Error("No Altium V8 stackup records found in the file.");

    const warnings = [];
    const inUse = raw => !used || [...used].some(id => isMember(raw, id)) || !Object.keys(raw).some(k => k.startsWith("_{")) ||
      isCopperType(mapLayerType(raw, []).type);
    const rawLayers = layerRows(fields).filter(l => !isNonStackupLayer(l) && inUse(l));
    if (!rawLayers.length) throw Error("No layers found in the Altium stackup file.");

    const rawSubstacks = collectIndexed(fields, /^LAYERSUBSTACK_V8_(\d+)(.+)$/)
      .map((s, i) => ({
        index: i,
        id: (s.ID || ("substack-" + i)).trim(),
        idUpper: (s.ID || ("substack-" + i)).trim().toUpperCase(),
        name: (s.NAME || (i === 0 ? "Main" : "Substack " + (i + 1))).trim().slice(0, 80),
        isFlex: parseBool(s.ISFLEX)
      })).filter(s => !used || used.has(s.idUpper));

    // The main stack is the first substack with every copper layer, a rigid one before a flex one. When none has
    // them all (single-sided flex), the main stack is made of the layers of all substacks and each stays a substack.
    const copperRows = rawLayers.filter(l => isCopperType(mapLayerType(l, []).type)), listed = rawLayers.some(l => rawSubstacks.some(s => isMember(l, s.idUpper)));
    const whole = rawSubstacks.filter(s => !listed || copperRows.every(l => isMember(l, s.idUpper)));
    const mainSub = whole.find(s => !s.isFlex) || whole[0] || null;
    const extraSubs = rawSubstacks.filter(s => s !== mainSub);

    // The layer records of one stack, in order, with the names that stack gives them.
    const recordsOf = (raws, sub) => {
      const copper = raws.map(raw => isCopperType(mapLayerType(raw, []).type)), first = copper.indexOf(true), last = copper.lastIndexOf(true);
      return raws.map((raw, i) => {
        const layer = buildLayerRecord(raw, warnings, sub && raw["_" + sub.idUpper + "NAME"] || raw.NAME, i > first && i < last);
        // The dielectric of a rigid part runs on over the inner copper of the flex, and one-sided flex has its base
        // film under the copper. Outside the copper Waffle calls such a cover a coverlay.
        if (!sub?.isFlex || layer.type !== "Dielectric" || i > first && i < last) return layer;
        delete layer.dielectric;
        warnings.push(layer.name + " lies outside the copper of " + sub.name + " and is imported as coverlay.");
        return {...layer, type: "Coverlay"};
      });
    };

    // A layer no substack lists at all (a file without membership keys) belongs to the main stack.
    const mainRawLayers = !mainSub || !listed ? rawLayers : rawLayers.filter(l => isMember(l, mainSub.idUpper) || !Object.keys(l).some(k => k.startsWith("_{")));

    const mainLayers = recordsOf(mainRawLayers, mainSub);

    const copperLayers = mainLayers.filter(l => isCopperType(l.type));
    const copperCount = copperLayers.length;
    if (copperCount < 2) throw Error("Altium stackup needs at least two copper layers (found " + copperCount + ").");

    // Assign Waffle copper keys and build GUID -> physical key & ruleLayers maps.
    const layerGuidToKey = new Map();
    const ruleLayers = {};
    const mappedLogical = {};
    let cuIdx = 0;
    for (let i = 0; i < mainLayers.length; i++) {
      const layer = mainLayers[i];
      if (!isCopperType(layer.type)) continue;
      const raw = mainRawLayers[i];
      const physKey = keyAt(cuIdx++, copperCount);
      layer.key = physKey;
      const guid = (raw.ID || "").trim().toUpperCase();
      if (guid) layerGuidToKey.set(guid, physKey);

      const lid = Number(raw.LAYERID);
      const logicalKey = logicalCopperKey(lid);
      if (layer.type === "Plane" || (logicalKey && logicalKey !== physKey)) {
        ruleLayers[physKey] = null;
      }
      if (logicalKey && logicalKey !== physKey) {
        mappedLogical[logicalKey] = physKey;
      }
    }
    Object.assign(ruleLayers, mappedLogical);

    // Secondary substacks (rigid-flex).
    const substacks = [];
    const subIdToWaffleId = new Map();
    if (mainSub) subIdToWaffleId.set(mainSub.idUpper, "main");
    for (const sub of extraSubs) {
      const subMembers = rawLayers.filter(r => isMember(r, sub.idUpper));
      if (!subMembers.length) continue;
      const subLayers = [];
      let subCu = 0;
      const records = recordsOf(subMembers, sub);
      for (const [i, raw] of subMembers.entries()) {
        const rec = records[i];
        if (isCopperType(rec.type)) {
          const guid = (raw.ID || "").trim().toUpperCase();
          const key = layerGuidToKey.get(guid);
          if (!key) continue;
          const master = copperLayers.find(m => m.key === key);
          subLayers.push({type: master.type, name: master.name, material: master.material, thickness: master.thickness, key});
          subCu++;
        } else {
          subLayers.push(rec);
        }
      }
      if (!subCu) {
        warnings.push("Substack \"" + sub.name + "\" has no copper layers and was skipped.");
        continue;
      }
      const subIssues = globalThis.WaffleStackup?.problems?.(subLayers, 1);
      if (subIssues?.length) {
        warnings.push("Substack \"" + sub.name + "\" was skipped: " + subIssues[0]);
        continue;
      }
      const waffleId = sub.id.slice(0, 64) || ("substack-" + (substacks.length + 1));
      subIdToWaffleId.set(sub.idUpper, waffleId);
      substacks.push({id: waffleId, name: sub.name, flex: sub.isFlex, layers: subLayers});
    }

    // Parse VIASPAN_V8_<substackId>_<i>* into drillPairs (omitting redundant Top-Bottom through pair).
    const viaMap = new Map();
    for (const [k, v] of Object.entries(fields)) {
      const m = /^VIASPAN_V8_(\{[^}]+\}|[^_]+)_(\d+)(.+)$/.exec(k);
      if (!m) continue;
      const spanKey = m[1] + "_" + m[2];
      let rec = viaMap.get(spanKey);
      if (!rec) viaMap.set(spanKey, rec = Object.create(null));
      rec[m[3]] = v;
    }
    const drillPairs = [];
    const seenPairs = new Set();
    for (const span of viaMap.values()) {
      const fromKey = layerGuidToKey.get((span.FIRSTLAYERID || "").trim().toUpperCase());
      const toKey = layerGuidToKey.get((span.LASTLAYERID || "").trim().toUpperCase());
      if (!fromKey || !toKey || fromKey === toKey) continue;
      const [from, to] = copperIndex(fromKey) < copperIndex(toKey) ? [fromKey, toKey] : [toKey, fromKey];
      if (from === "Top" && to === "Bottom") continue;
      const id = from + "|" + to;
      if (!seenPairs.has(id)) {
        seenPairs.add(id);
        drillPairs.push({from, to});
      }
    }

    // Parse DRILLPAIR_V8_*BACKDRILL=True into backdrillPairs.
    const backdrillPairs = detailed ? parseV8BackdrillPairs(fields, layerGuidToKey, copperLayers.map(l => l.key), warnings) : [];

    // Parse IMPEDANCEPROFILE_V8_<i>* and TRACEIMPEDANCE_V8_<j>*.
    const rawProfiles = collectIndexed(fields, /^IMPEDANCEPROFILE_V8_(\d+)(.+)$/);
    const rawTraces = collectIndexed(fields, /^TRACEIMPEDANCE_V8_(\d+)(.+)$/);
    const profileByGuid = new Map();
    const impedanceProfiles = [];
    rawProfiles.forEach((rp, i) => {
      const rawId = (rp.ID || ("profile-" + (i + 1))).trim();
      const id = rawId.slice(0, 64);
      const name = (rp.NAME || ("Profile " + (i + 1))).trim().slice(0, 80);
      const rawType = String(rp.TYPE ?? "0").trim();
      const type = PROFILE_TYPES_V8[rawType] || "single";
      const isDiff = type === "diff" || type === "cpw-diff";
      const target = parseNumber(rp.IMPEDANCE, /ohm|\u03a9/gi);
      const tolerance = parseNumber(rp.TOLERANCE, /%/g);
      const profile = {
        id,
        name,
        type,
        target: target != null && target >= 1 && target <= 1000 ? target : (isDiff ? 100 : 50),
        tolerance: tolerance != null && tolerance >= 0 && tolerance <= 100 ? tolerance : 10,
        layers: {}
      };
      profileByGuid.set(rawId.toUpperCase(), profile);
      impedanceProfiles.push(profile);
    });

    for (const tr of rawTraces) {
      const profGuid = (tr.PROFILEID || "").trim().toUpperCase();
      const profile = profileByGuid.get(profGuid);
      if (!profile) continue;
      const layerKey = layerGuidToKey.get((tr.LAYERID || "").trim().toUpperCase());
      if (!layerKey) {
        warnings.push("Trace impedance entry for \"" + profile.name + "\" references an unknown layer.");
        continue;
      }
      const tlName = String(tr.TLTYPENAME || "");
      const rowDiff = parseBool(tr.DIFFERENTIAL);
      if (rowDiff) {
        if (profile.type === "single") profile.type = "diff";
        else if (profile.type === "cpw") profile.type = "cpw-diff";
      }
      const isCpw = /coplanar|cpw/i.test(tlName) || profile.type === "cpw" || profile.type === "cpw-diff";
      if (isCpw && !profile.type.startsWith("cpw")) {
        profile.type = profile.type === "diff" ? "cpw-diff" : "cpw";
      }
      if (!profile.stack && tr.SUBSTACKID) {
        const mappedSub = subIdToWaffleId.get(tr.SUBSTACKID.trim().toUpperCase());
        if (mappedSub && mappedSub !== "main") profile.stack = mappedSub;
      }
      const topRef = tr.TOPREFID ? (layerGuidToKey.get(tr.TOPREFID.trim().toUpperCase()) || null) : null;
      const botRef = tr.BOTREFID ? (layerGuidToKey.get(tr.BOTREFID.trim().toUpperCase()) || null) : null;
      const hasRef = !!(tr.TOPREFID || tr.BOTREFID);
      const width = parseLengthMm(tr.WIDTH);
      const gap = parseLengthMm(tr.GAP);
      const clearanceToPlane = parseLengthMm(tr.CLEARANCETOPLANE);
      const isDiff = rowDiff || profile.type === "diff" || profile.type === "cpw-diff";

      const rawEtch = parseNumber(tr.ETCH);
      const etch = rawEtch != null && rawEtch >= 0 && rawEtch <= 100 ? round(rawEtch, 4) : 0;
      const entry = {enabled: true, etch};
      if (hasRef) entry.reference = [topRef, botRef];
      if (width != null && width > 0) entry.width = width;
      if (isDiff && gap != null && gap > 0) entry.gap = gap;
      if (isCpw && clearanceToPlane != null && clearanceToPlane > 0) entry.ground = clearanceToPlane;
      profile.layers[layerKey] = entry;
    }

    const rawStackup = {
      version: 1,
      source: "Altium",
      layers: mainLayers,
      drillPairs
    };
    if (backdrillPairs.length) rawStackup.backdrillPairs = backdrillPairs;
    if (mainSub && (mainSub.name || mainSub.isFlex)) {
      rawStackup.main = {name: mainSub.name || "Main", flex: mainSub.isFlex};
    } else if (extraSubs.length) {
      rawStackup.main = {name: (fields.LAYERMASTERSTACK_V8NAME || "All layers").trim(), flex: extraSubs.every(s => s.isFlex)};
    }
    if (substacks.length) rawStackup.substacks = substacks;
    if (impedanceProfiles.length) rawStackup.impedanceProfiles = impedanceProfiles;

    const stackup = globalThis.WaffleStackup?.normalize ? globalThis.WaffleStackup.normalize(rawStackup) : rawStackup;
    const totalThicknessMm = round(stackup.layers.filter(l => l.type !== "Stiffener").reduce((s, l) => s + (Number(l.thickness) || 0), 0), 6);
    const masterName = (fields.LAYERMASTERSTACK_V8NAME || mainSub?.name || "Altium Stackup").trim();
    const summary = {
      name: masterName,
      copperCount,
      layerCount: stackup.layers.length,
      totalThicknessMm,
      drillPairCount: stackup.drillPairs.length,
      profileCount: (stackup.impedanceProfiles || []).length,
      substackCount: 1 + (stackup.substacks || []).length
    };
    const guidToKeyObj = Object.create(null);
    for (const [g, k] of layerGuidToKey) guidToKeyObj[g] = k;

    return {stackup, ruleLayers, layerGuidToKey: guidToKeyObj, substackIds: Object.fromEntries(subIdToWaffleId), summary, warnings: [...new Set(warnings)]};
  }

  // The rigid-flex build of a PcbDoc: `fields` is its Board6 record, `rows` its board region records as
  // {p: properties, points: outline in mm or null, holes: their count, why: the reason for no outline},
  // `legacy` the stack read from the older LAYER<id> fields, whose copper keys the board's objects use, and
  // `outline` the board's. detail: see `detailed`. Returns null for a board without rigid-flex data, else {stackup, notes}; stackup is
  // null when the legacy stack has to stay.
  // What the field meanings rest on:
  // - Substacks, their layers, CONTEXT and the region's LAYERSTACKID: every Altium board in the local test corpus,
  //   and the thickness of each substack of nine public flex boards.
  // - ISFLEX, several regions and BENDINGLINE<n>=angle;radius;fold index;x1;y1;x2;y2 (degrees, then 1/10000 mil,
  //   with the ends measured from the lower left corner of the region's extent): public rigid-flex boards such as
  //   djb_v2_flex.PcbDoc of OpenSpeechPlatform (BSD-2-Clause), where all bend ends land on the region's edges.
  // - Radius, angle sign and fold index: Altium's public "Defining bending lines" page. The radius runs from the
  //   bent surface to the bend's centre. The page does not say towards which side a positive angle folds. Fold
  //   index 0 is a bend nobody gave an index.
  function board(fields, rows, legacy, outline, detail = true) {
    detailed = detail;
    try { return rigidFlex(fields, rows, legacy, outline); } finally { detailed = true; }
  }
  function rigidFlex(fields, rows, legacy, outline) {
    const mm = globalThis.WaffleAltiumRecords.tickMM, id = v => String(v ?? "").trim().toUpperCase(), quoted = v => "\"" + String(v ?? "").slice(0, 80) + "\"";
    const subs = collectIndexed(fields, /^LAYERSUBSTACK_V8_(\d+)(.+)$/), named = new Set(rows.map(r => id(r.p.LAYERSTACKID)).filter(Boolean));
    const members = named.size ? subs.filter(s => named.has(id(s.ID))) : subs, unused = subs.filter(s => !members.includes(s));
    const bendLines = rows.reduce((n, r) => n + (Number(r.p.BENDINGLINECOUNT) || 0), 0);
    if (!bendLines && !members.some(s => parseBool(s.ISFLEX)) && !(named.size && members.length > 1)) return null;
    const fail = why => ({stackup: null, notes: ["The rigid-flex stack was not imported (" + why + "). The board keeps one stack for its whole area; the file holds " +
      members.length + (members.length === 1 ? " substack: " : " substacks: ") + members.map(s => quoted(s.NAME)).join(", ") + ", " + rows.length + (rows.length === 1 ? " board region and " : " board regions and ") +
      bendLines + (bendLines === 1 ? " bending line." : " bending lines.")]});
    if (!legacy) return fail("the board's own layer list could not be read");
    let parsed;
    try { parsed = read(fields, new Set(members.map(s => id(s.ID)))); } catch (error) { return fail(error.message.replace(/\.$/, "")); }
    const isKeyed = l => !!l.key, old = legacy.layers.filter(isKeyed), copper = parsed.stackup.layers.filter(isKeyed);
    if (old.length !== copper.length || old.some((l, i) => l.type !== copper[i].type)) return fail("its copper layers differ from the board's own layer list");

    const notes = [...parsed.warnings], unread = [], regions = [], bends = [];
    rows.forEach((row, i) => {
      const {p} = row, name = String(p.NAME || "").trim().slice(0, 80) || "Region " + (i + 1), stack = parsed.substackIds[id(p.LAYERSTACKID)];
      const points = row.points || (rows.length === 1 && outline?.length >= 3 ? outline : null);
      const keys = Object.keys(p).filter(k => /^BENDINGLINE\d+$/.test(k)).sort((a, b) => a.slice(11) - b.slice(11));
      const missing = (Number(p.BENDINGLINECOUNT) || 0) - keys.length;
      if (missing > 0) unread.push(missing + (missing === 1 ? " bending line" : " bending lines") + " of region " + name + " that the record counts but does not hold");
      if (!points) {
        unread.push("board region " + name + (keys.length ? " and its " + keys.length + (keys.length === 1 ? " bending line" : " bending lines") : "") + " (no readable outline: " + row.why.replace(/\.$/, "") + ")");
        return;
      }
      if (row.holes) unread.push(row.holes + (row.holes === 1 ? " hole" : " holes") + " in board region " + name);
      if (!stack) unread.push("the substack " + quoted(p.LAYERSTACKID) + " of board region " + name + ", which takes the main stack");
      regions.push({id: "region-" + (i + 1), name, stack: stack || "main", fixed: parseBool(p.LOCKED3D), points});
      const xs = points.map(q => q[0]), ys = points.map(q => q[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const onRegion = ([x, y]) => x >= x0 - .1 && x <= x1 + .1 && y >= y0 - .1 && y <= y1 + .1;
      for (const key of keys) {
        const parts = p[key].split(";");
        const bendNum = v => { const s = decimalComma(v); return s ? Number(s) : NaN; };
        const bendLen = v => detailed && /(?:mm|mils?|inch(?:es)?|in|um|\u00b5m|\u03bcm|oz)\s*$/i.test(v) ? (parseLengthMm(v) ?? NaN) : mm(bendNum(v));
        const angle = bendNum(parts[0] ?? ""), fold = bendNum(parts[2] ?? "");
        const radius = round(bendLen(parts[1] ?? ""), 4);
        const at = (x, y) => [round(x0 + bendLen(x)), round(y1 - bendLen(y))], a = at(parts[3] ?? "", parts[4] ?? ""), b = at(parts[5] ?? "", parts[6] ?? "");
        if (parts.length !== 7 || !(Math.abs(angle) <= 180) || !(radius > 0 && radius <= 1000) || !onRegion(a) || !onRegion(b) || Math.hypot(a[0] - b[0], a[1] - b[1]) < .01) {
          unread.push("a bending line of region " + name + " (" + key + "=" + String(p[key]).slice(0, 80) + ")");
          continue;
        }
        if (!(Number.isInteger(fold) && fold >= 0 && fold <= 99)) unread.push("the fold index of " + key + " of region " + name + " (" + parts[2].trim().slice(0, 20) + ")");
        const n = bends.length + 1;
        bends.push({id: "bend-" + n, name: "Bend " + n, a, b, angle, radius, width: 0, dynamic: false, ...(fold > 0 ? {order: fold} : {})});
      }
    });
    // One region on the main stack is what a board without regions already means.
    if (rows.length === 1 && regions[0]?.stack === "main") regions.pop();
    const plane = new Map(old.map(l => [l.key, l]));
    let stackup;
    try {
      stackup = globalThis.WaffleStackup.normalize({...legacy, main: parsed.stackup.main, substacks: parsed.stackup.substacks, regions, bends,
        ...(detailed && parsed.stackup.drillPairs?.length && !legacy.drillPairs?.length ? {drillPairs: parsed.stackup.drillPairs} : {}),
        ...(parsed.stackup.backdrillPairs?.length && !legacy.backdrillPairs?.length ? {backdrillPairs: parsed.stackup.backdrillPairs} : {}),
        layers: parsed.stackup.layers.map(l => {
          if (!l.key) return l;
          const oldL = plane.get(l.key), pb = oldL?.pullback ?? l.pullback;
          return {...l, ...(oldL?.planeNet != null || !detailed ? {planeNet: oldL.planeNet} : {}), ...(pb != null || !detailed ? {pullback: pb} : {})};
        })});
    } catch (error) { return fail(error.message.replace(/\.$/, "")); }
    const rowsOf = layerRows(fields).filter(l => !isNonStackupLayer(l)), quotedNames = list => list.map(l => quoted(l.NAME)).join(", ");
    const context = rowsOf.filter(l => members.some(s => !["", "0", "1"].includes(contextOf(l, id(s.ID)))));
    if (context.length) unread.push("the CONTEXT setting of " + quotedNames(context) + ", whose meaning is not known");
    const idle = rowsOf.filter(l => Object.keys(l).some(k => k.startsWith("_{")) && !subs.some(s => isMember(l, id(s.ID))) && (l.DIELHEIGHT != null || l.COPTHICK != null));
    if (idle.length) unread.push((idle.length === 1 ? "the layer " : "the layers ") + quotedNames(idle) + ", which no substack uses");
    if (unused.length) unread.push(unused.length + (unused.length === 1 ? " substack" : " substacks") + " no board region uses");
    notes.unshift("Rigid-flex data imported: " + globalThis.WaffleFlexTransfer.summary(stackup) + "." +
      (bends.length ? " Check the side each bend folds to: Altium's documentation does not say which side a positive angle means." : ""));
    if (unread.length) notes.push("Rigid-flex data not imported: " + unread.join("; ") + ".");
    return {stackup, notes};
  }

  // In mm: how far two chordings of one arc lie apart (0.5 mil theirs, .005 ours), corners of one place in the file (four
  // times that next to a ring, where they are about to move), the same point after that, and how far a corner can move
  // along its line.
  const NEAR = .03, CORNER = 5e-3, SAME = 1e-3, REACH = 1;
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]), next = (list, i) => list[(i + 1) % list.length];
  const areaOf = ring => Math.abs(ring.reduce((sum, a, i) => sum + a[0] * next(ring, i)[1] - next(ring, i)[0] * a[1], 0) / 2);
  const lengthOf = ring => ring.reduce((sum, p, i) => sum + dist(p, next(ring, i)), 0);
  // How far along the unit vector d from p the line meets the segment ab, or null.
  const hit = (p, d, a, b) => {
    const e = [b[0] - a[0], b[1] - a[1]], w = [a[0] - p[0], a[1] - p[1]], det = d[0] * e[1] - d[1] * e[0], u = (w[0] * d[1] - w[1] * d[0]) / det;
    return Math.abs(det) > 1e-9 && u > -1e-9 && u < 1 + 1e-9 ? (w[0] * e[1] - w[1] * e[0]) / det : null;
  };
  // The outline and the cutouts of a board, and how points and lines lie to them.
  function boardRings(outline, cutouts) {
    const foot = globalThis.WaffleGeometry.projectPointOnSegment;
    const extent = globalThis.Waffle.bounds(outline), size = Math.max(1, (extent[2] - extent[0]) / 64, (extent[3] - extent[1]) / 64);
    const index = () => {
      const grid = globalThis.WaffleGeometry.boxGrid(size), items = [];
      return {add(item, a, b) {grid.insert(items.push(item) - 1, Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]));},
        near(a, b, by, visit) {grid.query(Math.min(a[0], b[0]) - by, Math.min(a[1], b[1]) - by, Math.max(a[0], b[0]) + by, Math.max(a[1], b[1]) + by, id => {visit(items[id]);});}};
    };
    // The outline and the cutouts, each with the distance along it to every vertex.
    const edges = index();
    const rings = [outline, ...cutouts].map((points, k) => {
      const at = [0];
      points.forEach((a, i) => {const b = next(points, i); edges.add({k, i, a, b}, a, b); at.push(at[i] + dist(a, b));});
      return {points, at, length: at.at(-1)};
    });
    // The rings a point is on: ring -> {d: distance, p: the place, s: how far along}.
    const place = q => {
      const found = new Map();
      edges.near(q, q, NEAR, ({k, i, a, b}) => {
        const on = foot(q, a, b), d = dist(on, q);
        if (d > NEAR || found.get(k)?.d <= d) return;
        const p = dist(on, a) < SAME ? a : dist(on, b) < SAME ? b : on;
        found.set(k, {d, p, s: rings[k].at[i] + dist(a, p)});
      });
      return found;
    };
    const turn = (k, from, to) => {const L = rings[k].length, d = ((to - from) % L + L) % L; return d > L / 2 ? d - L : d;};
    return {rings, edges, place, turn, index};
  }
  // A bend line ends on the edge of its region.
  function endBends(stackup) {
    for (const bend of stackup.bends || []) for (const [end, other] of [["a", "b"], ["b", "a"]]) {
      const p = bend[end], q = bend[other], l = dist(p, q), d = [(p[0] - q[0]) / l, (p[1] - q[1]) / l];
      let best = null;
      for (const g of stackup.regions) g.points.forEach((a, i) => {
        const t = hit(p, d, a, next(g.points, i));
        if (t != null && Math.abs(t) < 2 * NEAR && !(Math.abs(t) >= Math.abs(best ?? Infinity))) best = t;
      });
      if (best) bend[end] = [p[0] + d[0] * best, p[1] + d[1] * best];
    }
  }

  // Altium keeps each board region as a polygon of its own: its chords along an arc of the board edge are not ours,
  // neighbours overlap by a few ticks, and a cutout belongs to no region. The regions of a board here are cut from
  // its outline, cutouts included, and share their edges exactly (rigid-flex.js coverage). So every region is drawn
  // again. First the corners and edges of neighbours become the same ones. Then a stretch along the outline or a cutout
  // takes that ring's own points, and each corner where a split line ends on a ring moves there once, for all regions
  // that have it. A cutout goes to the region with the longest stretch of its edge among those that touch it in one
  // stretch (a region that touches it twice would close round its neighbours). Returns notes on what does not fit.
  function fitRegions(doc) {
    const stackup = doc.stackup, notes = [], outline = doc.outline, geometry = globalThis.WaffleGeometry, foot = geometry.projectPointOnSegment;
    if (!stackup?.regions?.length || !(outline?.length >= 3)) return notes;
    const real = stackup.regions.filter(g => areaOf(g.points) > NEAR * lengthOf(g.points) / 2);
    if (real.length < stackup.regions.length) notes.push("Board regions without area left out: " + (stackup.regions.length - real.length) + ".");
    stackup.regions = real;
    if (!real.length) {delete stackup.regions; return notes;}

    const flat = globalThis.WaffleBoardShape?.flattenContour;
    const {rings, edges, place, turn, index} = boardRings(outline, flat ? (doc.boardShape?.cutouts || []).map(c => flat(c)) : []);
    const nodes = index();
    // The one point for all corners that lie together.
    const node = (p, by) => {
      let best = null;
      nodes.near(p, p, by, q => {if (dist(p, q) < by && (!best || dist(p, q) < dist(p, best))) best = q;});
      if (!best) nodes.add(best = [...p], p, p);
      return best;
    };
    // A corner of one ring on an edge of another becomes a corner of both.
    const share = (lists, by) => {
      const corners = index();
      for (const p of new Set(lists.flat())) corners.add(p, p, p);
      return lists.map(points => points.flatMap((a, i) => {
        const b = next(points, i), on = [];
        corners.near(a, b, by, q => {if (dist(q, a) > by && dist(q, b) > by && dist(q, foot(q, a, b)) < by) on.push(q);});
        return [a, ...on.sort((p, q) => dist(p, a) - dist(q, a))];
      }));
    };

    // Where the line ab passes over a ring: a split line can leave the board for a moment at an arc.
    const crossings = (a, b) => {
      const at = [], l = dist(a, b), d = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
      edges.near(a, b, 0, e => {const t = hit(a, d, e.a, e.b); if (t > SAME && l - t > SAME) at.push(t);});
      return at.sort((s, t) => s - t).map(t => node([a[0] + d[0] * t, a[1] + d[1] * t], SAME)).filter((p, i, all) => p !== a && p !== b && p !== all[i - 1]);
    };
    // Where the split line from q through p meets ring k, as points from the line to the ring. The nearest point on the
    // ring would tilt the line. An arc that only comes near the line is joined to it at the next corner.
    const meeting = (q, p, k) => {
      const l = dist(p, q), d = [(p[0] - q[0]) / l, (p[1] - q[1]) / l], at = t => [p[0] + d[0] * t, p[1] + d[1] * t];
      let best = null, close = null;
      edges.near(p, p, REACH, ({k: ring, a, b}) => {
        if (ring !== k) return;
        const t = hit(p, d, a, b), w = [a[0] - p[0], a[1] - p[1]], s = w[0] * d[0] + w[1] * d[1], off = Math.abs(w[0] * d[1] - w[1] * d[0]);
        if (t != null && t > -l && Math.abs(t) <= Math.min(REACH, Math.abs(best ?? REACH))) best = t;
        if (off < NEAR && s > -l && Math.abs(s) <= Math.min(REACH, Math.abs(close?.s ?? REACH))) close = {s, a};
      });
      return best != null ? [place(at(best)).get(k).p] : close && [at(close.s), close.a];
    };

    // The regions with common corners, and for each of their edges the ring it lies on, or -1 for a split line.
    const shared = share(real.map(g => g.points.map(p => node(p, place(p).size ? 4 * CORNER : CORNER)).filter((p, i, all) => p !== all[(i || all.length) - 1])), CORNER)
      .map(points => points.flatMap((a, i) => [a, ...crossings(a, next(points, i))]));
    const spots = new Map(shared.flat().map(p => [p, place(p)]));
    const sides = shared.map(points => {
      const ways = points.map((a, i) => {
        const b = next(points, i), way = new Map();
        // An edge is on a ring that runs with it, not on one that only passes its ends and its middle.
        for (const [k, {s}] of place([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2])) if (spots.get(a).has(k) && spots.get(b).has(k)) {
          const to = turn(k, spots.get(a).get(k).s, s), back = turn(k, s, spots.get(b).get(k).s);
          if (Math.abs(to) + Math.abs(back) < 1.01 * dist(a, b) + 4 * NEAR) way.set(k, to + back);
        }
        return way;
      });
      let last = -1;
      const pick = way => last = way.has(last) ? last : way.size ? Math.min(...way.keys()) : -1;
      ways.forEach(pick);
      return ways.map(way => ({k: pick(way), travel: way.get(last)}));
    });
    // Where each corner goes: along the split line that ends there, else to the nearest ring.
    const moved = new Map();
    shared.forEach((points, r) => points.forEach((p, i) => {
      const n = points.length, before = sides[r][(i || n) - 1].k, after = sides[r][i].k;
      if (before < 0 !== after < 0 && !moved.has(p)) {
        const to = meeting(before < 0 ? points[(i || n) - 1] : next(points, i), p, Math.max(before, after));
        if (to) moved.set(p, to);
      }
    }));
    for (const [p, on] of spots) if (!moved.has(p)) moved.set(p, [[...on.values()].sort((a, b) => a.d - b.d)[0]?.p || p]);

    // A region as stretches along a ring {k, from, travel, a, b} and split lines {k: -1, points}.
    const drawn = shared.map((points, r) => {
      const n = points.length, side = sides[r], start = side.findIndex(({k}, i) => k !== side[(i || n) - 1].k), out = [];
      if (start < 0) return side[0].k < 0 ? [{k: -1, points: points.map(p => moved.get(p)[0])}] : [{k: side[0].k, whole: true}];
      for (let c = 0; c < n; c++) {
        const i = (start + c) % n, a = points[i], b = next(points, i), {k, travel} = side[i];
        if (!c || out.at(-1).k !== k) out.push(k < 0 ? {k, points: [moved.get(a)[0]]} : {k, travel: 0, first: a});
        const run = out.at(-1);
        if (k < 0) run.points.push(moved.get(b)[0]);
        else {run.travel += travel; run.last = b;}
      }
      for (const run of out) if (run.k >= 0) {
        const s = p => (place(moved.get(p).at(-1)).get(run.k) || spots.get(p).get(run.k)).s, s0 = spots.get(run.first).get(run.k).s, s1 = spots.get(run.last).get(run.k).s;
        run.from = s(run.first);
        run.travel += turn(run.k, s1, s(run.last)) - turn(run.k, s0, run.from);
        run.a = moved.get(run.first); run.b = moved.get(run.last);
      }
      return out;
    });
    const trace = run => {
      const {points, at, length} = rings[run.k], way = Math.sign(run.travel), far = Math.abs(run.travel) - 1e-7;
      const between = points.map((p, i) => ({p, gone: ((way * (at[i] - run.from)) % length + length) % length}));
      return [...run.a, ...between.filter(v => v.gone > 1e-7 && v.gone < far).sort((v, w) => v.gone - w.gone).map(v => v.p), ...[...run.b].reverse()];
    };

    const taken = real.map(() => 0);
    rings.forEach((ring, k) => {
      if (!k || !ring.points.every(p => geometry.inRing(p, outline) || place(p).has(0))) return;
      const once = drawn.map((runs, i) => ({i, on: runs.filter(run => run.k === k)})).filter(r => r.on.length === 1 && !r.on[0].whole)
        .sort((a, b) => Math.abs(b.on[0].travel) - Math.abs(a.on[0].travel))[0];
      if (!once) return;
      once.on[0].travel -= Math.sign(once.on[0].travel) * ring.length;
      taken[once.i] += areaOf(ring.points);
    });
    // Without the points that repeat, and the ones an edge only runs out to and back from.
    const idle = (p, q, r) => dist(p, q) < 1e-9 || (q[0] - p[0]) * (r[0] - q[0]) + (q[1] - p[1]) * (r[1] - q[1]) < 0 && (dist(r, foot(r, p, q)) < 1e-9 || dist(p, foot(p, q, r)) < 1e-9);
    const redrawn = share(drawn.map(runs => {
      const out = [];
      for (const p of runs[0].whole ? rings[runs[0].k].points : runs.flatMap(run => run.k < 0 ? run.points : trace(run))) {
        while (out.length > 1 && idle(out.at(-2), out.at(-1), p)) out.pop();
        if (!out.length || dist(out.at(-1), p) > 1e-9) out.push(p);
      }
      while (out.length > 3 && idle(out.at(-2), out.at(-1), out[0])) out.pop();
      while (out.length > 3 && idle(out.at(-1), out[0], out[1])) out.shift();
      return out;
    }), SAME);
    let odd = 0;
    real.forEach((g, i) => {
      if (redrawn[i].length >= 3 && Math.abs(areaOf(redrawn[i]) - areaOf(g.points) - taken[i]) <= NEAR * lengthOf(g.points)) g.points = redrawn[i].map(p => [...p]);
      else odd++;
    });
    const covered = real.reduce((sum, g) => sum + areaOf(g.points), 0), whole = areaOf(outline);
    if (odd || Math.abs(covered - whole) > 1e-6 * Math.max(1, whole))
      notes.push("The board regions do not fill the board outline: they cover " + covered.toFixed(2) + " of " + whole.toFixed(2) + " mm\u00b2. Check them in Board planning.");
    else if (real.length === 1) real[0].points = outline.map(p => [...p]);

    endBends(stackup);
    return notes;
  }

  return Object.freeze({parse, parseNumber, board, fitRegions, backdrillPairsFromBoard});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAltiumStackup;
