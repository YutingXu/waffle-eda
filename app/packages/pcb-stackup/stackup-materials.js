"use strict";

// Stackup Material Library: laminates, glass weave styles, copper foil roughness
// grades, solder masks and surface finishes. Clean-room nominal engineering data
// from public industry specifications. Used by WaffleStackup, WaffleImpedance
// and WaffleFieldSolver so every layer can reference a material, glass style,
// foil roughness and frequency-dependent Dk/Df model.
globalThis.WaffleStackupMaterials = (() => {
  const round = (v, digits = 6) => Number(v.toFixed(digits)) + 0;
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = (v, max = 80) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : "";

  // Standard PCB laminates (Core & Prepreg). dkTable entries are {fGHz, dk, df}.
  const LAMINATES = Object.freeze([
    {
      id:"fr4-std", name:"FR-4 Standard", vendor:"Generic", kind:"both", tg:140,
      dk:4.4, df:0.02, dkFreq:1, dispersion:"djordjevic-sarkar",
      resinDk:3.4, resinDf:0.025, glassDk:6.6, glassDf:0.005,
      dkTable:[{fGHz:0.1, dk:4.55, df:0.019}, {fGHz:1, dk:4.4, df:0.02}, {fGHz:5, dk:4.28, df:0.021}, {fGHz:10, dk:4.22, df:0.022}]
    },
    {
      id:"fr4-high-tg", name:"High-Tg FR-4 (S1000-2M)", vendor:"Shengyi", kind:"both", tg:170,
      dk:4.35, df:0.016, dkFreq:1, dispersion:"djordjevic-sarkar",
      resinDk:3.35, resinDf:0.021, glassDk:6.6, glassDf:0.005,
      dkTable:[{fGHz:1, dk:4.35, df:0.016}, {fGHz:5, dk:4.25, df:0.017}, {fGHz:10, dk:4.18, df:0.018}]
    },
    {
      id:"is410", name:"IS410", vendor:"Isola", kind:"both", tg:180,
      dk:3.9, df:0.016, dkFreq:1, dispersion:"djordjevic-sarkar",
      resinDk:3.2, resinDf:0.02, glassDk:6.6, glassDf:0.005,
      dkTable:[{fGHz:1, dk:3.9, df:0.016}, {fGHz:2, dk:3.86, df:0.017}, {fGHz:5, dk:3.81, df:0.018}, {fGHz:10, dk:3.77, df:0.019}]
    },
    {
      id:"fr408hr", name:"FR408HR", vendor:"Isola", kind:"both", tg:190,
      dk:3.68, df:0.0092, dkFreq:1, dispersion:"djordjevic-sarkar",
      resinDk:3.0, resinDf:0.012, glassDk:6.6, glassDf:0.004,
      dkTable:[{fGHz:1, dk:3.68, df:0.0092}, {fGHz:2, dk:3.66, df:0.0094}, {fGHz:5, dk:3.64, df:0.0095}, {fGHz:10, dk:3.62, df:0.0098}]
    },
    {
      id:"n4000-13ep", name:"N4000-13EP", vendor:"Nelco", kind:"both", tg:210,
      dk:3.7, df:0.009, dkFreq:1, dispersion:"djordjevic-sarkar",
      resinDk:3.05, resinDf:0.011, glassDk:6.6, glassDf:0.004,
      dkTable:[{fGHz:1, dk:3.7, df:0.009}, {fGHz:2.5, dk:3.68, df:0.009}, {fGHz:10, dk:3.64, df:0.0095}]
    },
    {
      id:"tu-872slk", name:"TU-872SLK", vendor:"TUC", kind:"both", tg:200,
      dk:3.8, df:0.008, dkFreq:10, dispersion:"djordjevic-sarkar",
      resinDk:3.1, resinDf:0.01, glassDk:6.6, glassDf:0.004,
      dkTable:[{fGHz:1, dk:3.86, df:0.0075}, {fGHz:5, dk:3.82, df:0.0078}, {fGHz:10, dk:3.8, df:0.008}]
    },
    {
      id:"itera-mt40", name:"I-Tera MT40", vendor:"Isola", kind:"both", tg:200,
      dk:3.45, df:0.0031, dkFreq:10, dispersion:"djordjevic-sarkar",
      resinDk:2.8, resinDf:0.0035, glassDk:4.8, glassDf:0.002,
      dkTable:[{fGHz:1, dk:3.48, df:0.0028}, {fGHz:5, dk:3.46, df:0.003}, {fGHz:10, dk:3.45, df:0.0031}, {fGHz:20, dk:3.44, df:0.0034}]
    },
    {
      id:"megtron6", name:"Megtron 6", vendor:"Panasonic", kind:"both", tg:185,
      dk:3.6, df:0.004, dkFreq:10, dispersion:"djordjevic-sarkar",
      resinDk:2.9, resinDf:0.0045, glassDk:4.8, glassDf:0.0025,
      dkTable:[{fGHz:1, dk:3.66, df:0.002}, {fGHz:5, dk:3.62, df:0.0035}, {fGHz:10, dk:3.6, df:0.004}, {fGHz:20, dk:3.58, df:0.0045}]
    },
    {
      id:"megtron7", name:"Megtron 7", vendor:"Panasonic", kind:"both", tg:200,
      dk:3.35, df:0.002, dkFreq:10, dispersion:"djordjevic-sarkar",
      resinDk:2.75, resinDf:0.0022, glassDk:4.6, glassDf:0.0015,
      dkTable:[{fGHz:1, dk:3.38, df:0.0014}, {fGHz:10, dk:3.35, df:0.002}, {fGHz:28, dk:3.33, df:0.0026}]
    },
    {
      id:"ro4350b", name:"RO4350B", vendor:"Rogers", kind:"core", tg:280,
      dk:3.66, df:0.0037, dkFreq:10, dispersion:"djordjevic-sarkar",
      dkTable:[{fGHz:2.5, dk:3.68, df:0.0031}, {fGHz:10, dk:3.66, df:0.0037}, {fGHz:24, dk:3.64, df:0.0042}]
    },
    {
      id:"ro4003c", name:"RO4003C", vendor:"Rogers", kind:"core", tg:280,
      dk:3.55, df:0.0027, dkFreq:10, dispersion:"djordjevic-sarkar",
      dkTable:[{fGHz:2.5, dk:3.56, df:0.0021}, {fGHz:10, dk:3.55, df:0.0027}, {fGHz:24, dk:3.54, df:0.0032}]
    },
    {
      id:"polyimide-flex", name:"Polyimide (Flex)", vendor:"Generic", kind:"core", tg:250,
      dk:3.4, df:0.004, dkFreq:1, dispersion:"djordjevic-sarkar",
      dkTable:[{fGHz:1, dk:3.4, df:0.004}, {fGHz:10, dk:3.35, df:0.005}]
    }
  ].map(m => Object.freeze({...m, dkTable:Object.freeze(m.dkTable.map(p => Object.freeze(p)))})));

  // IPC-4412 glass weave styles with typical pressed thickness (mm) and resin content (%).
  const GLASS_STYLES = Object.freeze([
    {id:"106", name:"106", thickness:0.048, resinPct:71, spread:false, glassType:"E-glass", pitch:0.45},
    {id:"1067", name:"1067 (Spread)", thickness:0.045, resinPct:67, spread:true, glassType:"E-glass", pitch:0.36},
    {id:"1080", name:"1080", thickness:0.075, resinPct:63, spread:false, glassType:"E-glass", pitch:0.42},
    {id:"1086", name:"1086 (Spread)", thickness:0.072, resinPct:62, spread:true, glassType:"E-glass", pitch:0.36},
    {id:"2113", name:"2113", thickness:0.105, resinPct:56, spread:false, glassType:"E-glass", pitch:0.42},
    {id:"2116", name:"2116", thickness:0.118, resinPct:54, spread:false, glassType:"E-glass", pitch:0.42},
    {id:"3313", name:"3313", thickness:0.100, resinPct:57, spread:false, glassType:"E-glass", pitch:0.42},
    {id:"7628", name:"7628", thickness:0.205, resinPct:46, spread:false, glassType:"E-glass", pitch:0.58}
  ].map(g => Object.freeze(g)));

  // Copper foil grades (IPC-4562) with RMS roughness Rq (um), Rz (um), and Huray snowball parameters.
  const COPPER_FOILS = Object.freeze([
    {id:"STD", name:"STD (Standard ED)", model:"hammerstad", rq:1.6, rz:7.5, hurayRadius:0.5, hurayN:14, hurayAhex:9.4, sr:3.5, note:"Standard electrodeposited foil"},
    {id:"RTF", name:"RTF (Reverse Treated)", model:"hammerstad", rq:0.9, rz:4.5, hurayRadius:0.35, hurayN:14, hurayAhex:9.0, sr:2.4, note:"Reverse-treated low-profile foil"},
    {id:"VLP", name:"VLP (Very Low Profile)", model:"huray", rq:0.5, rz:2.5, hurayRadius:0.25, hurayN:12, hurayAhex:8.5, sr:1.6, note:"Very low profile for >10 Gbps channels"},
    {id:"HVLP", name:"HVLP (Hyper VLP)", model:"huray", rq:0.25, rz:1.4, hurayRadius:0.15, hurayN:10, hurayAhex:8.0, sr:1.1, note:"Ultra-smooth foil for 25–112 Gbps"},
    {id:"RA", name:"RA (Rolled Annealed)", model:"hammerstad", rq:0.3, rz:1.5, hurayRadius:0.18, hurayN:10, hurayAhex:8.5, sr:1.2, note:"Flexible PCB rolled annealed copper"},
    {id:"Smooth", name:"Smooth (Ideal)", model:"hammerstad", rq:0, rz:0, hurayRadius:0, hurayN:0, hurayAhex:9.4, sr:0, note:"Ideal smooth copper reference"}
  ].map(f => Object.freeze(f)));

  // Solder mask & coverlay catalog.
  const SOLDER_MASKS = Object.freeze([
    {id:"lpi-green", name:"LPI Green (PSR-4000)", color:"#1f7a3d", thickness:0.015, thicknessOverCopper:0.015, dk:3.5, df:0.025, dkFreq:1},
    {id:"lpi-matte-black", name:"LPI Matte Black", color:"#26292e", thickness:0.015, thicknessOverCopper:0.015, dk:3.7, df:0.028, dkFreq:1},
    {id:"lpi-blue", name:"LPI Blue", color:"#1d4f91", thickness:0.015, thicknessOverCopper:0.015, dk:3.5, df:0.025, dkFreq:1},
    {id:"lpi-red", name:"LPI Red", color:"#9e2a2b", thickness:0.015, thicknessOverCopper:0.015, dk:3.6, df:0.025, dkFreq:1},
    {id:"lpi-white", name:"LPI White", color:"#e8eaed", thickness:0.018, thicknessOverCopper:0.018, dk:3.9, df:0.026, dkFreq:1},
    {id:"lpi-purple", name:"LPI Purple", color:"#4a2270", thickness:0.015, thicknessOverCopper:0.015, dk:3.5, df:0.025, dkFreq:1},
    {id:"lpi-yellow", name:"LPI Yellow", color:"#b49512", thickness:0.015, thicknessOverCopper:0.015, dk:3.5, df:0.025, dkFreq:1},
    {id:"lpi-rf-lowloss", name:"RF Low-Loss LPI", color:"#246b45", thickness:0.015, thicknessOverCopper:0.015, dk:3.2, df:0.015, dkFreq:10},
    {id:"coverlay-pi", name:"Polyimide Coverlay", color:"#b3762c", thickness:0.025, thicknessOverCopper:0.025, dk:3.4, df:0.004, dkFreq:1}
  ].map(m => Object.freeze(m)));

  // Surface finishes with nominal thickness (mm), conductivity (S/m), and high-frequency loss multiplier.
  const SURFACE_FINISHES = Object.freeze([
    {id:"ENIG", name:"ENIG (Ni/Au)", thickness:0.0001, conductivity:4.1e7, rfLossFactor:1.15, leadFree:true, note:"Flat; Ni underlayer increases RF loss above ~5 GHz"},
    {id:"ENEPIG", name:"ENEPIG (Ni/Pd/Au)", thickness:0.0001, conductivity:4.0e7, rfLossFactor:1.15, leadFree:true, note:"Wire-bondable and solderable"},
    {id:"HASL-LF", name:"Lead-Free HASL", thickness:0.005, conductivity:8.7e6, rfLossFactor:1.1, leadFree:true, note:"Low cost; uneven on fine-pitch pads"},
    {id:"HASL", name:"HASL (SnPb)", thickness:0.005, conductivity:6.9e6, rfLossFactor:1.1, leadFree:false, note:"Leaded hot-air solder level"},
    {id:"ImmAg", name:"Immersion Silver", thickness:0.0002, conductivity:6.2e7, rfLossFactor:1.0, leadFree:true, note:"Flat, very low RF loss"},
    {id:"ImmSn", name:"Immersion Tin", thickness:0.001, conductivity:8.7e6, rfLossFactor:1.02, leadFree:true, note:"Flat, whisker-inhibited"},
    {id:"OSP", name:"OSP", thickness:0.0003, conductivity:5.8e7, rfLossFactor:1.0, leadFree:true, note:"Organic coating over bare copper; lowest RF loss"},
    {id:"HardGold", name:"Electrolytic Hard Gold", thickness:0.001, conductivity:4.1e7, rfLossFactor:1.18, leadFree:true, note:"Wear-resistant edge-connector fingers"}
  ].map(f => Object.freeze(f)));

  // What a board shows besides its mask. A material is known by the words of its name, as imported stacks have their own.
  const PRINTS = Object.freeze([["White", "#f0f0f0"], ["Black", "#1a1a1c"], ["Yellow", "#e3c52b"]].map(Object.freeze));
  const FINISH_COLORS = Object.freeze([["Tin or silver", "#a8abb0", /hasl|\bhal\b|\btin\b|silver|solder|pb ?sn|sn ?pb|\b(imm?)?(ag|sn)\b/i], ["Gold", "#d4ad52", /gold|\ben[ei]pig\b|\benig\b|\b(imm?)?au\b/i],
    ["Copper", "#a8683f", /\bosp\b|organic|copper/i]].map(Object.freeze));
  const CORE_COLORS = Object.freeze([["#b8782b", /polyimide|kapton|pyralux/i], ["#dbd6c2", /rogers|\bro\d{4}|ptfe|teflon|duroid/i]].map(Object.freeze));
  const finishColor = words => FINISH_COLORS.find(([, , known]) => known.test(words.replaceAll("_", " ")))?.[1] || null;
  // The colour a file gives a mask or a print, as "#rrggbb": its hex (without an opacity), or its name ("Green", "Matte black").
  function namedColor(text, print = false) {
    const hex = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(String(text ?? "").trim()), word = String(text ?? "").trim().toLowerCase().split(/\s+/).pop();
    if (hex) return "#" + hex[1].toLowerCase();
    return word && (print && PRINTS.find(([name]) => name.toLowerCase() === word)?.[1] || SOLDER_MASKS.find(m => m.id.endsWith("-" + word))?.color) || null;
  }
  // The name that namedColor reads as this colour, or null.
  const colorName = (color, print) => ["Green", "Red", "Blue", "Purple", "Black", "White", "Yellow"].find(name => namedColor(name, print) === color?.toLowerCase()) || null;
  const coreColor = words => CORE_COLORS.find(([, known]) => known.test(words))?.[0] || "#c7b580";

  const CATEGORIES = Object.freeze({
    laminate:LAMINATES,
    glass:GLASS_STYLES,
    foil:COPPER_FOILS,
    mask:SOLDER_MASKS,
    finish:SURFACE_FINISHES
  });

  const categories_has_dk = Object.freeze(["Dielectric", "Solder Mask", "Coverlay", "Adhesive", "Stiffener"]);
  const categories_has_df = Object.freeze(["Dielectric", "Solder Mask", "Coverlay", "Adhesive"]);
  const hasDk = type => categories_has_dk.includes(type);
  const hasDf = type => categories_has_df.includes(type);
  const DISPERSION_MODES = Object.freeze(["djordjevic-sarkar", "table", "static"]);
  const MATERIAL_KINDS = Object.freeze(["core", "prepreg", "both"]);
  const FOIL_MODELS = Object.freeze(["hammerstad", "groisse", "huray"]);
  const FOIL_NUM_FIELDS = Object.freeze([
    ["rq", 0, 50, 4, false],
    ["rz", 0, 200, 4, false],
    ["hurayRadius", 0, 50, 4, true],
    ["hurayN", 0, 500, 2, true],
    ["hurayAhex", 0.01, 1000, 3, true],
    ["sr", 0, 100, 3, true],
    ["ratio", 0.5, 5, 3, true]
  ]);
  const num = (v, lo, hi, digits) => {
    if (v == null || v === "" || typeof v === "boolean") return null;
    const x = Number(v);
    return Number.isFinite(x) && x >= lo && x <= hi ? (digits != null ? round(x, digits) : x) : null;
  };
  function cleanDkTable(raw, fallbackDf) {
    if (!Array.isArray(raw)) return null;
    const pts = [];
    for (const p of raw) {
      if (!obj(p)) continue;
      const f = num(p.fGHz ?? p.freq, 0, 1000, 4);
      const dk = num(p.dk ?? p.er, 1, 20, 4);
      if (!(f > 0) || dk == null) continue;
      const df = num(p.df, 0, 1, 6);
      pts.push({fGHz:f, dk, df:df != null ? df : (fallbackDf ?? 0.02)});
    }
    pts.sort((a, b) => a.fGHz - b.fGHz);
    return pts.length ? pts : null;
  }

  function list(category, custom) {
    const base = CATEGORIES[category] || [];
    const extra = Array.isArray(custom) ? custom.filter(m => m && m.category === category) : [];
    return extra.length ? [...base, ...extra] : base;
  }

  function find(id, category, custom) {
    if (!id) return null;
    const key = String(id).trim();
    if (category) {
      const hit = list(category, custom).find(m => m.id === key || m.name.toLowerCase() === key.toLowerCase());
      return hit || null;
    }
    for (const cat of Object.keys(CATEGORIES)) {
      const hit = list(cat, custom).find(m => m.id === key || m.name.toLowerCase() === key.toLowerCase());
      if (hit) return {...hit, category:cat};
    }
    return null;
  }

  // Adjust laminate Dk/Df for glass weave style and resin content using a
  // logarithmic Lichtenecker mixture anchored to the laminate's nominal Dk/Df.
  function glassAdjusted(laminate, glassId, resinPctOverride, custom) {
    const lam = typeof laminate === "string" ? find(laminate, "laminate", custom) : laminate;
    const g = typeof glassId === "string" ? find(glassId, "glass", custom) : glassId;
    if (!lam && !g) return null;
    const baseDk = lam?.dk > 0 ? lam.dk : 4.2;
    const baseDf = lam?.df >= 0 ? lam.df : 0.02;
    if (!g) return {dk:baseDk, df:baseDf, thickness:lam?.thickness ?? null, resinPct:null, spread:false};
    const rcOverride = num(resinPctOverride, 10, 95);
    const rc = rcOverride != null ? rcOverride : g.resinPct;
    const vr = rc / 100;
    // Anchor nominal laminate values at 55% resin content if resinDk/glassDk are supplied.
    let dk = baseDk, df = baseDf;
    if (lam?.resinDk > 0 && lam?.glassDk > 0) {
      const nomRc = 0.55;
      const mix = r => Math.pow(lam.resinDk, r) * Math.pow(lam.glassDk, 1 - r);
      const ratio = mix(vr) / mix(nomRc);
      dk = round(Math.max(1.5, Math.min(12, baseDk * ratio)), 3);
      if (lam.resinDf >= 0 && lam.glassDf >= 0) {
        const mixDf = r => r * lam.resinDf + (1 - r) * lam.glassDf;
        const nomDf = mixDf(nomRc);
        df = nomDf > 0 ? round(Math.max(0.0005, baseDf * (mixDf(vr) / nomDf)), 5) : baseDf;
      }
    } else {
      // Mild glass-content slope around 55% RC when detailed resin/glass constants aren't given.
      dk = round(Math.max(1.5, baseDk + (0.55 - vr) * 1.4), 3);
      df = round(Math.max(0.0005, baseDf * (0.65 + 0.64 * vr)), 5);
    }
    return {dk, df, thickness:g.thickness, resinPct:round(rc, 1), spread:!!g.spread, glassStyle:g.id};
  }

  const ROUGHNESS_ALIASES = {hurayRadius:"radius", hurayN:"N", hurayAhex:"Ahex"};
  function cleanRoughness(raw, keepEmpty = false) {
    if (!obj(raw)) return null;
    const model = FOIL_MODELS.includes(raw.model) ? raw.model : "hammerstad";
    const out = {model};
    for (const [k, lo, hi, d, hurayOnly] of FOIL_NUM_FIELDS) {
      if (hurayOnly && model !== "huray") continue;
      const alias = ROUGHNESS_ALIASES[k];
      const v = num(alias ? (raw[k] ?? raw[alias]) : raw[k], lo, hi, d);
      if (v != null) out[k] = v;
    }
    if (!keepEmpty) {
      for (const k of ["topRq", "bottomRq"]) {
        const v = num(raw[k], 0, 50, 4);
        if (v != null) out[k] = v;
      }
      if (Object.keys(out).length === 1 && model === "hammerstad") return null;
    }
    return out;
  }
  function roughnessFromFoil(foilId, custom) {
    const f = obj(foilId) ? foilId : find(foilId, "foil", custom);
    return cleanRoughness(f, true);
  }

  function copyDispersion(layer, src) {
    layer.dkFreq = src.dkFreq > 0 ? src.dkFreq : 1;
    layer.dispersion = src.dispersion || "djordjevic-sarkar";
    if (Array.isArray(src.dkTable) && src.dkTable.length) {
      layer.dkTable = src.dkTable.map(p => ({fGHz:p.fGHz, dk:p.dk, df:p.df}));
    } else {
      delete layer.dkTable;
    }
  }

  // Apply a material library entry to a stackup layer in place (returns the layer).
  function applyToLayer(layer, entry, opts = {}) {
    if (!layer || !entry) return layer;
    const type = layer.type;
    if (type === "Dielectric" || type === "Coverlay" || type === "Adhesive") {
      const lam = typeof entry === "string"
        ? (find(entry, "laminate", opts.custom) || (type === "Coverlay" ? find(entry, "mask", opts.custom) : null))
        : entry;
      if (!lam) return layer;
      if (lam.id) layer.materialId = lam.id; else delete layer.materialId;
      layer.material = lam.name;
      const g = opts.glassStyle ? find(opts.glassStyle, "glass", opts.custom) : (layer.glassStyle ? find(layer.glassStyle, "glass", opts.custom) : null);
      if (g) {
        const adj = glassAdjusted(lam, g, opts.resinPct ?? layer.resinPct, opts.custom);
        layer.glassStyle = g.id;
        layer.resinPct = adj.resinPct;
        layer.dk = adj.dk;
        layer.df = adj.df;
        if (opts.applyThickness && adj.thickness > 0) layer.thickness = adj.thickness;
      } else {
        if (lam.dk > 0) layer.dk = lam.dk;
        if (lam.df >= 0) layer.df = lam.df;
        if (type === "Coverlay" && opts.applyThickness && lam.thickness > 0) layer.thickness = lam.thickness;
      }
      copyDispersion(layer, lam);
      return layer;
    }
    if (type === "Solder Mask") {
      const m = typeof entry === "string" ? find(entry, "mask", opts.custom) : entry;
      if (!m) return layer;
      if (m.id) layer.materialId = m.id; else delete layer.materialId;
      layer.material = m.name;
      if (m.thickness > 0 && opts.applyThickness !== false) layer.thickness = m.thickness;
      if (m.dk > 0) layer.dk = m.dk;
      if (m.df >= 0) layer.df = m.df;
      copyDispersion(layer, m);
      if (m.color) layer.color = m.color;
      return layer;
    }
    if (type === "Surface Finish") {
      const f = typeof entry === "string" ? find(entry, "finish", opts.custom) : entry;
      if (!f) return layer;
      if (f.id) layer.materialId = f.id; else delete layer.materialId;
      layer.material = f.name;
      if (f.thickness >= 0 && opts.applyThickness !== false) layer.thickness = f.thickness;
      if (f.conductivity > 0) layer.conductivity = f.conductivity; else delete layer.conductivity;
      if (f.rfLossFactor > 0) layer.rfLossFactor = f.rfLossFactor; else delete layer.rfLossFactor;
      return layer;
    }
    if (type === "Signal" || type === "Plane") {
      const f = typeof entry === "string" ? find(entry, "foil", opts.custom) : entry;
      if (!f) return layer;
      if (f.id) layer.foil = f.id; else delete layer.foil;
      layer.roughness = roughnessFromFoil(f, opts.custom);
      return layer;
    }
    return layer;
  }

  function cleanCustomMaterials(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [], seen = new Set();
    for (const m of raw) {
      if (!obj(m)) continue;
      const category = Object.hasOwn(CATEGORIES, m.category) ? m.category : "laminate";
      const name = str(m.name);
      if (!name) continue;
      let id = str(m.id, 64) || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "mat-" + (out.length + 1);
      while (seen.has(category + "|" + id)) id += "-2";
      seen.add(category + "|" + id);
      const entry = {id, category, name};
      if (str(m.vendor)) entry.vendor = str(m.vendor);
      if (str(m.note, 400)) entry.note = str(m.note, 400);
      const dk = num(m.dk, 1, 20, 4); if (dk != null) entry.dk = dk;
      const df = num(m.df, 0, 1, 6); if (df != null) entry.df = df;
      const dkFreq = num(m.dkFreq, 0, 1000, 4); if (dkFreq != null && dkFreq > 0) entry.dkFreq = dkFreq;
      const thickness = num(m.thickness, 0, 10, 6); if (thickness != null) entry.thickness = thickness;
      const toc = num(m.thicknessOverCopper, 0, 10, 6); if (toc != null) entry.thicknessOverCopper = toc;
      const resinPct = num(m.resinPct, 10, 95, 2); if (resinPct != null) entry.resinPct = resinPct;
      for (const [k, lo, hi, d] of FOIL_NUM_FIELDS) {
        const v = num(m[k], lo, hi, d);
        if (v != null) entry[k] = v;
      }
      const rfLossFactor = num(m.rfLossFactor, 0.5, 5, 4); if (rfLossFactor != null) entry.rfLossFactor = rfLossFactor;
      if (typeof m.color === "string" && /^#[0-9a-fA-F]{6}$/.test(m.color)) entry.color = m.color;
      if (DISPERSION_MODES.includes(m.dispersion)) entry.dispersion = m.dispersion;
      if (MATERIAL_KINDS.includes(m.kind)) entry.kind = m.kind;
      const tg = num(m.tg, 50, 400, 1); if (tg != null) entry.tg = tg;
      const rDk = num(m.resinDk, 1, 15, 4); if (rDk != null) entry.resinDk = rDk;
      const rDf = num(m.resinDf, 0, 1, 6); if (rDf != null) entry.resinDf = rDf;
      const gDk = num(m.glassDk, 1, 15, 4); if (gDk != null) entry.glassDk = gDk;
      const gDf = num(m.glassDf, 0, 1, 6); if (gDf != null) entry.glassDf = gDf;
      if (typeof m.spread === "boolean") entry.spread = m.spread;
      if (str(m.glassType, 40)) entry.glassType = str(m.glassType, 40);
      const pitch = num(m.pitch, 0, 10, 4); if (pitch != null && pitch > 0) entry.pitch = pitch;
      if (FOIL_MODELS.includes(m.model)) entry.model = m.model;
      const cond = num(m.conductivity, 0, 1e9); if (cond != null && cond > 0) entry.conductivity = cond;
      if (typeof m.leadFree === "boolean") entry.leadFree = m.leadFree;
      const tbl = cleanDkTable(m.dkTable, entry.df);
      if (tbl) entry.dkTable = tbl;
      out.push(entry);
    }
    return out;
  }

  const layersOf = stack => [stack, ...(stack?.substacks || [])].flatMap(s => s?.layers || []);
  // What a file that keeps only the fields `kept` of a saved stack leaves out, for the export report: "" for nothing.
  const UNWRITTEN = Object.freeze({color:"layer colours", material:"materials", ink:"silkscreen material", dk:"dielectric constants", df:"loss tangents", dkFreq:"frequency data", dispersion:"frequency data",
    dkTable:"frequency data", glassStyle:"glass and resin", resinPct:"glass and resin", foil:"copper foils", roughness:"copper foils", finish:"surface finish", second:"second surface finish", conductivity:"finish properties", rfLossFactor:"finish properties"});
  function unwritten(stack, kept) {
    const layers = layersOf(stack), first = layers.find(l => l.type === "Surface Finish");
    const has = l => l.type === "Surface Finish" ? [!kept.includes("finish") ? "finish" : l.material !== first.material && "second", ["conductivity", "rfLossFactor"].find(k => l[k] != null)]
      : Object.keys(l).filter(k => l[k] != null && l[k] !== "" && !(k === "material" && /^(Signal|Plane)$/.test(l.type))).map(k => k === "material" && l.type === "Overlay" ? "ink" : k);
    const words = [...new Set(layers.flatMap(has).filter(k => !kept.includes(k)).map(k => UNWRITTEN[k]).filter(Boolean))];
    return words.length ? "The layer stack was written without its " + words.join(", ").replace(/, ([^,]*)$/, " and $1") + "." : "";
  }

  // The surface finish of an imported stack can have no known thickness (0). A stack-up for the fabricator leaves it out and says so.
  const unknownFinish = l => l.type === "Surface Finish" && !(l.thickness > 0);
  function unknownFinishNote(stack, format) {
    const names = [...new Set(layersOf(stack).filter(unknownFinish).map(l => l.material || l.name))];
    return names.length ? "The thickness of the surface finish (" + names.join(", ") + ") is not known, so the " + format + " stack-up leaves it out." : "";
  }

  return Object.freeze({
    unwritten, unknownFinish, unknownFinishNote,
    LAMINATES, GLASS_STYLES, COPPER_FOILS, SOLDER_MASKS, SURFACE_FINISHES, PRINTS, FINISH_COLORS, finishColor, namedColor, colorName, coreColor,
    DISPERSION_MODES, FOIL_MODELS, FOIL_NUM_FIELDS,
    hasDk, hasDf, num, cleanDkTable, cleanRoughness,
    list, find, glassAdjusted, roughnessFromFoil, applyToLayer, cleanCustomMaterials
  });
})();
