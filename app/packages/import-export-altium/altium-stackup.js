"use strict";
if (!globalThis.WaffleStackupMaterials && typeof require === "function") require("../pcb-stackup/stackup-materials.js");
if (!globalThis.WaffleFlexTransfer && typeof require === "function") require("../pcb-stackup/flex-transfer.js");
// Altium V8 layer stack parser, for a standalone .stackup file (parse) and the Board6 record of a
// rigid-flex PcbDoc, which holds the same keys (board).
// Reads pipe-delimited Layer Stack Manager files (|KEY=VALUE|), maps Altium V8
// layers, dielectrics, drill pairs (VIASPAN_V8), impedance profiles
// (IMPEDANCEPROFILE_V8 + TRACEIMPEDANCE_V8), and rigid-flex substacks into
// WaffleStackup records, preserving Altium profile GUIDs and building
// `ruleLayers` for Altium per-layer rules (MIDLAYER1_MAXWIDTH, etc.).
globalThis.WaffleAltiumStackup = (() => {
  const OZ = 0.035;
  const TO_MM = {mm: 1, mil: 0.0254, in: 25.4, inch: 25.4, um: 0.001, "\u00b5m": 0.001, "\u03bcm": 0.001, oz: OZ};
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

  function parseLengthMm(text) {
    if (text == null || text === "") return null;
    const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mil|inch|in|um|\u00b5m|\u03bcm|oz)?\s*$/i.exec(String(text));
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) return null;
    const factor = m[2] ? TO_MM[m[2].toLowerCase()] : 1;
    if (!factor) return null;
    return round(val * factor, 6);
  }

  function parseNumber(text, suffixRe) {
    if (text == null || text === "") return null;
    const cleaned = suffixRe ? String(text).replace(suffixRe, "").trim() : String(text).trim();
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
    const typeId = (layer.TYPEID || "").toUpperCase();
    if (typeId && Object.hasOwn(TYPE_GUIDS, typeId)) return {...TYPE_GUIDS[typeId]};

    const name = layer.NAME || "";
    const dielType = layer.DIELTYPE;
    const mat = layer.$LSM$MATERIAL || layer.DIELMATERIAL || "";
    const lid = Number(layer.LAYERID);

    if (between && dielType === "4") return {type: "Dielectric", dielectric: "Core"};
    if (/coverlay/i.test(name) || dielType === "4") return {type: "Coverlay"};
    if (/adhesive/i.test(name) || dielType === "5") return {type: "Adhesive"};
    if (/stiffener/i.test(name) || dielType === "6") return {type: "Stiffener"};
    if (/surface\s*finish|\b(?:enig|immersion\s*(?:gold|silver|tin)|hasl|osp)\b/i.test(name)) return {type: "Surface Finish"};
    if (/solder\s*(?:mask|resist)|\b(?:top|bottom)\s*solder\b/i.test(name) || dielType === "3" || lid === 0x0103000a || lid === 0x0103000b) return {type: "Solder Mask"};
    if (/overlay|silkscreen|\bsilk\b/i.test(name) || lid === 0x01030006 || lid === 0x01030007) return {type: "Overlay"};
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
    if (thickness == null && isCopperType(type) && raw.$LSM$WEIGHT) thickness = parseLengthMm(raw.$LSM$WEIGHT);
    if (thickness == null || (thickness <= 0 && (isCopperType(type) || type === "Dielectric" || type === "Coverlay" || type === "Adhesive" || type === "Stiffener"))) {
      const def = DEFAULT_THICKNESS[type] ?? 0.1;
      if (thickness != null || type !== "Overlay") {
        if (type !== "Overlay" && type !== "Surface Finish") warnings.push(name + ": missing thickness; using " + def + " mm.");
      }
      thickness = def;
    }

    const out = {type, name, material, thickness: round(thickness, 6)};
    if (type === "Dielectric") out.dielectric = mapped.dielectric || "Core";

    if (hasDk(type)) {
      const dk = parseNumber(raw.$LSM$DIELECTRICCONSTANT ?? raw.DIELCONST);
      if (dk != null && dk >= 1 && dk <= 20) out.dk = dk;
    }
    if (hasDf(type)) {
      const df = parseNumber(raw.$LSM$LOSSTANGENT);
      if (df != null && df >= 0 && df <= 1) out.df = df;
      const freqRaw = raw.$LSM$FREQUENCY ?? raw.$LSM$DKFREQUENCY;
      if (freqRaw != null && freqRaw !== "") {
        const fm = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(ghz|mhz|khz|hz)?\s*$/i.exec(String(freqRaw));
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
    if (isCopperType(type)) {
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

  const parse = input => read(parseFields(decodeInput(input)));
  // `used`: the upper-case IDs of the substacks to read. The others are left out, with the layers only they hold.
  function read(fields, used = null) {
    const hasV8 = fields.STACKUPVERSION != null || Object.keys(fields).some(k => k.startsWith("LAYER_V8_") || k.startsWith("LAYERMASTERSTACK_V8"));
    if (!hasV8) throw Error("No Altium V8 stackup records found in the file.");

    const warnings = [];
    const isMember = (raw, id) => Object.keys(raw).some(k => k.startsWith("_" + id));
    const inUse = raw => !used || [...used].some(id => isMember(raw, id)) || !Object.keys(raw).some(k => k.startsWith("_{")) ||
      isCopperType(mapLayerType(raw, []).type);
    const rawLayers = collectIndexed(fields, /^LAYER_V8_(\d+)(.+)$/).filter(l => !isNonStackupLayer(l) && inUse(l));
    if (!rawLayers.length) throw Error("No layers found in the Altium stackup file.");

    const rawSubstacks = collectIndexed(fields, /^LAYERSUBSTACK_V8_(\d+)(.+)$/)
      .map((s, i) => ({
        index: i,
        id: (s.ID || ("substack-" + i)).trim(),
        idUpper: (s.ID || ("substack-" + i)).trim().toUpperCase(),
        name: (s.NAME || (i === 0 ? "Main" : "Substack " + (i + 1))).trim().slice(0, 80),
        isFlex: parseBool(s.ISFLEX)
      })).filter(s => !used || used.has(s.idUpper));

    // Determine main substack: first non-flex substack if index 0 is flex and another is rigid, else index 0.
    const mainSub = rawSubstacks.length > 1 && rawSubstacks[0].isFlex
      ? (rawSubstacks.find(s => !s.isFlex) || rawSubstacks[0])
      : (rawSubstacks[0] || null);
    const extraSubs = rawSubstacks.filter(s => s !== mainSub);

    // The layer records of one stack, in order, with the names that stack gives them.
    const recordsOf = (raws, sub) => {
      const copper = raws.map(raw => isCopperType(mapLayerType(raw, []).type)), first = copper.indexOf(true), last = copper.lastIndexOf(true);
      return raws.map((raw, i) => buildLayerRecord(raw, warnings, sub && raw["_" + sub.idUpper + "NAME"] || raw.NAME, i > first && i < last));
    };

    // Build main stack layers: include layers belonging to mainSub (or all when single substack / no membership keys),
    // plus any copper layer (WaffleStackup requires every substack copper layer to exist in the main stack).
    const anyMainMembership = mainSub && rawLayers.some(l => isMember(l, mainSub.idUpper));
    const mainRawLayers = [];
    for (const raw of rawLayers) {
      const mapped = mapLayerType(raw, []);
      const inMain = !extraSubs.length || !anyMainMembership || isMember(raw, mainSub.idUpper) || isCopperType(mapped.type);
      if (inMain) mainRawLayers.push(raw);
    }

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

    // Parse IMPEDANCEPROFILE_V8_<i>* and TRACEIMPEDANCE_V8_<j>*.
    const rawProfiles = collectIndexed(fields, /^IMPEDANCEPROFILE_V8_(\d+)(.+)$/);
    const rawTraces = collectIndexed(fields, /^TRACEIMPEDANCE_V8_(\d+)(.+)$/);
    const profileByGuid = new Map();
    const impedanceProfiles = [];
    rawProfiles.forEach((rp, i) => {
      const rawId = (rp.ID || ("profile-" + (i + 1))).trim();
      const id = rawId.slice(0, 64);
      const name = (rp.NAME || ("Profile " + (i + 1))).trim().slice(0, 80);
      const isDiff = String(rp.TYPE || "0").trim() === "1";
      const target = parseNumber(rp.IMPEDANCE, /ohm|\u03a9/gi);
      const tolerance = parseNumber(rp.TOLERANCE, /%/g);
      const profile = {
        id,
        name,
        type: isDiff ? "diff" : "single",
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
      const isCpw = /coplanar|cpw/i.test(tlName);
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
      const isDiff = parseBool(tr.DIFFERENTIAL) || profile.type === "diff" || profile.type === "cpw-diff";

      const entry = {enabled: true, etch: 0};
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
    if (mainSub && (mainSub.name || mainSub.isFlex)) {
      rawStackup.main = {name: mainSub.name || "Main", flex: mainSub.isFlex};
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

    return {stackup, ruleLayers, layerGuidToKey: guidToKeyObj, substackIds: Object.fromEntries(subIdToWaffleId), summary, warnings};
  }

  // The rigid-flex build of a PcbDoc: `fields` is its Board6 record, `rows` its board region records as
  // {p: properties, points: outline in mm or null, holes: their count, why: the reason for no outline},
  // `legacy` the stack read from the older LAYER<id> fields, whose copper keys the board's objects use, and
  // `outline` the board's. Returns null for a board without rigid-flex data, else {stackup, notes}; stackup is
  // null when the legacy stack has to stay.
  // What the field meanings rest on:
  // - Substacks, their layers and the region's LAYERSTACKID: every Altium board in the local test corpus.
  // - ISFLEX, several regions and BENDINGLINE<n>=angle;radius;fold index;x1;y1;x2;y2 (degrees, then 1/10000 mil,
  //   with the ends measured from the lower left corner of the region's extent): one public rigid-flex board,
  //   djb_v2_flex.PcbDoc of OpenSpeechPlatform (BSD-2-Clause), where all bend ends land on the region's edges.
  // - Radius, angle sign and fold index: Altium's public "Defining bending lines" page. The radius runs from the
  //   bent surface to the bend's centre. The page does not say towards which side a positive angle folds.
  function board(fields, rows, legacy, outline) {
    const mm = globalThis.WaffleAltiumRecords.tickMM, id = v => String(v ?? "").trim().toUpperCase(), quoted = v => "\"" + String(v ?? "").slice(0, 80) + "\"";
    const subs = collectIndexed(fields, /^LAYERSUBSTACK_V8_(\d+)(.+)$/), named = new Set(rows.map(r => id(r.p.LAYERSTACKID)).filter(Boolean));
    const members = named.size ? subs.filter(s => named.has(id(s.ID))) : subs, unused = subs.filter(s => !members.includes(s));
    const bent = rows.some(r => Number(r.p.BENDINGLINECOUNT) > 0);
    if (!bent && !members.some(s => parseBool(s.ISFLEX)) && !(named.size && members.length > 1)) return null;
    const fail = why => ({stackup: null, notes: ["The rigid-flex stack was not imported (" + why + "). The board keeps one stack for its whole area; the file holds " +
      members.length + " substack(s): " + members.map(s => quoted(s.NAME)).join(", ") + ", " + rows.length + " board region(s) and " +
      rows.reduce((n, r) => n + (Number(r.p.BENDINGLINECOUNT) || 0), 0) + " bending line(s)."]});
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
      if (missing > 0) unread.push(missing + " bending line(s) of region " + name + " that the record counts but does not hold");
      if (!points) {
        unread.push("board region " + name + (keys.length ? " and its " + keys.length + " bending line(s)" : "") + " (no readable outline: " + row.why.replace(/\.$/, "") + ")");
        return;
      }
      if (row.holes) unread.push(row.holes + " hole(s) in board region " + name);
      if (!stack) unread.push("the substack " + quoted(p.LAYERSTACKID) + " of board region " + name + ", which takes the main stack");
      regions.push({id: "region-" + (i + 1), name, stack: stack || "main", fixed: parseBool(p.LOCKED3D), points});
      const xs = points.map(q => q[0]), ys = points.map(q => q[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const onRegion = ([x, y]) => x >= x0 - .1 && x <= x1 + .1 && y >= y0 - .1 && y <= y1 + .1;
      for (const key of keys) {
        const parts = p[key].split(";"), [angle, r, fold, ax, ay, bx, by] = parts.map(v => v.trim() ? Number(v) : NaN);
        const radius = round(mm(r), 4), at = (x, y) => [round(x0 + mm(x)), round(y1 - mm(y))], a = at(ax, ay), b = at(bx, by);
        if (parts.length !== 7 || !(Math.abs(angle) <= 180) || !(radius > 0 && radius <= 1000) || !onRegion(a) || !onRegion(b) || Math.hypot(a[0] - b[0], a[1] - b[1]) < .01) {
          unread.push("a bending line of region " + name + " (" + key + "=" + String(p[key]).slice(0, 80) + ")");
          continue;
        }
        if (!(Number.isInteger(fold) && fold >= 1 && fold <= 99)) unread.push("the fold index of " + key + " of region " + name + " (" + parts[2].trim().slice(0, 20) + ")");
        const n = bends.length + 1;
        bends.push({id: "bend-" + n, name: "Bend " + n, a, b, angle, radius, width: 0, dynamic: false, order: fold});
      }
    });
    // One region on the main stack is what a board without regions already means.
    if (rows.length === 1 && regions[0]?.stack === "main") regions.pop();
    const plane = new Map(old.map(l => [l.key, l]));
    let stackup;
    try {
      stackup = globalThis.WaffleStackup.normalize({...legacy, main: parsed.stackup.main, substacks: parsed.stackup.substacks, regions, bends,
        layers: parsed.stackup.layers.map(l => ({...l, ...(l.key ? {planeNet: plane.get(l.key).planeNet, pullback: plane.get(l.key).pullback} : {})}))});
    } catch (error) { return fail(error.message.replace(/\.$/, "")); }
    const context = collectIndexed(fields, /^LAYER_V8_(\d+)(.+)$/).filter(l => members.some(s => !["", "0"].includes((l["_" + id(s.ID) + "CONTEXT"] ?? "").trim())));
    if (context.length) unread.push("the CONTEXT setting of " + context.map(l => quoted(l.NAME)).join(", ") + ", whose meaning is not documented");
    if (unused.length) unread.push(unused.length + " substack(s) no board region uses");
    notes.unshift("Rigid-flex data imported: " + globalThis.WaffleFlexTransfer.summary(stackup) + "." +
      (bends.length ? " Check the side each bend folds to: Altium's documentation does not say which side a positive angle means." : ""));
    if (unread.length) notes.push("Rigid-flex data not imported: " + unread.join("; ") + ".");
    return {stackup, notes};
  }

  return Object.freeze({parse, board});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAltiumStackup;
