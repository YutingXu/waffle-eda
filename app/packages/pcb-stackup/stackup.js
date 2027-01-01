"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleStackupMaterials && typeof require === "function") (0, require)("./stackup-materials.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") (0, require)("../../kernel/geometry/board-shape-core.js");

// Layer Stack Manager. A PCB document may carry its physical build-up as
// doc.stackup = {version, layers, drillPairs}. Layers run from the top of the
// board to the bottom. Copper layers (Signal or Plane) map to the Waffle layer
// keys in stack order: the first is Top, the last is Bottom and the ones
// between are Inner 1, Inner 2, ... The key of a copper layer is therefore its
// position, and every edit that changes positions renumbers the objects that
// sit on those layers. A document without a stored stack gets Altium's default
// two-layer build-up, widened to the inner layers its objects already use.
//
// Rigid-flex (optional keys; older readers ignore them):
//   main: {name, flex}             the master stack's substack name and kind
//   substacks: [{id, name, flex, layers}]  further substacks. Copper records
//                                  carry `key`, the master copper layer they
//                                  share; their own dielectrics, coverlay,
//                                  adhesive and stiffener layers sit between.
//   regions, bends                 board regions and bend lines (rigid-flex.js)
//   impedanceProfiles: [{id, name, type:"single"|"diff"|"cpw"|"cpw-diff",
//     target, tolerance (%), window? (%), policy?:"fab", neck?:{maxLength},
//     solver?:"closed-form"|"field-solver", solverQuality?:"fast"|"normal"|"fine",
//     stack?, layers:{KEY:{width?, gap?, ground?, reference:[KEY|null, KEY|null],
//     etch, enabled, field?:{sig, quality, width, gap?, ground?, solved, step?, z, ...}}}}]
//     width null = solved from the target; gap = pair gap; ground = gap to
//     coplanar ground. Keys follow the master copper layers when they move.
//     tolerance is the fab's spec (DRC flags outside it); window is the DRC
//     design window (warns outside it). policy "fab" (new and generated
//     profiles): limits from the board's fab preset, the gap order of
//     SOLVER_POLICY and window = tolerance / 2 by default. Profiles without
//     a policy keep the calculator defaults and window = tolerance.
globalThis.WaffleStackup = (() => {
  const VERSION = 1, OZ = 0.035, MAX_COPPER = 128, TARGET = 1.6;
  const TYPES = Object.freeze(["Signal", "Plane", "Dielectric", "Solder Mask", "Overlay", "Surface Finish", "Coverlay", "Adhesive", "Stiffener"]);
  const FLEX = {coverlay:{material:"Polyimide coverlay", thickness:0.0125, dk:3.4, df:0.004}, adhesive:{material:"Acrylic adhesive", thickness:0.025, dk:3.6, df:0.02},
    core:{material:"Polyimide", thickness:0.05, dk:3.4, df:0.004}, stiffener:{material:"FR-4", thickness:0.2, dk:4.4}};
  const INSULATING = new Set(["Dielectric", "Adhesive"]);
  const DIELECTRICS = Object.freeze(["Core", "Prepreg"]);
  const MASK = {material:"Solder Resist", thickness:0.01016, dk:3.5, df:0.025};
  const CORE = {material:"FR-4", dk:4.8, df:0.02}, PREPREG = {material:"FR-4 Prepreg", dk:4.2, df:0.02};
  const {DISPERSION_MODES, num, cleanRoughness} = WaffleStackupMaterials;
  const isCopper = l => !!l && (l.type === "Signal" || l.type === "Plane");
  const hasDkType = t => WaffleStackupMaterials.hasDk(t);
  const hasDfType = t => WaffleStackupMaterials.hasDf(t);
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const round = (v, digits = 6) => Number(v.toFixed(digits)) + 0;
  const sum = list => list.reduce((s, v) => s + v, 0);
  function copperIndex(key) {
    if (key === "Top") return 0;
    if (key === "Bottom") return 127;
    const m = /^Inner ([1-9]\d?|1[01]\d|12[0-6])$/.exec(key || "");
    return m ? Number(m[1]) : -1;
  }
  const keyAt = (i, n) => i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i;
  const weight = thickness => round(thickness / OZ, 3);

  // ---- Layer records ----
  function copper(type, name, thickness = OZ) {return {type, name, material:"Copper", thickness};}
  function dielectric(kind, name, thickness) {
    const base = kind === "Prepreg" ? PREPREG : CORE;
    return {type:"Dielectric", name, material:base.material, thickness, dielectric:kind, dk:base.dk, df:base.df};
  }
  const mask = side => ({type:"Solder Mask", name:side + " Solder", material:MASK.material, thickness:MASK.thickness, dk:MASK.dk, df:MASK.df});
  const overlay = side => ({type:"Overlay", name:side + " Overlay", material:"", thickness:0});
  const finish = side => ({type:"Surface Finish", name:side + " Surface Finish", material:"ENIG", thickness:0.0001});
  function blank(type, name) {
    if (type === "Signal" || type === "Plane") return copper(type, name || (type === "Plane" ? "Plane" : "Signal"));
    if (type === "Core" || type === "Prepreg") return dielectric(type, name || "Dielectric", type === "Core" ? 0.2 : 0.1);
    if (type === "Dielectric") return dielectric("Core", name || "Dielectric", 0.2);
    if (type === "Solder Mask") return {...mask("Top"), name:name || "Solder Mask"};
    if (type === "Overlay") return {...overlay("Top"), name:name || "Overlay"};
    if (type === "Surface Finish") return {...finish("Top"), name:name || "Surface Finish"};
    if (type === "Coverlay") return {type, name:name || "Coverlay", ...FLEX.coverlay};
    if (type === "Adhesive") return {type, name:name || "Adhesive", ...FLEX.adhesive};
    if (type === "Stiffener") return {type, name:name || "Stiffener", ...FLEX.stiffener};
    if (type === "Polyimide") return {type:"Dielectric", name:name || "Polyimide", dielectric:"Core", ...FLEX.core};
    throw Error("Unknown layer type " + type + ".");
  }
  function innerName(type, i, names) {
    return names?.[i] || (type === "Plane" ? "Internal Plane " + i : "Mid-Layer " + i);
  }
  // A symmetric build-up near 1.6 mm, or of exactly `target` mm. Dielectrics alternate prepreg and core
  // from the outside in; cores take up what the copper, prepreg and solder
  // mask leave of the target thickness.
  function build(kinds, names = [], target = 0) {
    const n = kinds.length;
    if (n < 2 || n > MAX_COPPER) throw Error("A layer stack needs 2 to " + MAX_COPPER + " copper layers.");
    const copperT = kinds.map((t, i) => i === 0 || i === n - 1 || n <= 4 || t === "Plane" ? OZ : OZ / 2);
    const gaps = Array.from({length:n - 1}, (_, i) => n === 2 ? "Core" : i % 2 ? "Core" : "Prepreg");
    const prepreg = n <= 4 ? 0.2 : n <= 6 ? 0.12 : 0.1, cores = gaps.filter(g => g === "Core").length;
    const fixed = 2 * MASK.thickness + sum(copperT) + (gaps.length - cores) * prepreg;
    const core = Math.max(0.1, Math.round((TARGET - fixed) / cores * 100) / 100);
    const layers = [overlay("Top"), mask("Top")];
    kinds.forEach((type, i) => {
      const name = i === 0 ? names[0] || "Top Layer" : i === n - 1 ? names[n - 1] || "Bottom Layer" : innerName(type, i, names);
      layers.push(copper(type, name, copperT[i]));
      if (i < n - 1) layers.push(dielectric(gaps[i], "Dielectric " + (i + 1), gaps[i] === "Core" ? core : prepreg));
    });
    layers.push(mask("Bottom"), overlay("Bottom"));
    if (target > 0) fit(layers, target);
    return finishStack({version:VERSION, layers, drillPairs:[]});
  }
  // Bring a build-up to a stated total: the cores take the difference while they stay at 0.1 mm or more, then
  // all dielectrics share it, and below 25 µm a dielectric every layer is thinner.
  function fit(layers, target) {
    const all = sum(layers.map(l => l.thickness)), diel = layers.filter(l => l.type === "Dielectric"), cores = diel.filter(l => l.dielectric === "Core");
    const core = cores[0].thickness + (target - all) / cores.length, own = sum(diel.map(l => l.thickness)), left = target - (all - own);
    if (core >= 0.1) for (const l of cores) l.thickness = round(core);
    else if (left >= 0.025 * diel.length) for (const l of diel) l.thickness = round(l.thickness * left / own);
    else for (const l of layers) l.thickness = round(l.thickness * target / all);
  }
  const S = "Signal", P = "Plane";
  const PRESETS = Object.freeze([
    {id:"2", label:"2 layers", kinds:[S, S], names:[]},
    {id:"4", label:"4 layers · Signal / GND / PWR / Signal", kinds:[S, P, P, S], names:[, "GND", "PWR"]},
    {id:"6", label:"6 layers · Signal / GND / Signal / Signal / PWR / Signal", kinds:[S, P, S, S, P, S], names:[, "GND", , , "PWR"]},
    {id:"8", label:"8 layers · Signal / GND / Signal / GND / PWR / Signal / GND / Signal", kinds:[S, P, S, P, P, S, P, S], names:[, "GND", , "GND", "PWR", , "GND"]}
  ].map(p => Object.freeze(p)));
  function preset(id) {
    const p = PRESETS.find(v => v.id === String(id));
    if (!p) throw Error("Unknown layer stack preset " + id + ".");
    return build(p.kinds, p.names);
  }

  // Colours and a finish that a file gives beside its layers: mask and silk {Top, Bottom} as "#rrggbb", plating by name.
  // A layer's own colour stays. The plating has no thickness, as the file gives none.
  function paint(stack, {mask:masks = {}, silk = {}, plating = ""}) {
    for (const {layers} of [stack, ...(stack.substacks || [])]) for (const side of ["Top", "Bottom"]) {
      const top = side === "Top", cu = copperOf({layers}), edge = layers.indexOf(top ? cu[0] : cu.at(-1));
      const of = type => layers.find((l, i) => l.type === type && (top ? i < edge : i > edge)), film = of("Solder Mask");
      if (film && masks[side]) film.color ??= masks[side];
      if (plating && !of("Surface Finish") && (cu.length > 1 || (cu[0].key || "Top") === side)) layers.splice(top ? edge : edge + 1, 0, {...finish(side), material:plating, thickness:0});
      if (silk[side] && !of("Overlay") && film) layers.splice(top ? 0 : layers.length, 0, overlay(side));
      if (silk[side] && of("Overlay")) of("Overlay").color ??= silk[side];
    }
    return stack;
  }

  // What a file that keeps only the fields `kept` of a saved stack leaves out, for the export report: "" for nothing.
  const UNWRITTEN = Object.freeze({color:"layer colours", material:"materials", ink:"silkscreen material", dk:"dielectric constants", df:"loss tangents", dkFreq:"frequency data", dispersion:"frequency data",
    dkTable:"frequency data", glassStyle:"glass and resin", resinPct:"glass and resin", foil:"copper foils", roughness:"copper foils", finish:"surface finish", second:"second surface finish", conductivity:"finish properties", rfLossFactor:"finish properties"});
  function unwritten(stack, kept) {
    const first = stack?.layers?.find(l => l.type === "Surface Finish");
    const has = l => l.type === "Surface Finish" ? [!kept.includes("finish") ? "finish" : l.material !== first.material && "second", ["conductivity", "rfLossFactor"].find(k => l[k] != null)]
      : Object.keys(l).filter(k => l[k] != null && l[k] !== "" && !(k === "material" && isCopper(l))).map(k => k === "material" && l.type === "Overlay" ? "ink" : k);
    const words = [...new Set((stack?.layers || []).flatMap(has).filter(k => !kept.includes(k)).map(k => UNWRITTEN[k]).filter(Boolean))];
    return words.length ? "The layer stack was written without its " + words.join(", ").replace(/, ([^,]*)$/, " and $1") + "." : "";
  }

  // ---- Validation ----
  function cleanLayer(raw, where) {
    if (!obj(raw) || !TYPES.includes(raw.type)) throw Error(where + " has an unknown type.");
    const thickness = Number(raw.thickness);
    if (!Number.isFinite(thickness) || thickness < 0 || thickness > 10) throw Error(where + " has an invalid thickness.");
    if ((isCopper(raw) || raw.type === "Dielectric" || raw.type === "Coverlay" || raw.type === "Adhesive" || raw.type === "Stiffener") && !(thickness > 0)) throw Error(where + " needs a thickness above zero.");
    const layer = {type:raw.type, name:typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : raw.type,
      material:typeof raw.material === "string" ? raw.material.slice(0, 80) : "", thickness:round(thickness)};
    if (typeof raw.materialId === "string" && raw.materialId.trim()) layer.materialId = raw.materialId.trim().slice(0, 64);
    if (raw.type === "Dielectric") layer.dielectric = DIELECTRICS.includes(raw.dielectric) ? raw.dielectric : "Core";
    const wantsDk = hasDkType(raw.type), wantsDf = hasDfType(raw.type);
    for (const [field, low, high] of [["dk", 1, 20], ["df", 0, 1]]) {
      if (raw[field] == null || raw[field] === "") continue;
      const v = Number(raw[field]);
      if (!Number.isFinite(v) || v < low || v > high) throw Error(where + " has an invalid " + (field === "dk" ? "Dk" : "Df") + ".");
      if (field === "dk" ? wantsDk : wantsDf) layer[field] = v;
    }
    if (wantsDf) {
      const dkFreq = num(raw.dkFreq, 0, 1000, 4);
      if (dkFreq != null && dkFreq > 0) layer.dkFreq = dkFreq;
      if (DISPERSION_MODES.includes(raw.dispersion)) layer.dispersion = raw.dispersion;
      const tbl = WaffleStackupMaterials.cleanDkTable(raw.dkTable, layer.df);
      if (tbl) layer.dkTable = tbl;
    }
    if (raw.type === "Dielectric") {
      if (typeof raw.color === "string" && raw.color.trim()) layer.color = raw.color.trim().slice(0, 32);
      if (typeof raw.glassStyle === "string" && raw.glassStyle.trim()) layer.glassStyle = raw.glassStyle.trim().slice(0, 32);
      const rc = num(raw.resinPct, 10, 95, 2);
      if (rc != null) layer.resinPct = rc;
    }
    if ((raw.type === "Solder Mask" || raw.type === "Overlay") && typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)) layer.color = raw.color;
    if (raw.type === "Surface Finish") {
      const cond = num(raw.conductivity, 0, Infinity);
      if (cond != null && cond > 0) layer.conductivity = cond;
      const rf = num(raw.rfLossFactor, 0.5, 5, 4);
      if (rf != null) layer.rfLossFactor = rf;
    }
    if (isCopper(raw)) {
      if (typeof raw.foil === "string" && raw.foil.trim()) layer.foil = raw.foil.trim().slice(0, 32);
      const rough = cleanRoughness(raw.roughness);
      if (rough) layer.roughness = rough;
    }
    return keepUnknown(layer, raw, LAYER_KEYS);
  }
  // Forward compatibility: fields a newer Waffle wrote on the stack or on any row of it (layers, drill
  // pairs, substacks, regions, bends, stiffeners) are carried through normalize (so through
  // every stack edit) unchanged. A stack of a newer version, with a layer type
  // this build doesn't know, or with a fault normalize names can't be read: the board shows a derived
  // stack (stored() is null), unreadable() says why, and every writer refuses (guard), so the saved
  // stack stays untouched.
  const LAYER_KEYS = ["type", "name", "material", "materialId", "thickness", "dielectric", "dk", "df", "dkFreq", "dispersion", "dkTable",
    "glassStyle", "resinPct", "color", "conductivity", "rfLossFactor", "foil", "roughness", "key", "source", "orig", "uid"]; // the last three: editor rows
  function keepUnknown(o, raw, known) {
    for (const k of Object.keys(raw)) if (!known.includes(k) && !Object.hasOwn(o, k) && k !== "__proto__") o[k] = JSON.parse(JSON.stringify(raw[k] ?? null));
    return o;
  }
  const newerStack = raw => obj(raw) && (typeof raw.version === "number" && raw.version > VERSION ||
    [raw, ...(Array.isArray(raw.substacks) ? raw.substacks : [])].some(s => Array.isArray(s?.layers) && s.layers.some(l => obj(l) && typeof l.type === "string" && !TYPES.includes(l.type))));
  // Why the board's saved stack can't be read, as a sentence; "" when it can or there is none.
  function unreadable(doc) {
    const raw = doc?.stackup;
    if (raw == null) return "";
    if (newerStack(raw)) return "This board's layer stack was saved by a newer version of Waffle.";
    try {normalize(raw); return "";}
    catch (error) {return "This board's layer stack can't be read: " + error.message;} // silent: probe (the caller says it)
  }
  function refusalOf(doc) {
    const why = unreadable(doc);
    return why && why + " This version can't change it; it shows a stack derived from the board and keeps the saved one unchanged.";
  }
  function guard(doc) {
    const why = refusalOf(doc);
    if (why) throw Object.assign(Error(why), {quiet:true});
  }
  // Problems with the order of layers, as sentences. Empty when valid.
  // A substack (minCopper 1) may be a single-sided flex.
  const ONE_LAYER = "A board needs at least two copper layers. For a one-layer flex, give its board region a flex substack with one copper layer.";
  function problems(layers, minCopper = 2) {
    const out = [], idx = layers.map((l, i) => isCopper(l) ? i : -1).filter(i => i >= 0);
    if (idx.length < minCopper) out.push(minCopper > 1 ? ONE_LAYER : "A substack needs at least one copper layer.");
    if (idx.length > MAX_COPPER) out.push("Waffle supports at most " + MAX_COPPER + " copper layers.");
    if (!idx.length) return out;
    const first = idx[0], last = idx.at(-1);
    layers.forEach((l, i) => {
      if (l.type === "Dielectric" && idx.length > 1 && (i < first || i > last)) out.push(l.name + ": dielectric layers belong between copper layers.");
      if (!isCopper(l) && !INSULATING.has(l.type) && i > first && i < last) out.push(l.name + ": " + l.type.toLowerCase() + " layers belong outside the copper layers.");
    });
    for (let k = 1; k < idx.length; k++) {
      if (!layers.slice(idx[k - 1] + 1, idx[k]).some(l => INSULATING.has(l.type)))
        out.push(layers[idx[k - 1]].name + " and " + layers[idx[k]].name + " need a dielectric between them.");
    }
    return out;
  }
  function finishStack(stack) {
    const n = stack.layers.filter(isCopper).length;
    let i = 0;
    for (const l of stack.layers) if (isCopper(l)) l.key = keyAt(i++, n);
    return stack;
  }
  function cleanPairs(list, keys) {
    const out = [], seen = new Set();
    for (const p of Array.isArray(list) ? list : []) {
      if (!obj(p) || !keys.includes(p.from) || !keys.includes(p.to) || p.from === p.to) continue;
      const [from, to] = copperIndex(p.from) < copperIndex(p.to) ? [p.from, p.to] : [p.to, p.from];
      if (seen.has(from + "|" + to)) continue;
      seen.add(from + "|" + to); out.push(keepUnknown({from, to}, p, ["from", "to"]));
    }
    return out;
  }
  function cleanBackdrillPairs(list, keys) {
    const out = [], seen = new Set();
    if (!keys.length) return out;
    const top = keys[0], bottom = keys.at(-1);
    for (const p of Array.isArray(list) ? list : []) {
      if (!obj(p)) continue;
      const side = p.side === "bottom" || p.from === "bottom" || p.from === bottom ? "bottom" : "top";
      const stop = p.toLayer ?? p.stopLayer ?? p.to;
      if (!keys.includes(stop)) continue;
      // Stop layer cannot be the outer layer the tool enters from (nothing removed).
      if (side === "top" ? stop === top : stop === bottom) continue;
      const id = side + "|" + stop;
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = {side, toLayer:stop};
      const sm = num(p.stubMax, 0, 10, 4); if (sm != null) entry.stubMax = sm;
      const ov = num(p.oversize, 0, 5, 4); if (ov != null) entry.oversize = ov;
      const dia = num(p.diameter, 0, 10, 4); if (dia != null && dia > 0) entry.diameter = dia;
      out.push(keepUnknown(entry, p, ["side", "from", "to", "toLayer", "stopLayer", "stubMax", "oversize", "diameter"]));
    }
    return out.sort((a, b) => (a.side === "bottom" ? 1 : 0) - (b.side === "bottom" ? 1 : 0) || copperIndex(a.toLayer) - copperIndex(b.toLayer));
  }
  // A clean copy of a stored stack. Throws a readable Error when it is unusable.
  function normalize(raw) {
    if (!obj(raw) || !Array.isArray(raw.layers)) throw Error("The layer stack is not readable.");
    if (raw.version != null && raw.version !== VERSION) throw Error("This layer stack was saved by a newer version of Waffle.");
    const layers = raw.layers.map((l, i) => cleanLayer(l, "Layer " + (i + 1))), issues = problems(layers);
    if (issues.length) throw Error(issues[0]);
    const stack = finishStack({version:VERSION, layers, drillPairs:[]});
    const cuKeys = stack.layers.filter(isCopper).map(l => l.key);
    stack.drillPairs = cleanPairs(raw.drillPairs, cuKeys);
    const bdPairs = cleanBackdrillPairs(raw.backdrillPairs, cuKeys);
    if (bdPairs.length) stack.backdrillPairs = bdPairs;
    if (typeof raw.source === "string") stack.source = raw.source.slice(0, 40);
    Object.assign(stack, cleanExtras(raw, stack));
    return keepUnknown(stack, raw, STACK_KEYS);
  }

  // ---- Rigid-flex and impedance extras ----
  const str = (v, max = 80) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  const pt = p => Array.isArray(p) && p.length === 2 && p.every(v => Number.isFinite(+v) && Math.abs(v) < 1e8);
  function cleanSubstack(raw, n, keys, master) {
    const name = str(raw?.name) || "Substack " + (n + 2);
    if (!obj(raw) || !Array.isArray(raw.layers)) throw Error(name + " is not readable.");
    const layers = raw.layers.map((l, i) => {
      const c = cleanLayer(l, name + ": layer " + (i + 1));
      if (!isCopper(c)) return c;
      if (!keys.includes(l.key)) throw Error(name + ": copper layer " + (c.name || i + 1) + " must share a copper layer of the main stack.");
      const m = master.find(x => x.key === l.key);
      return keepUnknown({type:m.type, name:m.name, material:m.material, thickness:m.thickness, key:l.key,
        ...(m.foil ? {foil:m.foil} : null), ...(m.roughness ? {roughness:JSON.parse(JSON.stringify(m.roughness))} : null)}, l, LAYER_KEYS);
    });
    const issue = problems(layers, 1)[0];
    if (issue) throw Error(name + ": " + issue);
    const ck = layers.filter(isCopper).map(l => copperIndex(l.key));
    if (ck.some((v, i) => i && v <= ck[i - 1])) throw Error(name + ": shared copper layers must keep the main stack order.");
    return keepUnknown({id:str(raw.id, 64) || "substack-" + (n + 1), name, flex:!!raw.flex, layers}, raw, ["id", "name", "flex", "layers"]);
  }
  const PROFILE_TYPES = ["single", "diff", "cpw", "cpw-diff"];
  const SOLVER_QUALITIES = Object.freeze(["fast", "normal", "fine"]);
  const FIELD_STEPS = ["fixed", "gap", "pin-width", "legacy"];
  function cleanField(raw) {
    if (!obj(raw) || typeof raw.sig !== "string" || !raw.sig || raw.sig.length > 512) return null;
    const width = num(raw.width, 1e-4, 100), z = num(raw.z, 0.1, 1e4), eeff = num(raw.eeff, 0.5, 100), delayVal = num(raw.delay, 0.1, 100);
    if (width == null || z == null || eeff == null || delayVal == null) return null;
    const out = {
      sig:raw.sig,
      quality:SOLVER_QUALITIES.includes(raw.quality) ? raw.quality : "normal",
      width:round(width, 4),
      solved:!!raw.solved,
      z:round(z, 4),
      eeff:round(eeff, 5),
      delay:round(delayVal, 5)
    };
    if (FIELD_STEPS.includes(raw.step)) out.step = raw.step;
    for (const [f, lo, hi, d] of /** @type {const} */ ([
      ["gap", 1e-4, 100, 4], ["ground", 1e-4, 100, 4],
      ["z0", 0.1, 1e4, 4], ["zodd", 0.1, 1e4, 4], ["zeven", 0.1, 1e4, 4], ["zdiff", 0.1, 1e4, 4], ["zcommon", 0.1, 1e4, 4],
      ["eeffOdd", 0.5, 100, 5], ["eeffEven", 0.5, 100, 5], ["delayOdd", 0.1, 100, 5], ["delayEven", 0.1, 100, 5],
      ["kb", -10, 10, 6], ["kf", -10, 10, 6], ["kfPsPerMm", -100, 100, 6],
      ["c", 0, 1e4, 5], ["l", 0, 1e4, 5], ["cm", -1e4, 1e4, 5], ["lm", -1e4, 1e4, 5]
    ])) {
      const v = num(raw[f], lo, hi);
      if (v != null) out[f] = round(v, d);
    }
    if (obj(raw.loss)) {
      const cond = num(raw.loss.conductor ?? raw.loss.alpha_c, 0, 1e4);
      const diel = num(raw.loss.dielectric ?? raw.loss.alpha_d, 0, 1e4);
      const fGHz = num(raw.loss.fGHz, 1e-6, 1e4) ?? 1;
      if (cond != null && diel != null) {
        const tot = num(raw.loss.total, 0, 2e4) ?? (cond + diel);
        out.loss = {fGHz:round(fGHz, 4), conductor:round(cond, 6), dielectric:round(diel, 6), total:round(tot, 6)};
      }
    }
    if (obj(raw.mesh)) {
      const nx = num(raw.mesh.nx, 1, 1e6), ny = num(raw.mesh.ny, 1, 1e6), nodes = num(raw.mesh.nodes, 1, 1e9), iterations = num(raw.mesh.iterations, 0, 1e7);
      if (nx != null && ny != null) out.mesh = {nx:Math.round(nx), ny:Math.round(ny), nodes:Math.round(nodes ?? nx * ny), iterations:Math.round(iterations ?? 0)};
    }
    const ms = num(raw.ms, 0, 1e7);
    if (ms != null) out.ms = Math.round(ms);
    if (Array.isArray(raw.warnings) && raw.warnings.length) {
      const ws = raw.warnings.filter(w => typeof w === "string" && w.trim()).slice(0, 6).map(w => w.trim().slice(0, 200));
      if (ws.length) out.warnings = ws;
    }
    return out;
  }
  function cleanProfile(raw, n, keys) {
    if (!obj(raw)) return null;
    const p = {id:str(raw.id, 64) || "profile-" + (n + 1), name:str(raw.name) || "Profile " + (n + 1), type:PROFILE_TYPES.includes(raw.type) ? raw.type : "single",
      target:num(raw.target, 1, 1000) ?? 50, tolerance:num(raw.tolerance, 0, 100) ?? 10, layers:{}};
    const win = num(raw.window, 0, 100);
    if (win != null) p.window = win;
    if (raw.policy === "fab") p.policy = "fab";
    if (raw.solver === "field-solver") p.solver = "field-solver";
    if (SOLVER_QUALITIES.includes(raw.solverQuality)) p.solverQuality = raw.solverQuality;
    const freq = num(raw.freq, 1e-4, 1000);
    if (freq != null) p.freq = round(freq, 4);
    if (DISPERSION_MODES.includes(raw.dispersion)) p.dispersion = raw.dispersion;
    const neck = obj(raw.neck) ? num(raw.neck.maxLength, 0, 1000) : null;
    if (neck != null) p.neck = {maxLength:neck};
    if (str(raw.stack, 64)) p.stack = str(raw.stack, 64);
    for (const [k, e] of Object.entries(obj(raw.layers) ? raw.layers : {})) {
      if (!keys.includes(k) || !obj(e)) continue;
      const ref = Array.isArray(e.reference) ? e.reference : [];
      const out = {enabled:e.enabled !== false, reference:[keys.includes(ref[0]) ? ref[0] : null, keys.includes(ref[1]) ? ref[1] : null], etch:num(e.etch, 0, 100) ?? 0};
      for (const f of ["width", "gap", "ground"]) {const v = num(e[f], 1e-4, 100); if (v != null && v > 0) out[f] = v;}
      if (!Array.isArray(e.reference)) delete out.reference;
      if (p.solver === "field-solver" && e.field) {
        const cf = cleanField(e.field);
        if (cf) out.field = cf;
      }
      p.layers[k] = out;
    }
    return p;
  }
  // The stack's board regions, bend lines or free-standing stiffeners (rigid-flex.js) as every reader and edit
  // takes them, each in its place in the list: null for a row without a usable shape. An id is missing or
  // repeated only in a damaged or merged file: such a row gets one that no other row was saved with.
  const FLEX_ROWS = {regions:cleanRegion, bends:cleanBend, stiffeners:cleanStiffener};
  function flexRows(key, list) {
    const rows = (Array.isArray(list) ? list : []).map((r, i) => obj(r) ? FLEX_ROWS[key](r, i) : null);
    const saved = new Set(list?.map?.(r => str(r?.id, 64))), seen = new Set();
    let fixed = false;
    rows.forEach((row, i) => {
      if (!row) return;
      const own = str(list[i].id, 64);
      if (!own || seen.has(own)) {while (saved.has(row.id)) row.id += "-2"; saved.add(row.id);}
      seen.add(row.id);
      if (key !== "regions") return;
      row.name ||= row.id;
      // One region at most stays flat (rigid-flex.js fixRegion).
      if (row.fixed && fixed) delete row.fixed;
      fixed ||= !!row.fixed;
    });
    return rows;
  }
  const cleanFlex = (key, raw) => flexRows(key, [raw])[0];
  // rows, to be stored in place of saved, with the saved rows this version cannot read, each in its place.
  function keepUnread(key, saved, rows) {
    flexRows(key, saved).forEach((r, i) => {if (!r && saved[i] != null) rows.splice(i, 0, JSON.parse(JSON.stringify(saved[i])));});
    return rows;
  }
  function cleanRegion(r, i) {
    if (!Array.isArray(r.points) || r.points.length < 3 || !r.points.every(pt)) return null;
    return keepUnknown({id:str(r.id, 64) || "region-" + (i + 1), name:str(r.name) || "", stack:str(r.stack, 64) || "main", ...(r.fixed ? {fixed:true} : null), points:r.points.map(q => [+q[0], +q[1]])},
      r, ["id", "name", "stack", "fixed", "points"]);
  }
  // Waffle 0.8.8 and earlier read a saved fold of -90 as 270, and wrote it so to proposals and other files of plain values.
  const foldAngle = v => !Number.isFinite(v) ? 90 : v > 180 && v < 360 ? round(v - 360, 9) : Math.max(-180, Math.min(180, v));
  function cleanBend(b, i) {
    if (!pt(b.a) || !pt(b.b) || +b.a[0] === +b.b[0] && +b.a[1] === +b.b[1]) return null;
    return keepUnknown({id:str(b.id, 64) || "bend-" + (i + 1), name:str(b.name) || "Bend " + (i + 1),
      a:[+b.a[0], +b.a[1]], b:[+b.b[0], +b.b[1]], angle:foldAngle(+b.angle),
      radius:+b.radius > 0 && +b.radius <= 1000 ? +b.radius : 1, width:+b.width >= 0 && +b.width <= 1000 ? +b.width : 0, dynamic:!!b.dynamic,
      ...(Number.isInteger(+b.order) && +b.order >= 1 && +b.order <= 99 ? {order:+b.order} : {})},
      b, ["id", "name", "a", "b", "angle", "radius", "width", "dynamic", "order"]);
  }
  function cleanStiffener(s, i) {
    const thickness = num(s.thickness, 1e-3, 10);
    if (!Array.isArray(s.points) || s.points.length < 3 || !s.points.every(pt) || !thickness || !["Top", "Bottom"].includes(s.side)) return null;
    return keepUnknown({id:str(s.id, 64) || "stiffener-" + (i + 1), name:str(s.name) || "Stiffener " + (i + 1), side:s.side, material:str(s.material) || FLEX.stiffener.material,
      thickness:round(thickness), points:s.points.map(q => [+q[0], +q[1]])}, s, ["id", "name", "side", "material", "thickness", "points"]);
  }
  function cleanExtras(raw, stack) {
    const out = {}, cu = copperOf(stack), keys = cu.map(l => l.key);
    if (obj(raw.main) && (str(raw.main.name) || raw.main.flex)) out.main = keepUnknown({name:str(raw.main.name) || "Main", flex:!!raw.main.flex}, raw.main, ["name", "flex"]);
    if (Array.isArray(raw.substacks) && raw.substacks.length) {
      const subs = raw.substacks.map((s, i) => cleanSubstack(s, i, keys, cu)), ids = new Set(["main"]);
      for (const s of subs) {while (ids.has(s.id)) s.id += "-2"; ids.add(s.id);}
      out.substacks = subs;
    }
    const ids = new Set(["main", ...(out.substacks || []).map(s => s.id)]);
    for (const key of Object.keys(FLEX_ROWS)) {
      const rows = flexRows(key, raw[key]).filter(Boolean);
      if (rows.length) out[key] = rows;
    }
    for (const r of out.regions || []) if (!ids.has(r.stack)) r.stack = "main";
    if (Array.isArray(raw.impedanceProfiles) && raw.impedanceProfiles.length) {
      const seen = new Set();
      out.impedanceProfiles = raw.impedanceProfiles.map((p, i) => cleanProfile(p, i, keys)).filter(p => p && !seen.has(p.id) && seen.add(p.id));
      for (const p of out.impedanceProfiles) if (p.stack && !ids.has(p.stack)) delete p.stack;
      if (!out.impedanceProfiles.length) delete out.impedanceProfiles;
    }
    if (Array.isArray(raw.materials) && raw.materials.length) {
      const mats = WaffleStackupMaterials.cleanCustomMaterials(raw.materials);
      if (mats.length) out.materials = mats;
    }
    return out;
  }
  // Puts back into stack, planned for a board whose saved stack is raw, what a reader leaves out of it: the rows this version
  // cannot read, and the substack a region or profile names although the board does not have it (rigid-flex.js unplaced).
  function keepSaved(stack, raw) {
    const named = [raw, stack].flatMap(s => ["main", ...(Array.isArray(s?.substacks) ? s.substacks : []).map(x => x?.id)]);
    for (const key of ["regions", "impedanceProfiles"]) for (const r of Array.isArray(raw?.[key]) ? raw[key] : []) {
      const row = r?.stack && !named.includes(r.stack) && stack[key]?.find(x => x.id === r.id);
      if (row && (row.stack || "main") === "main") row.stack = r.stack;
    }
    for (const key of Object.keys(FLEX_ROWS)) {
      const rows = keepUnread(key, raw?.[key], stack[key] || []);
      if (rows.length) stack[key] = rows;
    }
    return stack;
  }
  const EXTRAS = ["main", "substacks", "regions", "bends", "stiffeners", "impedanceProfiles", "materials"];
  const STACK_KEYS = ["version", "layers", "drillPairs", "backdrillPairs", "source", "derived", ...EXTRAS];
  // Copy of the extras with copper keys renamed by `target` (null drops a key).
  function remapExtras(stack, target) {
    const out = {};
    for (const k of EXTRAS) if (stack[k] != null) out[k] = JSON.parse(JSON.stringify(stack[k]));
    for (const s of out.substacks || []) {
      s.layers = s.layers.filter(l => !isCopper(l) || target(l.key)).map(l => isCopper(l) ? {...l, key:target(l.key)} : l);
      // A dropped shared layer can leave dielectrics outside the copper; remove them.
      const a = s.layers.findIndex(isCopper), b = s.layers.length - 1 - [...s.layers].reverse().findIndex(isCopper);
      if (a >= 0) s.layers = s.layers.filter((l, i) => l.type !== "Dielectric" || (i > a && i < b));
    }
    for (const p of out.impedanceProfiles || []) {
      const layers = {};
      for (const [k, e] of Object.entries(p.layers)) {
        const t = target(k);
        if (!t) continue;
        if (e.reference) e.reference = e.reference.map(r => r == null ? null : target(r) || null);
        layers[t] = e;
      }
      p.layers = layers;
    }
    return out;
  }
  // The stack of the board lying on its other side, as every reader takes it: layer(key) names the copper there (model.js
  // boardTransform). Regions and bend lines stay where they are drawn.
  function turnedOver(stack, layer) {
    const other = {Top:"Bottom", Bottom:"Top"}, swap = name => name.replace(/^(Top|Bottom)\b/, side => other[side]);
    const out = {...stack, ...remapExtras(stack, layer)}, over = rows => rows.map(l => ({...l, name:swap(l.name)})).reverse();
    out.layers = over(stack.layers.map(l => isCopper(l) ? {...l, key:layer(l.key)} : l));
    for (const s of out.substacks || []) s.layers = over(s.layers);
    out.drillPairs = (stack.drillPairs || []).map(p => ({...p, from:layer(p.to), to:layer(p.from)}));
    if (stack.backdrillPairs) out.backdrillPairs = stack.backdrillPairs.map(p => ({...p, side:p.side === "bottom" ? "top" : "bottom", toLayer:layer(p.toLayer)}));
    for (const b of out.bends || []) b.angle = -b.angle;
    for (const s of out.stiffeners || []) s.side = other[s.side];
    for (const p of out.impedanceProfiles || []) for (const e of Object.values(p.layers)) e.reference?.reverse();
    return out;
  }
  // Every substack, the main (master) stack first, as {id, name, flex, layers}.
  function substacks(stackOrDoc, defs) {
    const stack = stackOrDoc?.layers ? stackOrDoc : get(stackOrDoc, defs);
    return [{id:"main", name:stack.main?.name || (stack.substacks?.length ? "Rigid" : "Main"), flex:!!stack.main?.flex, layers:stack.layers, main:true},
      ...(stack.substacks || []).map(s => ({...s, layers:s.layers.map(l => isCopper(l) ? {...stack.layers.find(m => m.key === l.key), key:l.key} : l)}))];
  }
  // The copper a flex substack shares unless told otherwise: the two neighbouring layers in the middle of the stack,
  // so that the rigid parts have the same layers on both sides of the flex.
  const flexCopper = cu => cu.slice(Math.max(0, (cu.length >> 1) - 1), (cu.length >> 1) + 1);
  // A flex substack sharing the given master copper keys: coverlay, adhesive,
  // copper, polyimide core, ... mirrored at the bottom.
  function flexLayers(keys, master) {
    const out = [{type:"Coverlay", name:"Top Coverlay", ...FLEX.coverlay}, {type:"Adhesive", name:"Top Coverlay Adhesive", ...FLEX.adhesive}];
    keys.forEach((k, i) => {
      const m = master.find(l => l.key === k) || {type:"Signal", name:k, material:"Copper", thickness:OZ / 2};
      out.push({type:m.type, name:m.name, material:"Copper", thickness:m.thickness, key:k});
      if (i < keys.length - 1) out.push({type:"Dielectric", name:"Polyimide " + (i + 1), dielectric:"Core", ...FLEX.core});
    });
    out.push({type:"Adhesive", name:"Bottom Coverlay Adhesive", ...FLEX.adhesive}, {type:"Coverlay", name:"Bottom Coverlay", ...FLEX.coverlay});
    return out;
  }

  const UNASSIGNED_PLANE = "(plane)";
  const GENERIC_PLANE_RE = /^(?:internal[\s_-]*)?plane(?:[\s_-]*\d*)?$/i;
  const isReferenceNet = net => typeof net === "string" && net.length > 0 && net !== UNASSIGNED_PLANE;
  // Return copper, after Altium's Return Path rule: fills, regions and polygon pours on Signal or
  // Plane layers, never a layer for being adjacent. copperFill(i): a board object that is copper over
  // an area of its layer. referenceCopper(pours, items, isNet, outline): the layers that carry poured
  // regions or such objects of a net isNet accepts (a reference net: a supply or ground,
  // WaffleNetIntent.isSupply); given the board outline, only those where that copper is plane-like:
  // it covers at least half the outline's area (a poured region counts as its polygon, else its bounds),
  // so that a small supply island leaves a routing layer no reference (a track over such copper for
  // most of its length still takes it as its own: WaffleSI.nominalRefs). With no outline, any area counts.
  // references(layers, key, copper): [above, below], on each side of copper layer key the first copper
  // layer outward that is a Plane layer or in copper, null for none.
  const copperFill = i => (i.kind === "polygon" ? !(i.cutout || i.shelved || i.keepout) : (i.kind === "track" || i.kind === "graphic") && !!i.fill && i.closed !== false && !i.keepout) &&
    globalThis.WafflePackedBoard.pointCount(i) >= 3;
  function referenceCopper(pours, items, isNet, outline) {
    const area = new Map(), drawn = new Set(), add = (k, a) => area.set(k, (area.get(k) || 0) + a);
    const P = globalThis.WafflePCBPours;
    const flatArea = q => { let a = 0; for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) a += q[j] * q[i + 1] - q[i] * q[j + 1]; return Math.abs(a) / 2; };
    const regionArea = r => {
      if (P?.contours) {
        try {
          const rings = P.contours(r);
          if (rings?.length) { let a = flatArea(rings[0]); for (let k = 1; k < rings.length; k++) a -= flatArea(rings[k]); return Math.max(0, a); }
        } catch { /* silent: probe (fall back to bounds) */ }
      }
      return r.bounds ? (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1]) : 0;
    };
    for (const i of items || []) if (i.layer && copperFill(i) && isNet(i.net || "")) { add(i.layer, Math.abs(WaffleBoardShape.polyArea(i.points))); drawn.add(i.id); }
    for (const r of pours || []) if (r?.layer && isNet(r.net || "") && !drawn.has(r.polygon)) add(r.layer, regionArea(r));
    const half = outline?.length > 2 ? Math.abs(WaffleBoardShape.polyArea(outline)) / 2 : 0;
    return new Set([...area].filter(([, a]) => a >= half).map(([k]) => k));
  }
  function references(layers, key, copper) {
    const cu = layers.filter(isCopper), at = cu.findIndex(l => l.key === key);
    const find = step => { for (let j = at + step; j >= 0 && j < cu.length; j += step) if (cu[j].type === "Plane" || copper.has(cu[j].key)) return cu[j].key; return null; };
    return at < 0 ? [null, null] : [find(-1), find(1)];
  }
  function boardNets(doc) {
    const nets = new Set();
    for (const i of doc?.items || []) {
      if (i.net) nets.add(i.net);
      if (i.kind === "part" && i.pinNets) for (const n of Object.values(i.pinNets)) if (n) nets.add(n);
    }
    for (const r of WaffleCopper.regions(doc)) if (r.net) nets.add(r.net);
    return nets;
  }
  function planeNetFromLabel(raw, getBoardNets) {
    const name = String(raw || "").trim();
    if (!name || GENERIC_PLANE_RE.test(name)) return null;
    const nets = getBoardNets();
    if (nets.has(name)) return name;
    const inners = [];
    for (const m of name.matchAll(/\(([^)]+)\)/g)) { const s = m[1].trim(); if (s) inners.push(s); }
    const stripped = name
      .replace(/^plane(?:[_\s]+|-(?!\d))/i, "")
      .replace(/[_\-\s]+plane$/i, "")
      .replace(/([_\s]+)plane(?=[_\s]+)/ig, "$1")
      .trim()
      .replace(/\s+/g, " ");
    for (const c of [...inners, stripped]) if (c && nets.has(c)) return c;
    return null;
  }
  // Net assigned to a negative Plane layer: matched from its stackup/board label against
  // existing board nets, or from single-net poured regions on the layer, or the net the source
  // file assigned the plane (rec.planeNet: Altium's PLANE<n>NETNAME) while the board still has
  // that net; else UNASSIGNED_PLANE. The name comes first: it is how a plane is assigned in Waffle.
  function planeNet(doc, defs, key, layerRec, extra) {
    const rec = layerRec ?? get(doc, defs).layers.find(l => l.key === key);
    const getBoardNets = extra?.getBoardNets ?? (() => boardNets(doc));
    const primary = String(rec?.name || "").trim();
    const fromPrimary = planeNetFromLabel(primary, getBoardNets);
    if (fromPrimary) return fromPrimary;
    const fallback = String(doc?.layerNames?.[key] || "").trim();
    if (fallback && fallback !== primary) {
      const fromFallback = planeNetFromLabel(fallback, getBoardNets);
      if (fromFallback) return fromFallback;
    }
    const pours = extra?.pours ?? WaffleCopper.regions(doc).filter(r => r.layer === key);
    if (pours.length) {
      const pourNets = [...new Set(pours.map(r => r.net).filter(Boolean))];
      if (pourNets.length === 1) return pourNets[0];
    }
    const stored = String(rec?.planeNet || "").trim();
    return stored && getBoardNets().has(stored) ? stored : UNASSIGNED_PLANE;
  }

  // ---- Reading a document ----
  const parts = doc => (doc?.items || []).filter(i => i.kind === "part");
  function footprints(doc, defs) {
    const seen = new Set(), out = [];
    for (const p of parts(doc)) {
      const def = defs?.get?.(p.def);
      if (def?.footprint && !seen.has(def)) {seen.add(def); out.push(def);}
    }
    return out;
  }
  // Every reader of a board without a stored stack derives it, several times per edit. The undo
  // journal shows when the edits since the last scan kept every changed item's layers and footprint.
  const innerMemo = new WeakMap();
  const sameLayers = (was, i) => was.layer === i.layer && was.fromLayer === i.fromLayer && was.toLayer === i.toLayer && was.def === i.def;
  function deepestInner(doc, defs, index) {
    let deepest = 0;
    const see = o => {for (const k of [o.layer, o.fromLayer, o.toLayer]) {const n = copperIndex(k); if (n > 0 && n < 127) deepest = Math.max(deepest, n);}};
    const U = globalThis.WaffleJournal, v = doc?.items ? U?.documentVersions?.(doc) : null, m = v && innerMemo.get(doc);
    if (m && m.items === doc.items && m.length === doc.items.length && m.defs === defs && m.library === v.library && m.pours === v.pours &&
        m.outer === v.outer && m.seq >= v.floor && m.seq <= v.seq && (m.seq === v.seq || U.onlyRecordedItemUpdates?.(doc, m.seq, sameLayers))) {
      m.seq = v.seq;
      return m.value;
    }
    const used = new Set();
    if (index?.board === doc && index.defs === defs) {
      for (const l of index.stackLayers.keys()) if (l > 0 && l < 127) deepest = Math.max(deepest, l);
      for (const id of index.footprintIds.keys()) used.add(id);
    } else for (const item of doc?.items || []) {
      see(item);
      if (item.kind === "part") used.add(item.def);
    }
    for (const id of used) {
      const fp = defs?.get?.(id)?.footprint;
      fp?.pads?.forEach(see); fp?.shapes?.forEach(see);
    }
    for (const r of WaffleCopper.regions(doc)) see(r);
    if (v) innerMemo.set(doc, {items: doc.items, length: doc.items.length, defs, library: v.library, pours: v.pours, outer: v.outer, seq: v.seq, value: deepest});
    return deepest;
  }
  // The stack of a board that stores none, as thick as the board says it is (doc.thickness, from a file
  // that gives only the total).
  function derive(doc, defs, index) {
    const stack = build(Array(deepestInner(doc, defs, index) + 2).fill("Signal"), [], doc?.thickness);
    stack.derived = true;
    return stack;
  }
  // The stored stack, or null when there is none (or it cannot be read).
  function stored(doc) {
    if (doc?.stackup == null) return null;
    try {return normalize(doc.stackup);} catch {return null;}
  }
  const get = (doc, defs, index) => stored(doc) || derive(doc, defs, index);
  // The colour of the board's solder mask as "#rrggbb", or null where its stack states none. Both sides count as the top one.
  const maskColor = doc => stored(doc)?.layers.find(l => l.type === "Solder Mask" && l.color)?.color || null;
  // The colours a board is drawn in, as "#rrggbb": mask, print of each side, finish of the bare copper and core, and whether
  // the mask is matte. picked: colours that stand in for those of the stack. null: the stack does not say, and print is white.
  function boardColors(doc, picked = {}) {
    const layers = stored(doc)?.layers || [], of = type => layers.find(l => l.type === type), words = l => l ? [l.material, l.color].join(" ") : "";
    const mask = picked.mask || layers.find(l => l.type === "Solder Mask" && l.color)?.color || null, M = WaffleStackupMaterials;
    const suits = mask && [1, 3, 5].every(i => parseInt(mask.slice(i, i + 2), 16) > 160) ? M.PRINTS[1][1] : null, top = layers.findIndex(isCopper), finish = of("Surface Finish");
    const print = own => picked.silk || layers.find((l, i) => l.type === "Overlay" && own(i))?.color || suits;
    const core = layers.filter(l => l.type === "Dielectric").reduce((a, l) => a?.thickness >= l.thickness ? a : l, null);
    return {mask, matte:!picked.mask && /matt/i.test(words(of("Solder Mask"))), silk:{Top:print(i => i < top), Bottom:print(i => i > top)},
      finish:picked.finish || M.finishColor(words(finish)) || M.finishColor(finish?.name || ""), core:M.coreColor(words(core))};
  }
  const copperOf = stack => stack.layers.filter(isCopper);
  // Names of the layers only a flexible circuit has: coverlay, and dielectric whose material or colour is polyimide.
  const flexMaterials = stack => stack.layers.filter(l => l.type === "Coverlay" || l.type === "Dielectric" && /polyimide|kapton/i.test(l.material + " " + (l.color || ""))).map(l => l.name);
  const copperLayers = (doc, defs, index) => copperOf(get(doc, defs, index)).map(l => l.key);
  // The layers a caller may name on a board. key(name): the board's key, null for no layer of it; a layer an object of the
  // board already carries is its own key, so an object read from the board goes back on its layer. read(name, what): the
  // key, or an error that lists the layers.
  function layerNames(doc, defs) {
    const copper = copperLayers(doc, defs);
    let carried = null;
    const key = name => WaffleLayers.boardKey(name, copper) ?? ((carried ??= new Set(doc.items.map(i => i.layer))).has(name) ? name : null);
    return {key, read(name, what = "layer") {
      const k = key(name);
      if (!k) throw Error(what + " " + JSON.stringify(name) + " is no layer of " + doc.name + ". Its layers: " +
        WaffleLayers.keys(copper).filter(k => !/^Mechanical \d+$/.test(k)).join(", ") + ", Mechanical 2 to Mechanical 32.");
      return k;
    }};
  }
  const total = stack => round(sum(stack.layers.map(l => l.thickness)));
  const thickness = (doc, defs, stack = get(doc, defs)) => total(stack);
  function layerDepths(stack) {
    let depth = 0;
    return stack.layers.map(row => {
      const z = depth;
      depth += row.thickness;
      return {row, z, end: depth};
    });
  }

  const SIDES = {Silk:["Overlay", "Top"], "Bottom silk":["Overlay", "Bottom"], "Top mask":["Solder Mask", "Top"],
    "Bottom mask":["Solder Mask", "Bottom"], "Top paste":["Paste", "Top"], "Bottom paste":["Paste", "Bottom"]};
  // Physical facts about one Waffle layer key, with the Gerber X2 file function
  // (TF.FileFunction) a fabrication exporter would write for it.
  function layerInfo(doc, key, defs, stack = get(doc, defs)) {
    const list = stack.layers, cu = copperOf(stack);
    const at = l => round(sum(list.slice(0, list.indexOf(l)).map(v => v.thickness)));
    const n = cu.findIndex(l => l.key === key);
    if (n >= 0) {
      const l = cu[n], side = n === 0 ? "Top" : n === cu.length - 1 ? "Bottom" : "Inner";
      return {key, name:l.name, type:l.type, material:l.material, thickness:l.thickness, weight:weight(l.thickness),
        copper:true, number:n + 1, count:cu.length, side, z:at(l), stackIndex:list.indexOf(l),
        fileFunction:"Copper,L" + (n + 1) + "," + (side === "Inner" ? "Inr" : side === "Top" ? "Top" : "Bot") + "," + (l.type === "Plane" ? "Plane" : "Signal"),
        filePolarity:"Positive"};
    }
    const flexKey = /^(Top|Bottom) (coverlay|stiffener)$/.exec(key || "");
    if (flexKey) {
      const [, side, what] = flexKey, type = what === "coverlay" ? "Coverlay" : "Stiffener", x2 = side === "Top" ? "Top" : "Bot";
      const subs = substacks(stack), hit = subs.map(s => {const c = s.layers.findIndex(isCopper), d = s.layers.length - 1 - [...s.layers].reverse().findIndex(isCopper);
        return (side === "Top" ? s.layers.slice(0, c) : s.layers.slice(d + 1)).find(l => l.type === type);}).find(Boolean)
        || (type === "Stiffener" && stack.stiffeners?.find(l => l.side === side));
      if (!hit) return null;
      // X2 has Coverlay (2021+ spec); stiffeners have no file function, so Other.
      return {key, name:hit.name, type, material:hit.material || "", thickness:hit.thickness, copper:false, side, stackIndex:-1,
        fileFunction:type === "Coverlay" ? "Other,Coverlay" + x2 : "Other,Stiffener" + x2, filePolarity:"Positive"};
    }
    const fixed = SIDES[key];
    if (!fixed) return null;
    const [type, side] = fixed, x2 = side === "Top" ? "Top" : "Bot";
    const fileFunction = (type === "Overlay" ? "Legend" : type === "Solder Mask" ? "Soldermask" : "Paste") + "," + x2;
    const filePolarity = type === "Solder Mask" ? "Negative" : "Positive";
    const outer = side === "Top" ? list.slice(0, list.indexOf(cu[0])) : list.slice(list.indexOf(cu.at(-1)) + 1);
    const l = type === "Paste" ? null : (side === "Top" ? [...outer].reverse() : outer).find(v => v.type === type);
    return {key, name:l?.name || (side + " " + type), type, material:l?.material || "", thickness:l?.thickness || 0, copper:false, side,
      z:l ? at(l) : side === "Top" ? 0 : total(stack), stackIndex:l ? list.indexOf(l) : -1, fileFunction, filePolarity};
  }

  // ---- Drill pairs ----
  const nonPlated = o => o.drill > 0 && (o.plated === false || o.layer === "Mechanical" || o.drill >= Math.min(o.w ?? o.diameter ?? Infinity, o.h ?? o.diameter ?? Infinity));
  function pairName(stack, from, to) {
    const name = k => copperOf(stack).find(l => l.key === k)?.name || k;
    return name(from) + " - " + name(to);
  }
  // Every hole span: Altium's drill pairs. Through (Top to Bottom) always
  // comes first; blind spans touch one outer layer, buried spans none.
  function drillPairs(doc, defs, stack = get(doc, defs)) {
    const keys = copperOf(stack).map(l => l.key), top = keys[0], bottom = keys.at(-1);
    const pairs = new Map();
    function entry(a, b) {
      const [from, to] = copperIndex(a) <= copperIndex(b) ? [a, b] : [b, a];
      const id = from + "|" + to;
      if (!pairs.has(id)) {
        const i = keys.indexOf(from), j = keys.indexOf(to), valid = i >= 0 && j >= 0 && (i !== j || keys.length === 1);
        const kind = from === top && to === bottom ? "through" : from === top || to === bottom ? "blind" : "buried";
        pairs.set(id, {from, to, kind, name:pairName(stack, from, to), vias:0, pads:0, npth:0, defined:kind === "through", valid,
          fileFunction:valid ? "Plated," + (i + 1) + "," + (j + 1) + "," + (kind === "through" ? "PTH" : kind === "blind" ? "Blind" : "Buried") : "",
          npthFunction:kind === "through" ? "NonPlated,1," + keys.length + ",NPTH" : ""});
      }
      return pairs.get(id);
    }
    entry(top, bottom);
    for (const p of stack.drillPairs || []) entry(p.from, p.to).defined = true;
    const hole = o => {
      if (!(o.drill > 0) && o.kind !== "via") return;
      const span = o.fromLayer || o.toLayer;
      const e = entry(o.fromLayer || top, o.toLayer || bottom);
      if (o.kind === "via" || span) e.vias++;
      else if (nonPlated(o)) e.npth++;
      else e.pads++;
    };
    for (const item of doc?.items || []) if (item.kind === "via" || item.kind === "pad") hole(item);
    for (const part of parts(doc)) for (const pad of Waffle.placedFootprint(defs, part, doc)?.pads || []) hole(pad);
    return [...pairs.values()].map(p => ({...p, used:p.vias + p.pads + p.npth > 0}))
      .sort((a, b) => (a.kind !== "through") - (b.kind !== "through") || copperIndex(a.from) - copperIndex(b.from) || copperIndex(a.to) - copperIndex(b.to));
  }
  // Backdrill pairs table: defined pairs on stack.backdrillPairs plus any
  // top/bottom backdrill pairs in use on board vias.
  function backdrillPairs(doc, defs, stack = get(doc, defs)) {
    const cu = copperOf(stack), keys = cu.map(l => l.key), top = keys[0], bottom = keys.at(-1);
    const depths = layerDepths(stack), zMap = new Map(depths.filter(d => isCopper(d.row)).map(d => [d.row.key, d]));
    const totalZ = depths.at(-1)?.end || 0;
    const topStart = zMap.get(top)?.z ?? 0, botEnd = zMap.get(bottom)?.end ?? totalZ;
    const pairs = new Map();
    function entry(side, toLayer, spec = {}) {
      side = side === "bottom" ? "bottom" : "top";
      const id = side + "|" + toLayer;
      if (!pairs.has(id)) {
        const stopIdx = keys.indexOf(toLayer), valid = stopIdx >= 0 && (side === "top" ? stopIdx > 0 : stopIdx < keys.length - 1);
        const removed = valid ? (side === "top" ? keys.slice(0, stopIdx) : keys.slice(stopIdx + 1)) : [];
        const stubMax = Number.isFinite(+spec.stubMax) ? round(+spec.stubMax, 4) : 0.2;
        const stopRow = zMap.get(toLayer);
        let depth = 0;
        if (valid && stopRow) {
          depth = side === "top"
            ? round(Math.max(0, stopRow.z - topStart - stubMax), 4)
            : round(Math.max(0, botEnd - (stopRow.end + stubMax)), 4);
        }
        const from = side === "top" ? top : bottom;
        const a = removed.length ? keys.indexOf(removed[0]) + 1 : 0;
        const b = removed.length ? keys.indexOf(removed.at(-1)) + 1 : 0;
        pairs.set(id, {
          side, from, toLayer, stopLayer:toLayer,
          name:(side === "top" ? "Top" : "Bottom") + " → " + (cu.find(l => l.key === toLayer)?.name || toLayer),
          removed, depth, stubMax,
          oversize:Number.isFinite(+spec.oversize) ? round(+spec.oversize, 4) : 0.2,
          ...(Number.isFinite(+spec.diameter) && +spec.diameter > 0 ? {diameter:round(+spec.diameter, 4)} : null),
          vias:0, defined:false, valid,
          fileFunction:valid && removed.length ? "NonPlated," + (side === "top" ? a + "," + b : b + "," + a) + ",Blind,Drill" : ""
        });
      }
      return pairs.get(id);
    }
    for (const p of stack.backdrillPairs || []) entry(p.side, p.toLayer, p).defined = true;
    const scanBd = o => {
      if (o?.kind !== "via" || !o.backdrill) return;
      for (const bd of globalThis.Waffle.backdrillsOf(o)) entry(bd.side, bd.toLayer, bd).vias++;
    };
    for (const item of doc?.items || []) scanBd(item);
    for (const part of parts(doc)) for (const pad of Waffle.placedFootprint(defs, part, doc)?.pads || []) scanBd(pad);
    return [...pairs.values()].map(p => ({...p, used:p.vias > 0}))
      .sort((a, b) => (a.side === "bottom" ? 1 : 0) - (b.side === "bottom" ? 1 : 0) || copperIndex(a.toLayer) - copperIndex(b.toLayer));
  }
  // Why copper on `layers` and vias spanning `spans` ([from, to]) cannot move to the other side of this board
  // (Copy Room Formats mirroring a room), or null: model.js pcbMirror.layer swaps Inner k with Inner n+1-k, so
  // the copper must run Top, Inner 1…n, Bottom, each used layer must face one of its own type (signal or
  // plane), and a used drill pair the stack defines must have its mirror defined too.
  function mirrorProblem(doc, defs, {layers = [], spans = [], backdrills = []} = {}) {
    if (unreadable(doc)) return "its layer stack cannot be read";
    const stack = get(doc, defs), copper = copperOf(stack), n = copper.length - 2;
    if (copper.some((l, i) => l.key !== (i === 0 ? "Top" : i === n + 1 ? "Bottom" : "Inner " + i))) return "its copper layers do not run Top, Inner 1… Bottom";
    const flip = k => globalThis.Waffle.pcbMirror.layer(k, n), type = new Map(copper.map(l => [l.key, l.type]));
    for (const k of layers) if (type.has(k) && type.get(k) !== type.get(flip(k)))
      return "the layer stack is not symmetric: " + k + " is a " + type.get(k).toLowerCase() + " layer, " + flip(k) + " a " + type.get(flip(k)).toLowerCase() + " layer";
    const key = (a, b) => copperIndex(a) <= copperIndex(b) ? a + " – " + b : b + " – " + a;
    const defined = new Set(drillPairs(doc, defs, stack).filter(p => p.defined).map(p => key(p.from, p.to)));
    for (const [a, b] of spans) if (defined.has(key(a, b)) && !defined.has(key(flip(a), flip(b))))
      return "the layer stack has no " + key(flip(a), flip(b)) + " drill pair for the mirrored " + key(a, b) + " vias";
    if (stack.backdrillPairs?.length && backdrills?.length) {
      const bdSet = new Set(stack.backdrillPairs.map(p => p.side + "|" + p.toLayer));
      const usedBds = [];
      for (const b of backdrills) {
        if (!b) continue;
        if (b.backdrill) usedBds.push(...globalThis.Waffle.backdrillsOf(b));
        else if (Array.isArray(b)) usedBds.push({side:b[0] === "bottom" ? "bottom" : "top", toLayer:b[1]});
        else if (b.toLayer) usedBds.push({side:b.side === "bottom" || b.from === "bottom" ? "bottom" : "top", toLayer:b.toLayer});
      }
      for (const bd of usedBds) {
        if (!bd.toLayer || !bdSet.has(bd.side + "|" + bd.toLayer)) continue;
        const ms = bd.side === "top" ? "bottom" : "top", ml = flip(bd.toLayer);
        if (!bdSet.has(ms + "|" + ml)) return "the layer stack has no " + ms + " → " + ml + " back-drill pair for the mirrored " + bd.side + " → " + bd.toLayer + " back-drill";
      }
    }
    return null;
  }

  // ---- Objects on a copper layer ----
  const FIELDS = ["layer", "fromLayer", "toLayer"];
  const refers = (o, key) => FIELDS.some(f => o[f] === key) || (o?.kind === "via" && globalThis.Waffle.backdrillsOf(o).some(b => b.toLayer === key));
  function usage(doc, defs, key) {
    const u = {total:0, tracks:0, vias:0, pads:0, other:0, footprints:0, pours:0};
    for (const item of doc?.items || []) {
      if (!refers(item, key)) continue;
      u.total++;
      if (item.kind === "track") u.tracks++;
      else if (item.kind === "via") u.vias++;
      else if (item.kind === "pad") u.pads++;
      else u.other++;
    }
    for (const part of parts(doc)) {
      const g = Waffle.placedFootprint(defs, part, doc);
      for (const o of [...(g?.pads || []), ...(g?.shapes || [])]) if (refers(o, key)) {u.total++; u.footprints++;}
    }
    for (const r of WaffleCopper.regions(doc)) if (r.layer === key) {u.total++; u.pours++;}
    return u;
  }
  function describe(u) {
    const words = [["tracks", "track"], ["vias", "via"], ["pads", "pad"], ["footprints", "footprint primitive"], ["pours", "stored pour region"], ["other", "other object"]];
    return words.filter(([k]) => u[k]).map(([k, w]) => u[k] + " " + w + (u[k] === 1 ? "" : "s")).join(", ");
  }

  // ---- Changing the stack ----
  // nextLayers: the new layer list, top to bottom. A copper layer that already
  // existed carries `source`, its current key; new copper layers have none.
  // opts.moves maps a removed copper key to the current key of the layer that
  // receives its objects. opts.drillPairs, when given, uses the new keys.
  // Returns {ok, problems, stackup, map}; nothing is changed until apply().
  function plan(doc, defs, nextLayers, opts = {}) {
    const why = refusalOf(doc);
    if (why) return {ok:false, problems:[why]};
    const issues = [], before = get(doc, defs), oldKeys = copperOf(before).map(l => l.key);
    let stack;
    try {
      const src = opts.source !== undefined ? opts.source : before.source;
      stack = normalize({version:VERSION, ...(src ? {source:src} : {}), layers:nextLayers});
    }
    catch (error) {return {ok:false, problems:[error.message]};}
    const extra = problems(stack.layers);
    if (extra.length) return {ok:false, problems:extra};
    const map = new Map(), sources = new Set(), newCu = copperOf(stack);
    nextLayers.filter(isCopper).forEach((l, i) => {
      if (l.source == null) return;
      if (!oldKeys.includes(l.source) || sources.has(l.source)) issues.push("Copper layer " + l.source + " appears more than once.");
      sources.add(l.source); map.set(l.source, newCu[i].key);
    });
    const moves = opts.moves || {};
    for (const key of oldKeys.filter(k => !sources.has(k))) {
      const name = copperOf(before).find(l => l.key === key)?.name || key;
      if (moves[key] != null) {
        const target = map.get(moves[key]);
        if (!target) issues.push("The destination for objects on " + name + " is no longer in the stack.");
        else map.set(key, target);
        continue;
      }
      const u = usage(doc, defs, key);
      if (u.total) issues.push(name + " (" + key + ") still holds " + u.total + " object" + (u.total === 1 ? "" : "s") + ": " + describe(u) + ". Move them to another copper layer before removing it.");
      else map.set(key, null);
    }
    const target = k => map.has(k) ? map.get(k) : k;
    let collapsed = 0;
    const checkSpan = o => {if (o.fromLayer && o.toLayer && o.fromLayer !== o.toLayer && target(o.fromLayer) === target(o.toLayer)) collapsed++;};
    for (const item of doc?.items || []) checkSpan(item);
    const changing = [...map].filter(([a, b]) => a !== b);
    for (const def of footprints(doc, defs)) {
      for (const pad of def.footprint.pads || []) checkSpan(pad);
      const g = def.footprint, touches = changing.some(([k]) => [...(g.pads || []), ...(g.shapes || [])].some(o => refers(o, k)));
      const shared = touches && (opts.project?.documents || []).some(d => d !== doc && parts(d).some(p => p.def === def.id));
      if (shared) issues.push("Footprint " + (def.name || def.id) + " has copper on a renumbered layer and is also used by another document.");
    }
    if (collapsed) issues.push(collapsed + " blind or buried via" + (collapsed === 1 ? "" : "s") + " would start and end on the same layer. Change their spans first.");
    const keys = newCu.map(l => l.key), carried = (list, to) => (list || []).map(p => ({...p, ...to(p)}));
    stack.drillPairs = cleanPairs(opts.drillPairs ?? carried(before.drillPairs, p => ({from:target(p.from), to:target(p.to)})), keys);
    const nextBdPairs = cleanBackdrillPairs(opts.backdrillPairs ?? carried(before.backdrillPairs, p => ({toLayer:target(p.toLayer)})), keys);
    if (nextBdPairs.length) stack.backdrillPairs = nextBdPairs; else delete stack.backdrillPairs;
    // Substacks, profiles, regions and bends: given in the new keys, or carried over.
    try {Object.assign(stack, cleanExtras(opts.extras ?? remapExtras(before, target), stack));}
    catch (error) {issues.push(error.message);}
    keepUnknown(stack, before, STACK_KEYS);
    keepSaved(stack, doc?.stackup);
    for (const [k, v] of map) if (v === null) map.delete(k);
    return issues.length ? {ok:false, problems:issues} : {ok:true, problems:[], stackup:stack, map};
  }
  // Apply a successful plan inside the caller's undoable edit.
  // touched (optional): a list that receives what the call changed, as the undo journal's hints: the
  // stack, the objects and poured copper whose layer was renamed and the definitions whose footprint was.
  function apply(doc, defs, result, touched) {
    guard(doc);
    if (!result?.ok) throw Error(result?.problems?.[0] || "The layer stack change is not valid.");
    const map = new Map([...result.map].filter(([a, b]) => a !== b));
    let moved = 0;
    const library = [];
    const items = [];
    const remap = o => {
      let hit = false;
      for (const f of FIELDS) if (map.has(o[f])) {o[f] = map.get(o[f]); moved++; hit = true;}
      if (o?.kind === "via" && o.backdrill && typeof o.backdrill === "object") {
        const bd = o.backdrill;
        if (Array.isArray(bd)) {
          let chg = false;
          const next = bd.map(e => e && map.has(e.toLayer) ? (chg = true, moved++, hit = true, {...e, toLayer:map.get(e.toLayer)}) : e);
          if (chg) o.backdrill = next;
        } else {
          if (obj(bd.top) && map.has(bd.top.toLayer)) {bd.top = {...bd.top, toLayer:map.get(bd.top.toLayer)}; moved++; hit = true;}
          if (obj(bd.bottom) && map.has(bd.bottom.toLayer)) {bd.bottom = {...bd.bottom, toLayer:map.get(bd.bottom.toLayer)}; moved++; hit = true;}
          if (bd.toLayer && map.has(bd.toLayer)) {o.backdrill = {...bd, toLayer:map.get(bd.toLayer)}; moved++; hit = true;}
        }
      }
      if (o?.kind === "via" && o.stackMode === "full" && obj(o.padStack)) {
        const nextPs = {};
        let psChanged = false;
        for (const [k, v] of Object.entries(o.padStack)) {
          const nk = map.has(k) ? map.get(k) : k;
          if (nk !== k) {psChanged = true; moved++; hit = true;}
          nextPs[nk] = v;
        }
        if (psChanged) o.padStack = nextPs;
      }
      return hit;
    };
    if (map.size) {
      for (const item of doc.items) if (remap(item)) items.push(item);
      globalThis.Waffle.locks.automatic("layers", items);
      for (const def of footprints(doc, defs)) {
        let hit = false;
        for (const o of [...(def.footprint.pads || []), ...(def.footprint.shapes || [])]) if (remap(o)) hit = true;
        if (hit) library.push(def);
      }
      for (const r of doc.pcbDrawing?.pours || []) remap(r);
    }
    const stack = JSON.parse(JSON.stringify(result.stackup));
    delete stack.derived;
    doc.stackup = stack;
    touch(doc);
    if (touched) { touched.push({doc, items, fields:["stackup", "pcbDrawing"]}); if (library.length) touched.push({library}); }
    return moved;
  }

  // ---- Stack-up revision ----
  // Caches of values derived from doc.stackup (profile tables, delays, the
  // signature rules.js and router.js key on) compare a revision number instead
  // of serialising the stack on every lookup. One counter numbers every stack
  // object (WeakMap, so nothing is stored in the document): a stack object not
  // seen before gets a fresh number, so replacing doc.stackup (apply, imports,
  // Open, a collaborator's value, templates) needs no call. Code that edits
  // doc.stackup in place calls touch(doc): rigid-flex region and bend edits,
  // and journal.js for every record it applies or records under
  // doc.stackup (undo, redo, history jumps and the idle sync of an edit).
  let revCounter = 0;
  const revs = new WeakMap();
  // The stack's revision: a positive integer, or 0 for a document without a stored stack.
  function revision(doc) {
    const st = doc?.stackup;
    if (!obj(st)) return 0;
    let r = revs.get(st);
    if (r === undefined) revs.set(st, r = ++revCounter);
    return r;
  }
  // Mark doc.stackup as changed in place. Returns the new revision.
  function touch(doc) {
    const st = doc?.stackup;
    if (!obj(st)) return 0;
    const r = ++revCounter;
    revs.set(st, r);
    return r;
  }

  // ---- Impedance profiles (WaffleImpedance) ----
  const r4 = v => Number.isFinite(v) ? round(v, 4) : null;
  // Solver policy. Profiles without `policy` (every profile made before it existed) keep the
  // calculator's: width 0.025-10 mm, auto gap clamp(h, 0.075, 0.5), DRC window = tolerance.
  // policy "fab": width and gap limits from the board's fab preset (min track / min space;
  // DEFAULT_FAB on a board without one), and for an auto pair gap this order:
  //   1. gap = max(min space, clearance, gapPerH * h), solve the width;
  //   2. the width would be below the fab minimum: pin it there and widen the gap (Zdiff rises
  //      with the gap) up to maxGapPerH * h;
  //   3. still out of reach: unreachable, with the width it needs (impedance-plan.js ranks fixes).
  // DRC flags outside the spec tolerance and warns outside the window (windowShare * tolerance).
  const LEGACY_POLICY = Object.freeze({minWidth:0.025, maxWidth:10, gapMin:0.075, gapMax:0.5, gapSolveMin:0.02});
  const SOLVER_POLICY = Object.freeze({maxWidth:10, gapPerH:1, maxGapPerH:5, windowShare:0.5});
  const DEFAULT_FAB = Object.freeze({track:0.1, space:0.1, source:"default"});
  function policyLimits(opts) {
    const L = opts?.limits || {}, track = +L.track > 0 ? +L.track : DEFAULT_FAB.track, space = +L.space > 0 ? +L.space : DEFAULT_FAB.space;
    const clearance = +opts?.clearance > 0 ? +opts.clearance : +L.clearance > 0 ? +L.clearance : 0;
    return {track, space, clearance, source:L.source || (opts?.limits ? "given" : DEFAULT_FAB.source)};
  }
  // The board's fab limits {track, space, source}: its fab preset's minimum track and space
  // (fab-presets.js, when it and the vendor data are loaded), else DEFAULT_FAB.
  function fabLimits(doc) {
    let L = null;
    try {L = doc?.fabPreset && globalThis.WaffleFabPresets?.limits ? WaffleFabPresets.limits(doc) : null;} catch {L = null;}
    const track = +L?.track > 0 ? +L.track : null, space = +L?.space > 0 ? +L.space : null;
    return track || space ? {track:track ?? DEFAULT_FAB.track, space:space ?? DEFAULT_FAB.space, source:L.preset || "preset"} : {track:DEFAULT_FAB.track, space:DEFAULT_FAB.space, source:"default"};
  }
  // Resolved values of one profile on one copper layer of a stack:
  // {width, gap, ground, z, target, tolerance, minWidth, maxWidth, minGap,
  //  maxGap, result (WaffleImpedance.solve), geometry, within, stack}, or {error}.
  // stackId selects the substack whose geometry is used (a board region's
  // stack). The profile's layer rows (fixed width, references, etch) belong to
  // its own substack (profile.stack, default "main"); on any other substack
  // the width is solved from the target on that substack's build-up, keeping
  // the pair gap, coplanar gap and etch, and the references when that
  // substack has both reference layers.
  // minWidth/maxWidth are always the widths that give target (1 +/- tol), so
  // a fixed width outside the tolerance never widens the window; `within`
  // reports the fixed width separately.
  // opts.limits {track, space} (mm): the fab limits a policy "fab" profile
  // uses (profileValues passes fabLimits(doc)); opts.clearance (mm) the
  // layer's Clearance rule, which also floors the auto gap.
  function fieldSignature(profile, entry, g, quality, L) {
    const q = SOLVER_QUALITIES.includes(quality) ? quality : "normal";
    const r6 = v => Number.isFinite(v) ? round(v, 6) : null;
    const fab = profile.policy === "fab";
    const geo = g.structure === "stripline"
      ? ["sl", r6(g.h1), r6(g.h2), r6(g.t), r6(g.er1 ?? g.er), r6(g.er2 ?? g.er), r6(g.tanD1 ?? g.tanD), r6(g.tanD2 ?? g.tanD)]
      : ["ms", r6(g.h), r6(g.t), r6(g.er), r6(g.tanD), g.cover ? [r6(g.cover.t), r6(g.cover.er), r6(g.cover.tanD ?? 0.02)] : null];
    const roughSig = g.roughness ? [
      g.roughness.model || "hammerstad",
      r6(g.roughness.rq),
      r6(g.roughness.rz),
      r6(g.roughness.topRq),
      r6(g.roughness.bottomRq),
      r6(g.roughness.hurayRadius ?? g.roughness.radius),
      r6(g.roughness.hurayN ?? g.roughness.N),
      r6(g.roughness.hurayAhex ?? g.roughness.Ahex),
      r6(g.roughness.sr),
      r6(g.roughness.ratio ?? 1)
    ] : null;
    const fSig = profile.freq > 0 ? r6(profile.freq) : 1;
    const dispSig = profile.dispersion || null;
    const finSig = g.finishLossFactor > 1 ? r6(g.finishLossFactor) : null;
    return JSON.stringify([
      2, profile.type, r6(profile.target),
      fab ? "fab" : "legacy", fab && L ? [r6(L.track), r6(L.space), r6(L.clearance || 0)] : null, q,
      entry.width > 0 ? r6(entry.width) : null, entry.gap > 0 ? r6(entry.gap) : null, entry.ground > 0 ? r6(entry.ground) : null,
      r6(entry.etch || 0), geo, fSig, dispSig, roughSig, finSig
    ]);
  }
  function profileGeom(g, entry, diff, cop, fab, L, profile) {
    const hRef = g.structure === "stripline" ? Math.min(g.h1, g.h2) : g.h;
    // Auto gaps: legacy clamp(h, 0.075, 0.5); fab max(min space, clearance, gapPerH * h).
    const dflt = fab ? Math.max(L.space, L.clearance, SOLVER_POLICY.gapPerH * hRef) : Math.min(LEGACY_POLICY.gapMax, Math.max(LEGACY_POLICY.gapMin, hRef));
    const geom = {structure:g.structure, t:g.t, er:g.er, tanD:g.tanD, h:g.h, h1:g.h1, h2:g.h2, cover:g.cover, etch:entry.etch || 0};
    if (profile?.freq > 0) geom.freq = profile.freq;
    if (profile?.dispersion && profile.dispersion !== "static" && !g._dispersed) geom.dispersion = profile.dispersion;
    if (g._dispersed) geom._dispersed = true;
    if (g.roughness) geom.roughness = g.roughness;
    if (g.finishLossFactor > 1) geom.finishLossFactor = g.finishLossFactor;
    if (g.structure === "stripline") {
      if (g.er1 > 0) geom.er1 = g.er1;
      if (g.er2 > 0) geom.er2 = g.er2;
      if (g.tanD1 >= 0) geom.tanD1 = g.tanD1;
      if (g.tanD2 >= 0) geom.tanD2 = g.tanD2;
      if (g.fRef1 > 0) geom.fRef1 = g.fRef1;
      if (g.fRef2 > 0) geom.fRef2 = g.fRef2;
      if (g.dkTable1) geom.dkTable1 = g.dkTable1;
      if (g.dkTable2) geom.dkTable2 = g.dkTable2;
    } else {
      if (g.fRef > 0) geom.fRef = g.fRef;
      if (g.dkTable) geom.dkTable = g.dkTable;
    }
    if (diff) geom.s = entry.gap > 0 ? entry.gap : dflt;
    if (cop) geom.g = entry.ground > 0 ? entry.ground : dflt;
    return {geom, hRef};
  }
  function profileGeomOpts(profile) {
    const fGHz = profile?.freq > 0 ? +profile.freq : 1;
    return profile?.dispersion ? {fGHz, dispersion:profile.dispersion} : {fGHz};
  }
  function compareKey(v, quality) {
    return v.fieldSig + "|cmp|" + quality + "|" + r4(v.width) + "|" + r4(v.gap || 0);
  }
  function packFieldResult(sig, quality, width, gap, ground, solved, step, r) {
    const lossObj = r.loss || {};
    const cond = lossObj.alpha_c ?? lossObj.conductor ?? r.alpha_c;
    const diel = lossObj.alpha_d ?? lossObj.dielectric ?? r.alpha_d;
    const tot = lossObj.total ?? (Number.isFinite(cond) && Number.isFinite(diel) ? cond + diel : undefined);
    const out = {
      sig, quality:SOLVER_QUALITIES.includes(quality) ? quality : "normal",
      width:r4(width), solved:!!solved, step, z:round(r.z, 4), eeff:round(r.eeff, 5), delay:round(r.delay, 5)
    };
    if (gap > 0) out.gap = r4(gap);
    if (ground > 0) out.ground = r4(ground);
    if (Number.isFinite(r.z0)) out.z0 = round(r.z0, 4);
    if (Number.isFinite(r.zodd)) out.zodd = round(r.zodd, 4);
    if (Number.isFinite(r.zeven)) out.zeven = round(r.zeven, 4);
    if (Number.isFinite(r.zdiff)) out.zdiff = round(r.zdiff, 4);
    if (Number.isFinite(r.zcommon)) out.zcommon = round(r.zcommon, 4);
    if (Number.isFinite(r.eeffOdd)) out.eeffOdd = round(r.eeffOdd, 5);
    if (Number.isFinite(r.eeffEven)) out.eeffEven = round(r.eeffEven, 5);
    if (Number.isFinite(r.delayOdd)) out.delayOdd = round(r.delayOdd, 5);
    if (Number.isFinite(r.delayEven)) out.delayEven = round(r.delayEven, 5);
    if (Number.isFinite(r.kb)) out.kb = round(r.kb, 6);
    if (Number.isFinite(r.kf)) out.kf = round(r.kf, 6);
    if (Number.isFinite(r.kfPsPerMm)) out.kfPsPerMm = round(r.kfPsPerMm, 6);
    if (Number.isFinite(cond) && Number.isFinite(diel)) {
      out.loss = {fGHz:lossObj.fGHz > 0 ? round(lossObj.fGHz, 4) : 1, conductor:round(cond, 6), dielectric:round(diel, 6), total:round(tot, 6)};
    }
    if (Number.isFinite(r.matrices?.C?.[0]?.[0])) out.c = round(r.matrices.C[0][0], 5);
    if (Number.isFinite(r.matrices?.L?.[0]?.[0])) out.l = round(r.matrices.L[0][0], 5);
    if (Number.isFinite(r.matrices?.C?.[0]?.[1])) out.cm = round(-r.matrices.C[0][1], 5);
    if (Number.isFinite(r.matrices?.L?.[0]?.[1])) out.lm = round(r.matrices.L[0][1], 5);
    if (r.mesh && Number.isFinite(r.mesh.nx) && Number.isFinite(r.mesh.ny)) {
      out.mesh = {nx:Math.round(r.mesh.nx), ny:Math.round(r.mesh.ny), nodes:Math.round(r.mesh.nodes ?? r.mesh.nx * r.mesh.ny), iterations:Math.round(r.mesh.iterations ?? 0)};
    }
    if (Number.isFinite(r.ms)) out.ms = Math.round(r.ms);
    if (Array.isArray(r.warnings) && r.warnings.length) out.warnings = r.warnings.slice(0, 6).map(w => String(w).slice(0, 200));
    return out;
  }
  function resolveProfileLayer(stack, profile, key, stackId, opts = {}) {
    const I = globalThis.WaffleImpedance;
    if (!I) return {error:"Impedance solver unavailable."};
    const home = profile.stack || "main", want = stackId || home;
    const own = profile.layers?.[key];
    if (!own || own.enabled === false) return null;
    const subs = substacks(stack), sub = subs.find(x => x.id === want) || (stackId ? null : subs[0]);
    if (!sub) return {error:"Unknown substack " + want + "."};
    if (!sub.layers.some(l => l.key === key)) return {error:"Layer is not in substack " + sub.name + "."};
    const foreign = sub.id !== home;
    let entry = own;
    if (foreign) {
      const has = k => k == null || sub.layers.some(l => l.key === k);
      entry = {enabled:true, etch:own.etch || 0, gap:own.gap, ground:own.ground};
      if (own.reference && own.reference.every(has)) entry.reference = own.reference;
    }
    const g = I.geometry(sub.layers, key, entry.reference || undefined, profileGeomOpts(profile));
    if (!g || g.structure === "none") return {error:"Choose a reference plane" + (foreign ? " in substack " + sub.name : "") + "."};
    const diff = profile.type === "diff" || profile.type === "cpw-diff", cop = profile.type === "cpw" || profile.type === "cpw-diff";
    const fab = profile.policy === "fab";
    const L = fab ? policyLimits(opts) : null, lim = fab ? {min:L.track, max:SOLVER_POLICY.maxWidth} : {min:LEGACY_POLICY.minWidth, max:LEGACY_POLICY.maxWidth};
    const {geom, hRef} = profileGeom(g, entry, diff, cop, fab, L, profile);
    const target = profile.target, tol = profile.tolerance / 100;
    const winPct = profile.window != null ? Math.min(profile.window, profile.tolerance) : fab ? profile.tolerance * SOLVER_POLICY.windowShare : profile.tolerance, win = winPct / 100;
    const wantField = profile.solver === "field-solver";
    const quality = SOLVER_QUALITIES.includes(profile.solverQuality) ? profile.solverQuality : "normal";
    const fSig = fieldSignature(profile, entry, g, quality, L);
    const cached = wantField && !foreign && entry.field && entry.field.sig === fSig ? entry.field : null;
    const base = {stack:sub.id, policy:fab ? "fab" : "legacy", ...(fab ? {limits:L} : null)};
    if (cached) {
      const fWidth = cached.width;
      const fGap = diff ? (cached.gap > 0 ? cached.gap : geom.s) : null;
      const fGround = cop ? (cached.ground > 0 ? cached.ground : geom.g) : null;
      const fGeom = {...geom, w:fWidth, ...(diff ? {s:fGap} : null), ...(cop ? {g:fGround} : null)};
      const cf = I.solve(fGeom);
      const cfLoss = cf.ok ? cf.loss : {conductor:0, dielectric:0, total:0};
      const loss = cached.loss ? {
        fGHz:cached.loss.fGHz ?? 1, conductor:cached.loss.conductor, dielectric:cached.loss.dielectric,
        alpha_c:cached.loss.conductor, alpha_d:cached.loss.dielectric, total:cached.loss.total
      } : {fGHz:1, conductor:cfLoss.conductor, dielectric:cfLoss.dielectric, alpha_c:cfLoss.conductor, alpha_d:cfLoss.dielectric, total:cfLoss.total};
      const fResult = {
        ok:true, solver:"field-solver", quality:cached.quality || quality, model:"2D FD · " + (cached.quality || quality),
        z:cached.z, z0:cached.z0 ?? cached.z, eeff:cached.eeff, delay:cached.delay,
        ...(diff ? {
          zodd:cached.zodd, zeven:cached.zeven, zdiff:cached.zdiff ?? cached.z,
          ...(Number.isFinite(cached.zcommon) ? {zcommon:cached.zcommon} : Number.isFinite(cached.zeven) ? {zcommon:cached.zeven / 2} : null),
          eeffOdd:cached.eeffOdd ?? cached.eeff, eeffEven:cached.eeffEven ?? cached.eeff,
          delayOdd:cached.delayOdd ?? cached.delay, delayEven:cached.delayEven ?? cached.delay,
          ...(Number.isFinite(cached.kb) ? {kb:cached.kb} : null),
          ...(Number.isFinite(cached.kf) ? {kf:cached.kf} : null),
          ...(Number.isFinite(cached.kfPsPerMm) ? {kfPsPerMm:cached.kfPsPerMm} : null)
        } : {}),
        loss,
        ...(Number.isFinite(cached.c) ? {c:cached.c} : null),
        ...(Number.isFinite(cached.l) ? {l:cached.l} : null),
        ...(Number.isFinite(cached.cm) ? {cm:cached.cm} : null),
        ...(Number.isFinite(cached.lm) ? {lm:cached.lm} : null),
        ...(cached.mesh ? {mesh:cached.mesh} : null),
        ...(Number.isFinite(cached.ms) ? {ms:cached.ms} : null),
        warnings:Array.isArray(cached.warnings) ? [...cached.warnings] : []
      };
      const kScale = cf.ok && cf.z > 0 && cached.z > 0 ? cached.z / cf.z : 1;
      const wBase = {...geom, ...(diff ? {s:fGap} : null), ...(cop ? {g:fGround} : null)};
      const wBand = z => I.synthesize(wBase, {target:z / kScale, ...lim});
      const sGap = z => I.synthesize({...wBase, w:fWidth}, {target:z / kScale, vary:"s", min:fab ? L.space : LEGACY_POLICY.gapSolveMin, max:5});
      const lo = tol > 0 ? wBand(target * (1 + tol)) : {w:fWidth}, hi = tol > 0 ? wBand(target * (1 - tol)) : {w:fWidth};
      const band = (f, at, edge, keyOf) => win > 0 && win < tol ? f(at) : win >= tol ? edge : {[keyOf]:keyOf === "w" ? fWidth : fGap};
      const wlo = band(wBand, target * (1 + win), lo, "w"), whi = band(wBand, target * (1 - win), hi, "w");
      const solved = !(entry.width > 0) && cached.solved !== false;
      const step = cached.step || (entry.width > 0 ? "fixed" : fab ? "gap" : "legacy");
      const fixedZ = solved ? target : fResult.z;
      const deltaPct = cf.ok && cf.z > 0 ? (fResult.z - cf.z) / cf.z * 100 : null;
      const out = {key, stack:sub.id, stackName:sub.name, width:r4(fWidth), solved, gap:diff ? r4(fGap) : null, ground:cop ? r4(fGround) : null, z:fResult.z, target, tolerance:profile.tolerance,
        minWidth:r4(Math.min(lo.w, hi.w)), maxWidth:r4(Math.max(lo.w, hi.w)), within:Math.abs(fixedZ - target) <= target * tol * (1 + 1e-9) + 1e-9, result:fResult, geometry:g, geom:fGeom,
        window:winPct, warnMinWidth:r4(Math.min(wlo.w, whi.w)), warnMaxWidth:r4(Math.max(wlo.w, whi.w)), policy:base.policy, step,
        solver:"field-solver", solverQuality:fResult.quality, stale:false, fieldSig:fSig, closedForm:cf.ok ? cf : null, deltaPct};
      if (fab) out.limits = L;
      if (!out.within) Waffle.units.record(Object.assign(out, {warning:["Width ", fWidth, " gives " + fResult.z.toFixed(1) + " \u03a9, outside " + target + " \u03a9 \u00b1" + profile.tolerance + " %."]}), "warning");
      if (diff) {
        const a = tol > 0 ? sGap(target * (1 - tol)) : {s:fGap}, b = tol > 0 ? sGap(target * (1 + tol)) : {s:fGap};
        out.minGap = r4(Math.min(a.s, b.s)); out.maxGap = r4(Math.max(a.s, b.s));
        const c = band(sGap, target * (1 - win), a, "s"), d = band(sGap, target * (1 + win), b, "s");
        out.warnMinGap = r4(Math.min(c.s, d.s)); out.warnMaxGap = r4(Math.max(c.s, d.s));
      }
      return out;
    }
    let width = entry.width > 0 ? entry.width : null, solved = false, step = entry.width > 0 ? "fixed" : fab ? "gap" : "legacy";
    const meta = {solver:"closed-form", stale:wantField, fieldSig:fSig, ...(wantField ? {requestedSolver:"field-solver", solverQuality:quality} : null)};
    if (!width) {
      const r = I.synthesize(geom, {target, ...lim});
      width = r.w; solved = true;
      if (!r.ok && fab && diff && !(entry.gap > 0) && r.w === lim.min) {
        // Gap order, step 2: the width would fall below the fab minimum, so pin it there and
        // widen the gap (Zdiff rises with the gap) up to maxGapPerH * h.
        const sMax = Math.max(geom.s * 1.001, SOLVER_POLICY.maxGapPerH * hRef), q = I.synthesize({...geom, w:lim.min}, {target, vary:"s", min:geom.s, max:sMax});
        if (q.ok) {geom.s = q.s; step = "pin-width";}
        else return Waffle.units.record({error:["The target needs a width below the fab minimum ", lim.min, " even at gap ", sMax, "."], unreachable:true, reason:"width", width:r4(lim.min), geometry:g, solved, ...base, ...meta}, "error");
      } else if (!r.ok) {
        if (!fab) return {error:r.error, width:r4(width), geometry:g, solved, stack:sub.id, ...meta};
        const need = I.synthesize(geom, {target, min:0.001, max:100}).w, low = r.w === lim.min;
        return Waffle.units.record({error:low ? ["The target needs ", need, ", below the fab minimum width ", lim.min, "."] : ["The target needs ", need, ", above the ", lim.max, " width limit."],
          unreachable:true, reason:low ? "width" : "maxWidth", need:r4(need), width:r4(width), geometry:g, solved, ...base, ...meta}, "error");
      }
    }
    const result = I.solve({...geom, w:width});
    if (!result.ok) return {error:result.error, geometry:g, stack:sub.id, ...meta};
    const w = z => I.synthesize({...geom}, {target:z, ...lim}), sGap = z => I.synthesize({...geom, w:width}, {target:z, vary:"s", min:fab ? L.space : LEGACY_POLICY.gapSolveMin, max:5});
    // Wider is lower impedance: the max width gives target (1 - tol).
    const lo = tol > 0 ? w(target * (1 + tol)) : {w:width}, hi = tol > 0 ? w(target * (1 - tol)) : {w:width};
    const band = (f, at, edge, keyOf) => win > 0 && win < tol ? f(at) : win >= tol ? edge : {[keyOf]:keyOf === "w" ? width : geom.s};
    const wlo = band(w, target * (1 + win), lo, "w"), whi = band(w, target * (1 - win), hi, "w");
    const fixedZ = solved ? target : result.z;
    /** @type {any} */
    const out = {key, stack:sub.id, stackName:sub.name, width:r4(width), solved, gap:diff ? r4(geom.s) : null, ground:cop ? r4(geom.g) : null, z:result.z, target, tolerance:profile.tolerance,
      minWidth:r4(Math.min(lo.w, hi.w)), maxWidth:r4(Math.max(lo.w, hi.w)), within:Math.abs(fixedZ - target) <= target * tol * (1 + 1e-9) + 1e-9, result, geometry:g, geom:{...geom, w:width},
      window:winPct, warnMinWidth:r4(Math.min(wlo.w, whi.w)), warnMaxWidth:r4(Math.max(wlo.w, whi.w)), policy:base.policy, step, ...meta};
    if (fab) out.limits = L;
    if (!out.within) Waffle.units.record(Object.assign(out, {warning:["Width ", width, " gives " + result.z.toFixed(1) + " \u03a9, outside " + target + " \u03a9 \u00b1" + profile.tolerance + " %."]}), "warning");
    if (diff) {
      const a = tol > 0 ? sGap(target * (1 - tol)) : {s:geom.s}, b = tol > 0 ? sGap(target * (1 + tol)) : {s:geom.s};
      out.minGap = r4(Math.min(a.s, b.s)); out.maxGap = r4(Math.max(a.s, b.s));
      const c = band(sGap, target * (1 - win), a, "s"), d = band(sGap, target * (1 + win), b, "s");
      out.warnMinGap = r4(Math.min(c.s, d.s)); out.warnMaxGap = r4(Math.max(c.s, d.s));
    }
    return out;
  }
  const profileCache = new WeakMap();
  function profileTable(doc, defs) {
    const st = doc?.stackup;
    if (!obj(st) || !Array.isArray(st.impedanceProfiles) || !st.impedanceProfiles.length) return null;
    const sig = revision(doc);
    let c = profileCache.get(st);
    if (!c || c.sig !== sig) {
      const stack = stored(doc);
      c = {sig, stack, values:new Map()};
      profileCache.set(st, c);
    }
    return c.stack ? c : null;
  }
  // A signature of everything the profile values depend on (the stored stack
  // with its regions and profiles): its revision. Callers that cache resolved
  // rules key them on it, because editor edits mutate doc.stackup in place.
  function signature(doc) {
    return obj(doc?.stackup) ? "rev:" + revision(doc) : "derived";
  }
  // The board's profiles (cleaned), or [].
  function impedanceProfiles(doc, defs) {const t = profileTable(doc, defs); return t ? t.stack.impedanceProfiles || [] : [];}
  // Profile values on a layer (cached per stack revision), or null. stackId
  // picks a substack (see resolveProfileLayer); omitted, the profile's own.
  // Policy "fab" profiles use the board's fab limits. They are read again when doc.fabPreset is
  // replaced, or while a recorded preset's data is not loaded yet.
  function tableLimits(t, doc) {
    if (!t.limits || t.fabRef !== doc.fabPreset || doc.fabPreset && t.limits.source === "default") {
      const L = fabLimits(doc);
      if (t.limits && (L.track !== t.limits.track || L.space !== t.limits.space)) t.values.clear();
      t.limits = L; t.fabRef = doc.fabPreset;
    }
    return t.limits;
  }
  function profileValues(doc, id, key, defs, stackId) {
    const t = profileTable(doc, defs);
    if (!t) return null;
    const k = id + "\u0001" + key + "\u0001" + (stackId || "");
    const limits = tableLimits(t, doc);
    if (!t.values.has(k)) {
      const p = (t.stack.impedanceProfiles || []).find(x => x.id === id || x.name === id);
      let v = null;
      try {v = p ? resolveProfileLayer(t.stack, p, key, stackId, {limits}) : null;} catch {v = null;}
      t.values.set(k, v);
    }
    return t.values.get(k);
  }
  // Substack id of the board region at point p, or null on a board without
  // regions (every point then uses the profile's own substack).
  function stackAt(doc, p, defs) {
    const RFx = globalThis.WaffleRigidFlex;
    if (!RFx || !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
    try {const R = RFx.regionsResolved(doc, defs); return R.split ? R.regionAt(p)?.stack || null : null;} catch {return null;}
  }
  // Profile values for a track path: one entry per substack the path runs
  // through, [{stack, region, at, values}], or a single {stack:null} entry on
  // a board without regions. values is null where the profile has no row.
  function profileAlong(doc, id, key, points, defs) {
    const RFx = globalThis.WaffleRigidFlex;
    let parts = null;
    try {parts = RFx?.stacksAlong ? RFx.stacksAlong(doc, points, defs) : null;} catch {parts = null;}
    if (!parts || !parts.length) return [{stack:null, region:null, at:points?.[0] || null, values:profileValues(doc, id, key, defs)}];
    return parts.map(p => ({...p, values:profileValues(doc, id, key, defs, p.stack)}));
  }
  // Propagation delay (ps/mm) of a track on a layer from its stack geometry,
  // or null without the impedance solver. Cached per stack revision.
  // opts (optional) makes it a differential pair's delay: the odd mode of the
  // edge-coupled pair (eeffOdd), which is what P and N travel at.
  //   opts.gap      pair gap (mm)
  //   opts.profile  an impedance profile id or name: its geometry on that layer
  //                 (references, etch, coplanar ground) and, without opts.gap,
  //                 its solved gap
  // A single track of the same width (no opts) is a few % off for tightly
  // coupled pairs, which matters when matching delay across layers.
  const delayCache = new WeakMap();
  function delay(doc, key, width, defs, opts) {
    const I = globalThis.WaffleImpedance;
    if (!I) return null;
    let c = delayCache.get(doc);
    const sig = obj(doc?.stackup) ? "rev:" + revision(doc) : "derived:" + (opts?.index ? deepestInner(doc, defs, opts.index) : "items:" + (doc?.items?.length || 0));
    if (!c || c.sig !== sig) {c = {sig, stack:get(doc, defs, opts?.index), values:new Map()}; delayCache.set(doc, c);}
    const w = width > 0 ? width : 0.15, pv = opts?.profile ? profileValues(doc, opts.profile, key, defs) : null, prof = pv && !pv.error ? pv : null;
    const gap = opts?.gap > 0 ? +opts.gap : prof?.gap > 0 ? prof.gap : 0;
    const k = key + "|" + Math.round(w * 1e4) + (gap ? "|s" + Math.round(gap * 1e4) : "") + (prof ? "|p" + opts.profile : "");
    if (!c.values.has(k)) {
      if (prof && prof.solver === "field-solver" && !prof.stale && prof.result?.delay > 0 &&
          Math.abs(w - prof.width) <= 1e-4 && (!gap || Math.abs(gap - (prof.gap || 0)) <= 1e-4)) {
        c.values.set(k, prof.result.delay);
      } else {
        const g = prof ? prof.geom : I.geometry(c.stack.layers, key);
        const r = g && g.structure !== "none" ? I.solve({...g, w, ...(gap ? {s:gap} : null)}) : null;
        // No reference plane (or no solution): WaffleImpedance's one fallback, with the layer's Dk and height when known.
        c.values.set(k, r?.ok ? r.delay : I.delayFallback({outer:key === "Top" || key === "Bottom", w, er:g?.er, h:g?.h}).delay);
      }
    }
    return c.values.get(k);
  }
  // Odd-mode delay (ps/mm) of a differential pair: delay(doc, key, width, defs, {gap}).
  const pairDelay = (doc, key, width, gap, defs, profile) => delay(doc, key, width, defs, {gap, profile});

  // ---- Rigid-flex (rigid-flex.js) ----
  const RF = () => globalThis.WaffleRigidFlex || (() => {throw Error("Rigid-flex support is not loaded.");})();
  const regions = doc => RF().regions(doc);
  const splitRegion = (doc, line, opts) => RF().splitRegion(doc, line, opts);
  const assignStack = (doc, regionId, stackId, defs) => RF().assignStack(doc, regionId, stackId, defs);
  const regionsResolved = (doc, defs) => RF().regionsResolved(doc, defs);
  const setPlanning = on => globalThis.WaffleRigidFlex ? WaffleRigidFlex.setPlanning(on) : false;
  const planning = () => !!globalThis.WaffleRigidFlex?.planning();

  // ---- KiCad ----
  // Board layer table and (setup (stackup ...)) lines for a KiCad 6+ board. KiCad
  // supports single-sided (1-layer) and even copper counts; other odd stacks return stackup: null.
  function kicad(doc, defs) {
    const raw = get(doc, defs), stack = globalThis.WaffleRigidFlex?.builtStack ? WaffleRigidFlex.builtStack(doc, defs, raw) : raw;
    const list = stack.layers, cu = copperOf(stack), n = cu.length;
    const name = l => l.key === "Top" ? "F.Cu" : l.key === "Bottom" ? "B.Cu" : "In" + copperIndex(l.key) + ".Cu";
    const q = s => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    const num = v => String(round(v, 6));
    const copperTable = cu.map(l => [l.key === "Top" ? 0 : l.key === "Bottom" ? 31 : copperIndex(l.key), name(l), l.type === "Plane" ? "power" : "signal", l.name]);
    if (n < 1 || n > 1 && n % 2) return {copper:copperTable, stackup:null, thickness:total(stack)};
    const lines = [], first = list.indexOf(cu[0]), last = list.indexOf(cu.at(-1));
    const outside = (side, layers) => {
      // KiCad has no coverlay layer: coverlay and its adhesive are the mask layer of their side, named by its material.
      const silk = layers.find(l => l.type === "Overlay"), film = layers.find(l => l.type === "Coverlay"), m = film || layers.find(l => l.type === "Solder Mask");
      const h = film ? sum(layers.filter(l => l.type === "Coverlay" || l.type === "Adhesive").map(l => l.thickness)) : m?.thickness;
      const material = film ? " (material " + q(/coverlay/i.test(film.material) ? film.material : (film.material + " coverlay").trim()) + ")"
        : m?.material && m.material !== MASK.material ? " (material " + q(m.material) + ")" : "";
      const F = side === "Top" ? "F" : "B", word = side === "Top" ? "Top" : "Bottom";
      const color = l => l.color && l.type !== "Coverlay" ? " (color " + q(WaffleStackupMaterials.colorName(l.color, l.type === "Overlay") || l.color.toUpperCase() + "FF") + ")" : "";
      return {silk:silk ? "(layer " + q(F + ".SilkS") + " (type " + q(word + " Silk Screen") + ")" + color(silk) + (silk.material ? " (material " + q(silk.material) + ")" : "") + ")" : null,
        mask:m ? "(layer " + q(F + ".Mask") + " (type " + q(word + " Solder Mask") + ")" + color(m) + " (thickness " + num(h) + ")" + material +
          (m.dk != null && m.dk > 0 ? " (epsilon_r " + num(m.dk) + ")" : "") +
          (m.df != null ? " (loss_tangent " + num(m.df) + ")" : "") + ")" : null};
    };
    const top = outside("Top", list.slice(0, first)), bottom = outside("Bottom", list.slice(last + 1));
    if (top.silk) lines.push(top.silk);
    if (top.mask) lines.push(top.mask);
    let d = 0;
    const sheet = v => (v.color ? "(color " + q(v.color) + ") " : "") + "(thickness " + num(v.thickness) + ") (material " + q(v.material || "FR4") + ")" +
      (v.dk != null && v.dk > 0 ? " (epsilon_r " + num(v.dk) + ")" : "") + (v.df != null ? " (loss_tangent " + num(v.df) + ")" : "");
    const emitDielectric = group => {
      if (!group.length) return;
      const main = group.find(v => v.type === "Dielectric") || group[0];
      lines.push("(layer " + q("dielectric " + ++d) + " (type " + q(main.dielectric === "Prepreg" ? "prepreg" : "core") + ") " + group.map(sheet).join(" addsublayer ") + ")");
    };
    if (n === 1) emitDielectric(list.slice(0, first).filter(v => v.type === "Dielectric"));
    cu.forEach((l, i) => {
      lines.push("(layer " + q(name(l)) + " (type \"copper\") (thickness " + num(l.thickness) + "))");
      if (i === n - 1) return;
      emitDielectric(list.slice(list.indexOf(l) + 1, list.indexOf(cu[i + 1])).filter(v => INSULATING.has(v.type)));
    });
    if (n === 1) emitDielectric(list.slice(last + 1).filter(v => v.type === "Dielectric"));
    if (bottom.mask) lines.push(bottom.mask);
    if (bottom.silk) lines.push(bottom.silk);
    const surface = list.find(l => l.type === "Surface Finish");
    lines.push("(copper_finish " + q(surface?.material || "None") + ")", "(dielectric_constraints no)");
    return {copper:copperTable, stackup:["(stackup", ...lines.map(s => "  " + s), ")"], thickness:total(stack)};
  }

  function copperStack(doc, defs) {
    const out = layerDepths(get(doc, defs)).filter(({row}) => isCopper(row) && row.key)
      .map(({row, z}) => {
        const t = +row.thickness || .035;
        return {key: row.key, t, zMid: z + t / 2, type: row.type};
      });
    if (out.length) return out;
    return [{key: "Top", t: .035, zMid: 0, type: "Signal"}, {key: "Bottom", t: .035, zMid: 1.6, type: "Signal"}];
  }

  WaffleKernelHost.when("journal", J => {
    J.onPathReplay?.("stackup", (doc, path, key) => {
      if (path === "stackup" || path.startsWith("stackup.") || path === "" && key === "stackup") touch(doc);
    });
  }, "stackup-touch");

  return Object.freeze({VERSION, OZ, TYPES, LAYER_KEYS, PRESETS, UNASSIGNED_PLANE, unreadable, guard, copperIndex, keyAt, weight, isCopper, isReferenceNet, copperFill, referenceCopper, references, boardNets, planeNet, build, paint, unwritten, preset, blank, normalize, problems,
    stored, derive, get, flexMaterials, copperLayers, copperStack, layerNames, thickness, maskColor, boardColors, layerDepths, layerInfo, drillPairs, backdrillPairs, mirrorProblem, usage, describe, turnedOver, plan, apply, kicad,
    substacks, flexCopper, flexLayers, flexRows, keepUnread, keepSaved, cleanFlex, impedanceProfiles, profileValues, profileAlong, stackAt, signature, revision, touch, resolveProfileLayer, fieldSignature, packFieldResult, delay, pairDelay,
    fabLimits, SOLVER_POLICY, LEGACY_POLICY, DEFAULT_FAB,
    // Shared with the Layer Stack Manager dialog (stackup-ui.js).
    MAX_COPPER, DIELECTRICS, INSULATING:Object.freeze({has:type => INSULATING.has(type)}), SOLVER_QUALITIES, hasDkType, hasDfType, round, sum, total, copperOf, r4,
    policyLimits, profileGeom, profileGeomOpts, compareKey,
    regions, splitRegion, assignStack, regionsResolved, setPlanning, planning, isPlanning:planning});
})();
WaffleKernelHost.provide("stackup", globalThis.WaffleStackup);
