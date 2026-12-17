"use strict";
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
  // A symmetric build-up near 1.6 mm. Dielectrics alternate prepreg and core
  // from the outside in; cores take up what the copper, prepreg and solder
  // mask leave of the target thickness.
  function build(kinds, names = []) {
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
    return finishStack({version:VERSION, layers, drillPairs:[]});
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

  // ---- Validation ----
  function cleanLayer(raw, n) {
    const where = "Layer " + (n + 1);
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
      if (typeof raw.glassStyle === "string" && raw.glassStyle.trim()) layer.glassStyle = raw.glassStyle.trim().slice(0, 32);
      const rc = num(raw.resinPct, 10, 95, 2);
      if (rc != null) layer.resinPct = rc;
    }
    if (raw.type === "Solder Mask" && typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)) layer.color = raw.color;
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
  // Forward compatibility: fields a newer Waffle wrote on a layer or the stack are carried through
  // normalize (so through every stack edit) unchanged. A stack of a newer version, or with a layer
  // type this build doesn't know, can't be read: the board shows a derived stack (stored() is null)
  // and every writer refuses (guard), so the saved stack stays untouched.
  const LAYER_KEYS = ["type", "name", "material", "materialId", "thickness", "dielectric", "dk", "df", "dkFreq", "dispersion", "dkTable",
    "glassStyle", "resinPct", "color", "conductivity", "rfLossFactor", "foil", "roughness", "key", "source", "orig", "uid"]; // the last three: editor rows
  function keepUnknown(o, raw, known) {
    for (const k of Object.keys(raw)) if (!known.includes(k) && !Object.hasOwn(o, k) && k !== "__proto__") o[k] = JSON.parse(JSON.stringify(raw[k] ?? null));
    return o;
  }
  const newerStack = raw => obj(raw) && (typeof raw.version === "number" && raw.version > VERSION || Array.isArray(raw.layers) && raw.layers.some(l => obj(l) && typeof l.type === "string" && !TYPES.includes(l.type)));
  function guard(doc) {
    if (newerStack(doc?.stackup)) throw Error("This board's layer stack was saved by a newer version of Waffle. This version can't change it; it shows a stack derived from the board and keeps the saved one unchanged.");
  }
  // Problems with the order of layers, as sentences. Empty when valid.
  // A substack (minCopper 1) may be a single-sided flex.
  function problems(layers, minCopper = 2) {
    const out = [], idx = layers.map((l, i) => isCopper(l) ? i : -1).filter(i => i >= 0);
    if (idx.length < minCopper) out.push(minCopper > 1 ? "A board needs at least two copper layers." : "A substack needs at least one copper layer.");
    if (idx.length > MAX_COPPER) out.push("Waffle supports at most " + MAX_COPPER + " copper layers.");
    if (!idx.length) return out;
    const first = idx[0], last = idx.at(-1);
    layers.forEach((l, i) => {
      if (l.type === "Dielectric" && (i < first || i > last)) out.push(l.name + ": dielectric layers belong between copper layers.");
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
      seen.add(from + "|" + to); out.push({from, to});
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
      out.push(entry);
    }
    return out.sort((a, b) => (a.side === "bottom" ? 1 : 0) - (b.side === "bottom" ? 1 : 0) || copperIndex(a.toLayer) - copperIndex(b.toLayer));
  }
  // A clean copy of a stored stack. Throws a readable Error when it is unusable.
  function normalize(raw) {
    if (!obj(raw) || !Array.isArray(raw.layers)) throw Error("The layer stack is not readable.");
    if (raw.version != null && raw.version !== VERSION) throw Error("This layer stack was saved by a newer version of Waffle.");
    const layers = raw.layers.map(cleanLayer), issues = problems(layers);
    if (issues.length) throw Error(issues[0]);
    const stack = finishStack({version:VERSION, layers, drillPairs:[]});
    const cuKeys = stack.layers.filter(isCopper).map(l => l.key);
    stack.drillPairs = cleanPairs(raw.drillPairs, cuKeys);
    const bdPairs = cleanBackdrillPairs(raw.backdrillPairs, cuKeys);
    if (bdPairs.length) stack.backdrillPairs = bdPairs;
    if (typeof raw.source === "string") stack.source = raw.source.slice(0, 40);
    Object.assign(stack, cleanExtras(raw, stack));
    return keepUnknown(stack, raw, ["version", "layers", "drillPairs", "backdrillPairs", "source", "derived", ...EXTRAS]);
  }

  // ---- Rigid-flex and impedance extras ----
  const str = (v, max = 80) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  const pt = p => Array.isArray(p) && p.length === 2 && p.every(v => Number.isFinite(+v) && Math.abs(v) < 1e8);
  function cleanSubstack(raw, n, keys, master) {
    const name = str(raw?.name) || "Substack " + (n + 2);
    if (!obj(raw) || !Array.isArray(raw.layers)) throw Error(name + " is not readable.");
    const layers = raw.layers.map((l, i) => {
      const c = cleanLayer(l, i);
      if (!isCopper(c)) return c;
      if (!keys.includes(l.key)) throw Error(name + ": copper layer " + (c.name || i + 1) + " must share a copper layer of the main stack.");
      const m = master.find(x => x.key === l.key);
      return {type:m.type, name:m.name, material:m.material, thickness:m.thickness, key:l.key,
        ...(m.foil ? {foil:m.foil} : null), ...(m.roughness ? {roughness:JSON.parse(JSON.stringify(m.roughness))} : null)};
    });
    const issue = problems(layers, 1)[0];
    if (issue) throw Error(name + ": " + issue);
    const ck = layers.filter(isCopper).map(l => copperIndex(l.key));
    if (ck.some((v, i) => i && v <= ck[i - 1])) throw Error(name + ": shared copper layers must keep the main stack order.");
    return {id:str(raw.id, 64) || "substack-" + (n + 1), name, flex:!!raw.flex, layers};
  }
  const PROFILE_TYPES = ["single", "diff", "cpw", "cpw-diff"];
  const SOLVER_QUALITIES = ["fast", "normal", "fine"];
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
  function cleanExtras(raw, stack) {
    const out = {}, cu = copperOf(stack), keys = cu.map(l => l.key);
    if (obj(raw.main) && (str(raw.main.name) || raw.main.flex)) out.main = {name:str(raw.main.name) || "Main", flex:!!raw.main.flex};
    if (Array.isArray(raw.substacks) && raw.substacks.length) {
      const subs = raw.substacks.map((s, i) => cleanSubstack(s, i, keys, cu)), ids = new Set(["main"]);
      for (const s of subs) {while (ids.has(s.id)) s.id += "-2"; ids.add(s.id);}
      out.substacks = subs;
    }
    const ids = new Set(["main", ...(out.substacks || []).map(s => s.id)]);
    if (Array.isArray(raw.regions) && raw.regions.length) {
      const seen = new Set();
      out.regions = raw.regions.filter(r => obj(r) && Array.isArray(r.points) && r.points.length >= 3 && r.points.every(pt)).map((r, i) => {
        let id = str(r.id, 64) || "region-" + (i + 1);
        while (seen.has(id)) id += "-2";
        seen.add(id);
        return {id, name:str(r.name) || id, stack:ids.has(r.stack) ? r.stack : "main", points:r.points.map(q => [+q[0], +q[1]])};
      });
      if (!out.regions.length) delete out.regions;
    }
    if (Array.isArray(raw.bends) && raw.bends.length) {
      out.bends = raw.bends.filter(b => obj(b) && pt(b.a) && pt(b.b)).map((b, i) => ({id:str(b.id, 64) || "bend-" + (i + 1), name:str(b.name) || "Bend " + (i + 1),
        a:[+b.a[0], +b.a[1]], b:[+b.b[0], +b.b[1]], angle:Number.isFinite(+b.angle) ? Math.max(-180, Math.min(180, +b.angle)) : 90,
        radius:+b.radius > 0 && +b.radius <= 1000 ? +b.radius : 1, width:+b.width >= 0 && +b.width <= 1000 ? +b.width : 0, dynamic:!!b.dynamic,
        ...(Number.isInteger(+b.order) && +b.order >= 1 && +b.order <= 99 ? {order:+b.order} : {})}));
      if (!out.bends.length) delete out.bends;
    }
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
  const EXTRAS = ["main", "substacks", "regions", "bends", "impedanceProfiles", "materials"];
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
  // Every substack, the main (master) stack first, as {id, name, flex, layers}.
  function substacks(stackOrDoc, defs) {
    const stack = stackOrDoc?.layers ? stackOrDoc : get(stackOrDoc, defs);
    return [{id:"main", name:stack.main?.name || (stack.substacks?.length ? "Rigid" : "Main"), flex:!!stack.main?.flex, layers:stack.layers, main:true},
      ...(stack.substacks || []).map(s => ({...s, layers:s.layers.map(l => isCopper(l) ? {...stack.layers.find(m => m.key === l.key), key:l.key} : l)}))];
  }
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
  const copperFill = i => Array.isArray(i.points) && i.points.length >= 3 &&
    (i.kind === "polygon" ? !(i.cutout || i.shelved || i.keepout) : (i.kind === "track" || i.kind === "graphic") && !!i.fill && i.closed !== false && !i.keepout);
  function referenceCopper(pours, items, isNet, outline) {
    const area = new Map(), drawn = new Set(), add = (k, a) => area.set(k, (area.get(k) || 0) + a);
    for (const i of items || []) if (i.layer && copperFill(i) && isNet(i.net || "")) { add(i.layer, Math.abs(WaffleBoardShape.polyArea(i.points))); drawn.add(i.id); }
    for (const r of pours || []) if (r?.layer && isNet(r.net || "") && !drawn.has(r.polygon)) add(r.layer, r.bounds ? (r.bounds[2] - r.bounds[0]) * (r.bounds[3] - r.bounds[1]) : 0);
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
    for (const r of doc?.pcbDrawing?.pours || []) if (r.net) nets.add(r.net);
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
  // existing board nets, or from single-net poured regions on the layer; else UNASSIGNED_PLANE.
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
    const pours = extra?.pours ?? (doc?.pcbDrawing?.pours || []).filter(r => r.layer === key);
    if (pours.length) {
      const pourNets = [...new Set(pours.map(r => r.net).filter(Boolean))];
      if (pourNets.length === 1) return pourNets[0];
    }
    return UNASSIGNED_PLANE;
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
    const U = globalThis.WaffleUndoStore, v = doc?.items ? U?.documentVersions?.(doc) : null, m = v && innerMemo.get(doc);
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
    for (const r of doc?.pcbDrawing?.pours || []) see(r);
    if (v) innerMemo.set(doc, {items: doc.items, length: doc.items.length, defs, library: v.library, pours: v.pours, outer: v.outer, seq: v.seq, value: deepest});
    return deepest;
  }
  function derive(doc, defs, index) {
    const stack = build(Array(deepestInner(doc, defs, index) + 2).fill("Signal"));
    stack.derived = true;
    return stack;
  }
  // The stored stack, or null when there is none (or it cannot be read).
  function stored(doc) {
    if (doc?.stackup == null) return null;
    try {return normalize(doc.stackup);} catch {return null;}
  }
  const get = (doc, defs, index) => stored(doc) || derive(doc, defs, index);
  const copperOf = stack => stack.layers.filter(isCopper);
  const copperLayers = (doc, defs) => copperOf(get(doc, defs)).map(l => l.key);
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
        return (side === "Top" ? s.layers.slice(0, c) : s.layers.slice(d + 1)).find(l => l.type === type);}).find(Boolean);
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
        const i = keys.indexOf(from), j = keys.indexOf(to), valid = i >= 0 && j >= 0 && i !== j;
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
    if (doc?.stackup != null && !stored(doc)) return "its layer stack cannot be read";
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
        if (!bdSet.has(ms + "|" + ml)) return "the layer stack has no " + ms + " → " + ml + " backdrill pair for the mirrored " + bd.side + " → " + bd.toLayer + " backdrill";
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
    for (const r of doc?.pcbDrawing?.pours || []) if (r.layer === key) {u.total++; u.pours++;}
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
    const keys = newCu.map(l => l.key);
    stack.drillPairs = cleanPairs(opts.drillPairs ?? (before.drillPairs || []).map(p => ({from:target(p.from), to:target(p.to)})), keys);
    const nextBdPairs = cleanBackdrillPairs(opts.backdrillPairs ?? (before.backdrillPairs || []).map(p => ({...p, toLayer:target(p.toLayer)})), keys);
    if (nextBdPairs.length) stack.backdrillPairs = nextBdPairs; else delete stack.backdrillPairs;
    // Substacks, profiles, regions and bends: given in the new keys, or carried over.
    try {Object.assign(stack, cleanExtras(opts.extras ?? remapExtras(before, target), stack));}
    catch (error) {issues.push(error.message);}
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
  // and undo-store.js for every record it applies or records under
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
      if (!out.within) out.warning = "Width " + r4(fWidth) + " mm gives " + fResult.z.toFixed(1) + " \u03a9, outside " + target + " \u03a9 \u00b1" + profile.tolerance + " %.";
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
        else return {error:"The target needs a width below the fab minimum " + r4(lim.min) + " mm even at gap " + r4(sMax) + " mm.", unreachable:true, reason:"width", width:r4(lim.min), geometry:g, solved, ...base, ...meta};
      } else if (!r.ok) {
        if (!fab) return {error:r.error, width:r4(width), geometry:g, solved, stack:sub.id, ...meta};
        const need = I.synthesize(geom, {target, min:0.001, max:100}).w, low = r.w === lim.min;
        return {error:low ? "The target needs " + r4(need) + " mm, below the fab minimum width " + r4(lim.min) + " mm." : "The target needs " + r4(need) + " mm, above the " + lim.max + " mm width limit.",
          unreachable:true, reason:low ? "width" : "maxWidth", need:r4(need), width:r4(width), geometry:g, solved, ...base, ...meta};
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
    if (!out.within) out.warning = "Width " + r4(width) + " mm gives " + result.z.toFixed(1) + " \u03a9, outside " + target + " \u03a9 \u00b1" + profile.tolerance + " %.";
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
  const RF = () => globalThis.WaffleRigidFlex || (() => {throw Error("Rigid-flex support (rigid-flex.js) is not loaded.");})();
  const regions = doc => RF().regions(doc);
  const splitRegion = (doc, line, opts) => RF().splitRegion(doc, line, opts);
  const assignStack = (doc, regionId, stackId, defs) => RF().assignStack(doc, regionId, stackId, defs);
  const regionsResolved = (doc, defs) => RF().regionsResolved(doc, defs);
  const setPlanning = on => globalThis.WaffleRigidFlex ? WaffleRigidFlex.setPlanning(on) : false;
  const planning = () => !!globalThis.WaffleRigidFlex?.planning();

  // ---- KiCad ----
  // Board layer table and (setup (stackup ...)) lines for a KiCad 6 board. KiCad
  // supports even copper counts only; odd stacks return stackup: null.
  function kicad(doc, defs) {
    const stack = get(doc, defs), list = stack.layers, cu = copperOf(stack), n = cu.length;
    const name = l => l.key === "Top" ? "F.Cu" : l.key === "Bottom" ? "B.Cu" : "In" + copperIndex(l.key) + ".Cu";
    const q = s => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    const num = v => String(round(v, 6));
    const copperTable = cu.map(l => [l.key === "Top" ? 0 : l.key === "Bottom" ? 31 : copperIndex(l.key), name(l), l.type === "Plane" ? "power" : "signal", l.name]);
    if (n % 2) return {copper:copperTable, stackup:null, thickness:total(stack)};
    const lines = [], first = list.indexOf(cu[0]), last = list.indexOf(cu.at(-1));
    const outside = (side, layers) => {
      const silk = layers.find(l => l.type === "Overlay"), m = layers.find(l => l.type === "Solder Mask");
      const F = side === "Top" ? "F" : "B", word = side === "Top" ? "Top" : "Bottom";
      return {silk:silk ? "(layer " + q(F + ".SilkS") + " (type " + q(word + " Silk Screen") + "))" : null,
        mask:m ? "(layer " + q(F + ".Mask") + " (type " + q(word + " Solder Mask") + ") (thickness " + num(m.thickness) + ")" + (m.dk ? " (epsilon_r " + num(m.dk) + ")" : "") + ")" : null};
    };
    const top = outside("Top", list.slice(0, first)), bottom = outside("Bottom", list.slice(last + 1));
    if (top.silk) lines.push(top.silk);
    if (top.mask) lines.push(top.mask);
    let d = 0;
    cu.forEach((l, i) => {
      lines.push("(layer " + q(name(l)) + " (type \"copper\") (thickness " + num(l.thickness) + "))");
      if (i === n - 1) return;
      const between = list.slice(list.indexOf(l) + 1, list.indexOf(cu[i + 1])).filter(v => v.type === "Dielectric");
      const h = sum(between.map(v => v.thickness)), main = between[0];
      const dk = sum(between.map(v => v.thickness * (v.dk || CORE.dk))) / h, df = sum(between.map(v => v.thickness * (v.df ?? CORE.df))) / h;
      lines.push("(layer " + q("dielectric " + ++d) + " (type " + q(main.dielectric === "Prepreg" ? "prepreg" : "core") + ") (thickness " + num(h) + ") (material " + q(main.material || "FR4") +
        ") (epsilon_r " + num(dk) + ") (loss_tangent " + num(df) + "))");
    });
    if (bottom.mask) lines.push(bottom.mask);
    if (bottom.silk) lines.push(bottom.silk);
    const surface = list.find(l => l.type === "Surface Finish");
    lines.push("(copper_finish " + q(surface?.material || "None") + ")", "(dielectric_constraints no)");
    return {copper:copperTable, stackup:["(stackup", ...lines.map(s => "  " + s), ")"], thickness:total(stack)};
  }

  // ---- Layer Stack Manager dialog ----
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  const button = (text, act, cls, title, opts) => globalThis.WaffleUI.nativeButton(text, act, cls, title, title ? {ariaLabel: title, ...opts} : opts);
  function option(select, value, label, selected) {
    const o = el("option", label ?? value); o.value = value;
    if (selected) o.selected = true;
    select.append(o);
    return o;
  }
  const SIDE_MIN = 260, SIDE_MAX = 440, SIDE_DEFAULT = 320, SIDE_KEY = "atrium-stk-side-w";
  function loadSideW() {
    try { const v = Number(globalThis.localStorage?.getItem(SIDE_KEY)); return Number.isFinite(v) && v >= SIDE_MIN && v <= SIDE_MAX ? v : SIDE_DEFAULT; } catch { return SIDE_DEFAULT; }
  }
  function saveSideW(w) { try { globalThis.localStorage?.setItem(SIDE_KEY, String(Math.round(w))); } catch {} }
  const SWATCH_COLORS = {
    Signal: "#c8873a", Plane: "#9a6526", Prepreg: "#7c9463", Core: "#566e42", Dielectric: "#566e42",
    "Solder Mask": "#2d6a3e", Overlay: "#c2c7ce", "Surface Finish": "#8798ad",
    Coverlay: "#cc8e2e", Adhesive: "#c6a868", Stiffener: "#6f7782"
  };
  const swatchFor = l => l.type === "Dielectric" ? (l.material?.toLowerCase().includes("polyimide") ? "#c88f32" : SWATCH_COLORS[l.dielectric] || SWATCH_COLORS.Dielectric) : (SWATCH_COLORS[l.type] || "#888");
  const shortKey = k => k === "Top" ? "Top" : k === "Bottom" ? "Bot" : k?.replace(/^Inner\s+/, "In") || "";
  function isSymmetric(layers) {
    const core = layers.filter(l => l.type !== "Overlay" && l.type !== "Surface Finish" && l.type !== "Stiffener");
    if (core.length < 2) return true;
    for (let i = 0, j = core.length - 1; i < j; i++, j--) {
      const a = core[i], b = core[j];
      if (isCopper(a) !== isCopper(b)) return false;
      if (!isCopper(a) && a.type !== b.type) return false;
      if (a.type === "Dielectric" && a.dielectric !== b.dielectric) return false;
      if (Math.abs((Number(a.thickness) || 0) - (Number(b.thickness) || 0)) > 0.0025) return false;
    }
    return true;
  }
  function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") {ctx.info?.("Open a board layout to edit its layer stack."); return;}
    const A = globalThis.Waffle, units = A?.units, project = ctx.project, defs = ctx.defs;
    const unit = units ? units.normal(project?.units) : "mm";
    const show = mm => units ? String(units.value(mm, unit, unit === "mil" ? 3 : 5)) : String(round(mm, 5));
    const showShort = mm => {
      if (mm == null || !Number.isFinite(Number(mm))) return "—";
      const v = units ? units.value(mm, unit, unit === "mil" ? 2 : 3) : round(mm, 3);
      return Number(v).toFixed(unit === "mil" ? 1 : 3) + " " + unit;
    };
    const parse = text => units ? units.parse(text, unit) : Number(text);
    const both = mm => units ? units.format(mm, "mm", 3) + " (" + units.format(mm, "mil", 1) + ")" : round(mm, 3) + " mm";
    const start = get(doc, defs);
    let uid = 0;
    let rows = start.layers.map(l => ({uid:++uid, layer:{...l}, orig:isCopper(l) ? l.key : null}));
    const byKey = key => rows.find(r => r.orig === key);
    let pairs = (start.drillPairs || []).map(p => ({a:byKey(p.from), b:byKey(p.to)})).filter(p => p.a && p.b);
    let bdPairsState = (start.backdrillPairs || []).map(p => ({side:p.side, stop:byKey(p.toLayer), stubMax:p.stubMax ?? 0.2, oversize:p.oversize ?? 0.2, ...(p.diameter ? {diameter:p.diameter} : null)})).filter(p => p.stop);
    let moves = new Map(), selected = rows.find(r => isCopper(r.layer)) || rows[0], dirty = false, tab = "stackup";
    let stackSource = start.source || null, pendingRuleLayers = undefined;
    let editingCell = null; // {uid, field} when inline-editing a cell in the flat grid
    // Substacks: their copper rows point at the main-stack row they share (ref),
    // so they follow it when the main stack is reordered or renumbered.
    const mainInfo = {name:start.main?.name || "", flex:!!start.main?.flex};
    let subs = (start.substacks || []).map(s => ({id:s.id, name:s.name, flex:!!s.flex,
      rows:s.layers.map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? byKey(l.key) : null})).filter(r => !isCopper(r.layer) || r.ref)}));
    let view = null;
    const cur = () => view ? view.rows : rows;
    let regionsState = JSON.parse(JSON.stringify(start.regions || [])), bendsState = JSON.parse(JSON.stringify(start.bends || []));
    let customMaterials = JSON.parse(JSON.stringify(start.materials || []));
    const refRow = k => k ? byKey(k) || null : null;
    let profiles = (start.impedanceProfiles || []).map(p => ({...JSON.parse(JSON.stringify(p)),
      layers:new Map(Object.entries(p.layers).map(([k, e]) => [byKey(k), {...e, ...(e.reference ? {reference:e.reference.map(refRow)} : {})}]).filter(([r]) => r))}));
    let profile = profiles[0] || null, profileRow = null;
    const usageCache = new Map();
    const usageOf = key => {if (!usageCache.has(key)) usageCache.set(key, usage(doc, defs, key)); return usageCache.get(key);};
    // Objects that will land on a row: its own plus any moved onto it.
    const objectsOn = row => (row.orig ? usageOf(row.orig).total : 0) + [...moves].filter(([, r]) => r === row).reduce((s, [k]) => s + usageOf(k).total, 0);
    const copperRows = () => rows.filter(r => isCopper(r.layer));
    const keyOfRow = row => {const cu = copperRows(), i = cu.indexOf(row); return i < 0 ? null : keyAt(i, cu.length);};
    const rowLayer = row => row.ref ? {...row.ref.layer, key:keyOfRow(row.ref)} : row.layer;
    const curLayers = () => cur().map(rowLayer);
    const setManualMaterial = (layer, name) => {
      layer.material = name;
      delete layer.materialId;
      if (layer.type === "Surface Finish") {delete layer.rfLossFactor; delete layer.conductivity;}
    };

    // The edited stack-up as a stored record (keys as they will be saved).
    function extras() {
      const out = {}, live = r => r && rows.includes(r) ? keyOfRow(r) : null;
      if (mainInfo.name || mainInfo.flex) out.main = {name:mainInfo.name || "Main", flex:mainInfo.flex};
      if (subs.length) out.substacks = subs.map(s => ({id:s.id, name:s.name, flex:s.flex,
        layers:s.rows.filter(r => !r.ref || rows.includes(r.ref)).map(r => r.ref
          ? {type:r.ref.layer.type, name:r.ref.layer.name, material:"Copper", thickness:r.ref.layer.thickness, key:live(r.ref),
            ...(r.ref.layer.foil ? {foil:r.ref.layer.foil} : null), ...(r.ref.layer.roughness ? {roughness:r.ref.layer.roughness} : null)}
          : {...r.layer})}));
      if (customMaterials.length) out.materials = customMaterials;
      if (regionsState.length) out.regions = regionsState;
      if (bendsState.length) out.bends = bendsState;
      if (profiles.length) out.impedanceProfiles = profiles.map(p => {
        const layers = {};
        for (const [r, e] of p.layers) if (live(r)) {
          const copy = {...e, ...(e.reference ? {reference:e.reference.map(live)} : {})};
          if (p.solver !== "field-solver") delete copy.field;
          layers[live(r)] = copy;
        }
        return {...p, layers};
      });
      return JSON.parse(JSON.stringify(out));
    }
    const serializeBdPairs = (validRows = rows) => bdPairsState.filter(p => validRows.includes(p.stop)).map(p => ({side:p.side, toLayer:keyOfRow(p.stop), stubMax:p.stubMax, oversize:p.oversize, ...(p.diameter ? {diameter:p.diameter} : null)}));
    const draft = () => normalize({version:VERSION, ...(stackSource ? {source:stackSource} : {}), layers:rows.map(r => ({...r.layer})), drillPairs:[],
      backdrillPairs:serializeBdPairs(rows), ...extras()});
    const draftDoc = () => ({kind:"pcb", name:doc.name, outline:doc.outline, boardShape:doc.boardShape, items:[], notes:[], stackup:draft()});

    const d = el("dialog", null, "ui-dialog work-dialog stk-dialog", {"aria-label":"Layer Stack Manager"});
    const head = el("header", null, "stk-head");
    const headLeft = el("div", null, "stk-head-left");
    headLeft.append(el("h2", "Layer Stack Manager", "ui-dialog-title"), el("span", doc.name || "Board", "stk-doc"));
    if (start.derived) headLeft.append(el("span", "Default stack", "ui-badge", {"data-tone":"accent", title:"Default stack · not yet saved with this board"}));
    const headRight = el("div", null, "stk-head-right");
    const importBtn = button("Import…", () => importStackupFile(), "", "Import an Altium .stackup file", {ariaLabel:"Import…"});
    const presetSelect = el("select", null, "ui-field stk-preset", {"aria-label":"Apply a preset stack"});
    presetSelect.onchange = () => {const v = presetSelect.value; presetSelect.value = ""; if (v) usePreset(v);};
    const symBadge = el("span", "Symmetric ✓", "ui-badge stk-sym", {"data-tone":"success"});
    headRight.append(importBtn, presetSelect, symBadge);
    head.append(headLeft, headRight);

    const tabs = el("div", null, "stk-tabs ui-tabs", {"data-strip":"", role:"tablist", "aria-label":"Layer stack views"});
    const panels = {}, tabButtons = {};
    for (const [id, label] of [["stackup", "Stackup"], ["vias", "Via Types"], ["impedance", "Impedance"], ["regions", "Board Regions"]]) {
      const b = button(label, () => select(id), "stk-tab ui-tab");
      b.setAttribute("role", "tab"); b.id = "stk-tab-" + id; b.setAttribute("aria-controls", "stk-panel-" + id);
      tabButtons[id] = b; tabs.append(b);
      panels[id] = el("section", null, "stk-panel ui-dialog-body", {role:"tabpanel", id:"stk-panel-" + id, "aria-labelledby":"stk-tab-" + id});
    }
    tabs.addEventListener("keydown", e => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const ids = Object.keys(tabButtons), next = ids[(ids.indexOf(tab) + (e.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length];
      select(next); tabButtons[next].focus(); e.preventDefault();
    });
    const message = el("div", null, "stk-message", {role:"status", "aria-live":"polite"});
    const summary = el("div", null, "stk-summary");
    function say(text, kind) {message.replaceChildren(); message.dataset.kind = kind || ""; message.className = kind === "error" ? "ui-notice stk-message" : "ui-status-line stk-message"; if (kind === "error") message.dataset.tone = "danger"; else delete message.dataset.tone; if (text) message.append(el("span", text));}
    let solveEpoch = 0, solveDebounce = null, dialogClosed = false, fieldRun = null;
    function cancelFieldSolve() {solveEpoch++; clearTimeout(solveDebounce); solveDebounce = null; fieldRun = null;}
    function changed() {dirty = true; cancelFieldSolve(); paintSummary(); paintInspector();}

    // Active drill spans resolved to row indices in the current list.
    function resolvedSpans() {
      const cu = copperRows(), top = cu[0], bottom = cu.at(-1), fromRow = new Map(cu.filter(r => r.orig).map(r => [r.orig, r]));
      const out = [], seen = new Set();
      const push = (a, b) => {
        if (!a || !b || a === b) return;
        const [x, y] = rows.indexOf(a) <= rows.indexOf(b) ? [a, b] : [b, a];
        const id = x.uid + "|" + y.uid;
        if (seen.has(id)) return;
        seen.add(id);
        const ix = cu.indexOf(x) + 1, iy = cu.indexOf(y) + 1;
        const kind = x === top && y === bottom ? "through" : x === top || y === bottom ? "blind" : "buried";
        out.push({a:x, b:y, kind, label:(kind === "blind" && iy - ix === 1 ? "µ" : "") + ix + "–" + iy});
      };
      if (top && bottom) push(top, bottom);
      for (const p of pairs) push(p.a, p.b);
      for (const u of drillPairs(doc, defs)) {
        if (!u.used) continue;
        const target = k => fromRow.get(k) || moves.get(k);
        push(target(u.from), target(u.to));
      }
      return out;
    }

    // Stackup tab: split layout (Altium-style flat grid + via spans on left, interactive SVG cross-section + layer properties on right).
    const split = el("div", null, "stk-split");
    const mainPane = el("div", null, "stk-main");
    const splitter = el("div", null, "ui-splitter stk-splitter", {role:"separator", "aria-orientation":"vertical", "aria-label":"Resize inspector", tabindex:"0"});
    const sidePane = el("aside", null, "stk-side", {"aria-label":"Stackup preview and layer properties"});
    split.append(mainPane, splitter, sidePane);
    panels.stackup.classList.add("stk-panel-split");
    panels.stackup.append(split);

    let sideW = loadSideW();
    const setSideW = (w, persist) => {
      sideW = Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(w)));
      split.style.setProperty("--stk-side-w", sideW + "px");
      splitter.setAttribute("aria-valuenow", String(sideW));
      splitter.setAttribute("aria-valuemin", String(SIDE_MIN));
      splitter.setAttribute("aria-valuemax", String(SIDE_MAX));
      if (persist) saveSideW(sideW);
    };
    setSideW(sideW, false);
    splitter.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      const startX = e.clientX, startW = sideW;
      splitter.dataset.dragging = "";
      globalThis.WafflePointerDrag?.follow(splitter, e, {
        move: ev => setSideW(startW - (ev.clientX - startX), false),
        end: () => {delete splitter.dataset.dragging; saveSideW(sideW);}
      });
    });
    splitter.addEventListener("dblclick", () => setSideW(SIDE_DEFAULT, true));
    splitter.addEventListener("keydown", e => {
      const step = e.shiftKey ? 32 : 12;
      if (e.key === "ArrowLeft") {e.preventDefault(); setSideW(sideW + step, true);}
      else if (e.key === "ArrowRight") {e.preventDefault(); setSideW(sideW - step, true);}
      else if (e.key === "Home") {e.preventDefault(); setSideW(SIDE_MIN, true);}
      else if (e.key === "End") {e.preventDefault(); setSideW(SIDE_MAX, true);}
    });

    // Substack & Layer toolbar (single compact row on rigid boards; extra substack edit strip appears only when a flex/extra substack is active).
    const toolbar = el("div", null, "stk-toolbar", {role:"toolbar", "aria-label":"Layer stack commands"});
    const subSelect = el("select", null, "ui-field stk-select", {"aria-label":"Substack"});
    const newFlexBtn = button("New flex…", () => newSub(), "", "Add a two-layer flex substack sharing the outer copper layers", {size:"sm"});
    const addMenuItems = () => [
      {label:"Signal layer", run:() => insert(1, "Signal")},
      {label:"Plane layer", run:() => insert(1, "Plane")},
      "-",
      {label:"Dielectric · Prepreg", run:() => insert(1, "Prepreg")},
      {label:"Dielectric · Core", run:() => insert(1, "Core")},
      {label:"Dielectric · Polyimide", run:() => insert(1, "Polyimide")},
      "-",
      {label:"Solder Mask", run:() => insert(1, "Solder Mask")},
      {label:"Overlay", run:() => insert(1, "Overlay")},
      {label:"Surface Finish", run:() => insert(1, "Surface Finish")},
      "-",
      {label:"Coverlay", run:() => insert(1, "Coverlay")},
      {label:"Adhesive", run:() => insert(1, "Adhesive")},
      {label:"Stiffener", run:() => insert(1, "Stiffener")},
      "-",
      {label:"Insert Signal above", run:() => insert(0, "Signal")},
      {label:"Insert Dielectric above", run:() => insert(0, "Prepreg")}
    ];
    const addLayerBtn = button("Add layer", null, "", "Add a layer to the stack", {size:"sm"});
    if (globalThis.WaffleNavCommon?.actionMenu) WaffleNavCommon.actionMenu(addLayerBtn, addMenuItems);
    else addLayerBtn.onclick = () => insert(1, "Signal");
    const upBtn = button("Move up", () => shift(-1), "", "Move the selected layer up", {size:"sm"});
    const downBtn = button("Move down", () => shift(1), "", "Move the selected layer down", {size:"sm"});
    const delBtn = button("Delete", () => remove(selected), "", "Delete the selected layer", {variant:"quiet", size:"sm"});
    toolbar.append(el("span", "Substack", "stk-label"), subSelect, newFlexBtn, el("span", null, "stk-sep"), addLayerBtn, upBtn, downBtn, delBtn);

    const subEditBar = el("div", null, "stk-toolbar stk-subbar", {role:"toolbar", "aria-label":"Substack properties"});
    const subName = el("input", null, "ui-field stk-text stk-subname", {type:"text", "aria-label":"Substack name", spellcheck:"false"});
    const subFlex = el("input", null, "ui-checkbox", {type:"checkbox", "aria-label":"Flex substack"});
    const flexLabel = el("label", null, "stk-check"); flexLabel.append(subFlex, el("span", "Flex"));
    const delSub = button("Delete substack", () => deleteSub(), "", "Delete this substack; its regions return to the main stack", {variant:"danger", size:"sm"});
    subEditBar.append(el("span", "Name", "stk-label"), subName, flexLabel, delSub);

    subSelect.onchange = () => {view = subs.find(s => s.id === subSelect.value) || null; editingCell = null; selected = cur().find(r => isCopper(rowLayer(r))) || cur()[0]; paintSubBar(); paintRows();};
    subName.onchange = () => {const v = subName.value.trim().slice(0, 80); if (view) view.name = v || view.name; else mainInfo.name = v; changed(); paintSubBar();};
    subFlex.onchange = () => {if (view) view.flex = subFlex.checked; else mainInfo.flex = subFlex.checked; changed();};
    function paintSubBar() {
      subSelect.replaceChildren();
      option(subSelect, "main", (mainInfo.name || (subs.length ? "Rigid" : "Main")) + (subs.length ? " (Rigid)" : " (main)"), !view);
      for (const s of subs) option(subSelect, s.id, s.name + (s.flex ? " · flex" : ""), view === s);
      subName.value = view ? view.name : mainInfo.name || (subs.length ? "Rigid" : "Main");
      subFlex.checked = view ? view.flex : mainInfo.flex;
      delSub.disabled = !view;
      subEditBar.hidden = !view && !subs.length;
    }
    function newSub() {
      const cu = copperRows(), refs = [cu[0], cu.at(-1)], ids = new Set(["main", ...subs.map(s => s.id)]);
      let n = subs.length + 1; while (ids.has("flex-" + n)) n++;
      const layers = flexLayers(refs.map(keyOfRow), refs.map(r => ({...r.layer, key:keyOfRow(r)})));
      const s = {id:"flex-" + n, name:"Flex " + n, flex:true, rows:layers.map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? refs.find(r => keyOfRow(r) === l.key) : null}))};
      subs.push(s); view = s; editingCell = null; selected = s.rows.find(r => r.ref); changed(); paintSubBar(); paintRows();
      say(s.name + " added. Assign it to board regions on the Board Regions tab.", "");
    }
    function deleteSub() {
      if (!view) return;
      const gone = view;
      subs = subs.filter(s => s !== gone);
      for (const r of regionsState) if (r.stack === gone.id) r.stack = "main";
      for (const p of profiles) if (p.stack === gone.id) delete p.stack;
      view = null; editingCell = null; selected = rows.find(r => isCopper(r.layer)) || rows[0]; changed(); paintSubBar(); paintRows();
      say(gone.name + " deleted. Its regions use the main stack.", "");
    }

    function paintPresets() {
      presetSelect.replaceChildren(); option(presetSelect, "", "Presets…");
      if (view) {option(presetSelect, "flex1", "Flex · 1 layer (Top)"); option(presetSelect, "flex2", "Flex · 2 layers (Top, Bottom)");}
      else for (const p of PRESETS) option(presetSelect, p.id, p.label);
    }

    const wrap = el("div", null, "stk-table-wrap");
    const gridRow = el("div", null, "stk-grid-split");
    const table = el("table", null, "ui-table stk-table", {"aria-label":"Layer stack, top to bottom"});
    const thead = el("thead"), hr = el("tr"), rightCols = new Set(["#", "Weight", "Thickness", "Dk", "Df"]);
    for (const h of ["#", "Name", "Material", "Type", "Weight", "Thickness", "Dk", "Df"]) hr.append(el("th", h, rightCols.has(h) ? "stk-r" : null, {scope:"col"}));
    thead.append(hr); const tbody = el("tbody"); table.append(thead, tbody);
    const viaCol = el("div", null, "stk-via-col", {role:"button", tabindex:"0", "aria-label":"Via Spans — edit drill pairs on Via Types", title:"Drill pairs — click to edit on Via Types"});
    const viaColHead = el("div", "Via Spans", "stk-via-head");
    const viaColBody = el("div", null, "stk-via-body");
    viaCol.append(viaColHead, viaColBody);
    viaCol.onclick = () => select("vias");
    viaCol.onkeydown = e => {if (e.key === "Enter" || e.key === " ") {e.preventDefault(); select("vias");}};
    gridRow.append(table, viaCol);
    wrap.append(gridRow);
    const note = el("p", null, "stk-note");
    mainPane.append(toolbar, subEditBar, wrap, note);

    // Right inspector: Stackup Cross-Section + Selected Layer Properties
    const visSec = el("section", null, "ui-section stk-vis-sec");
    const visHead = el("div", null, "ui-section-head", {"data-quiet":""});
    const visTitle = el("h3", "Stackup Cross-Section", "ui-section-title");
    const visMeta = el("span", "", "stk-vis-meta");
    visHead.append(visTitle, visMeta);
    const visStage = el("div", null, "stk-vis-stage");
    visSec.append(visHead, visStage);

    const propSec = el("section", null, "ui-section stk-props-sec");
    const propHead = el("div", null, "ui-section-head", {"data-quiet":""});
    const propTitle = el("h3", "Layer Properties", "ui-section-title");
    const propBadge = el("span", "", "ui-badge", {"data-tone":"accent"});
    propHead.append(propTitle, propBadge);
    const propBody = el("div", null, "stk-props-body");
    propSec.append(propHead, propBody);
    sidePane.append(visSec, propSec);

    function cell(row, field, input) {input.dataset.uid = row.uid; input.dataset.field = field; return input;}
    function numberInput(row, field, value, label, onValue, opts = {}) {
      const cls = opts.inline ? "ui-field stk-inline-edit stk-r" : "ui-field stk-num";
      const attrs = {type:"text", inputmode:"decimal", "aria-label":label, spellcheck:"false", ...(opts.inline ? {"data-grid-editing":""} : {})};
      const input = cell(row, field, el("input", null, cls, attrs));
      input.value = value;
      if (field === "thickness") input.dataset.unit = unit; else input.dataset.numericUnit = field === "weight" ? "oz/ft²" : "";
      input.onchange = () => {
        const v = opts.parse ? opts.parse(input.value) : Number(input.value);
        if (!Number.isFinite(v) || v < (opts.min ?? 0) || v > (opts.max ?? 1e6) || (opts.positive && !(v > 0))) {
          say(label + ": enter " + (opts.hint || "a valid number") + ".", "error"); input.value = opts.text ? opts.text() : value; input.select(); return;
        }
        onValue(v); say(""); changed();
      };
      return input;
    }

    const svgNS = "http://www.w3.org/2000/svg";
    function svg(tag, attrs, text) {const n = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); if (text != null) n.textContent = text; return n;}

    // Paint the row-aligned Via Spans graphic beside the flat grid.
    function paintViaColumn() {
      viaColBody.replaceChildren();
      const list = cur(), spans = view ? [] : resolvedSpans();
      viaCol.hidden = !!view;
      if (view || !list.length) return;
      const ROW_H = 30, PITCH = 30, colW = Math.max(68, spans.length * PITCH + 18), H = list.length * ROW_H;
      const startX = (colW - (spans.length - 1) * PITCH) / 2;
      const pic = svg("svg", {width:colW, height:H, viewBox:"0 0 " + colW + " " + H, class:"stk-via-svg", role:"img", "aria-label":spans.length + " via span" + (spans.length === 1 ? "" : "s")});
      // Subtle row hairlines to line up cleanly with the table rows.
      list.forEach((_, idx) => {
        pic.append(svg("line", {x1:0, x2:colW, y1:(idx + 1) * ROW_H - 0.5, y2:(idx + 1) * ROW_H - 0.5, stroke:"var(--soft)", "stroke-width":"1"}));
      });
      spans.forEach((sp, sIdx) => {
        const iA = list.indexOf(sp.a), iB = list.indexOf(sp.b);
        if (iA < 0 || iB < 0) return;
        const x = startX + sIdx * PITCH;
        const y1 = iA * ROW_H + ROW_H / 2, y2 = iB * ROW_H + ROW_H / 2;
        // Span label above top pad
        pic.append(svg("text", {x, y:Math.max(10, y1 - 8), "text-anchor":"middle", fill:"var(--muted)", "font-size":"9.5", "font-family":"var(--mono)"}, sp.label));
        // Outer copper barrel + inner drill bore
        pic.append(svg("rect", {x:x - 3, y:y1, width:6, height:Math.max(4, y2 - y1), fill:"#c8873a", rx:1}));
        pic.append(svg("rect", {x:x - 1.4, y:y1 + 1, width:2.8, height:Math.max(2, y2 - y1 - 2), fill:"#2b2116"}));
        // Top & bottom copper lands
        pic.append(svg("rect", {x:x - 6, y:y1 - 2.5, width:12, height:5, fill:"#d89640", stroke:"#7a4b16", "stroke-width":"0.6", rx:1}));
        pic.append(svg("rect", {x:x - 6, y:y2 - 2.5, width:12, height:5, fill:"#d89640", stroke:"#7a4b16", "stroke-width":"0.6", rx:1}));
      });
      viaColBody.append(pic);
    }

    // Live interactive cross-section SVG for the active stack / substack.
    function paintCrossSection() {
      visStage.replaceChildren();
      const list = cur(), cu = copperRows(), layers = curLayers();
      const totalMm = sum(layers.filter(l => l.type !== "Stiffener").map(l => Number(l.thickness) || 0));
      visMeta.textContent = (units ? units.format(totalMm, "mm", 3) + " · " + units.format(totalMm, "mil", 0) : round(totalMm, 3) + " mm");
      if (!list.length) return;
      const W = 324, BX = 34, BW = 142, RX = BX + BW + 10, MIN_LABEL_GAP = 11;
      // Compute proportional visual heights with legible bounds so thin copper & mask stay crisp.
      const rawH = list.map(r => {
        const l = rowLayer(r);
        if (l.type === "Overlay" || l.type === "Surface Finish") return 5;
        if (l.type === "Solder Mask" || l.type === "Coverlay") return 9;
        if (isCopper(l)) return Math.max(12, Math.min(18, 10 + (l.thickness / OZ) * 3.5));
        if (l.type === "Adhesive") return 8;
        return Math.max(16, Math.min(54, 14 + Math.sqrt(Math.max(0.02, l.thickness)) * 34));
      });
      const targetBody = 178, sumRaw = sum(rawH), scale = sumRaw > targetBody ? targetBody / sumRaw : 1;
      const heights = rawH.map((h, i) => {
        const l = rowLayer(list[i]);
        const minH = l.type === "Overlay" || l.type === "Surface Finish" ? 4 : isCopper(l) ? 10 : l.type === "Solder Mask" || l.type === "Coverlay" ? 7 : 14;
        return Math.max(minH, Math.round(h * scale));
      });
      // Pool-Adjacent-Violators layout pass guarantees >= MIN_LABEL_GAP between adjacent right-hand labels.
      let rawY = 0;
      const rawYs = heights.map(h => {const r = {y:rawY, h, cy:rawY + h / 2}; rawY += h; return r;});
      const blocks = rawYs.map((r, i) => ({sum:r.cy - i * MIN_LABEL_GAP, count:1}));
      for (let i = 0; i < blocks.length - 1; ) {
        if (blocks[i].sum / blocks[i].count > blocks[i + 1].sum / blocks[i + 1].count) {
          blocks[i].sum += blocks[i + 1].sum; blocks[i].count += blocks[i + 1].count;
          blocks.splice(i + 1, 1); if (i > 0) i--;
        } else i++;
      }
      const rawLabelYs = [];
      for (const b of blocks) {
        const v = b.sum / b.count;
        for (let k = 0; k < b.count; k++) rawLabelYs.push(v + rawLabelYs.length * MIN_LABEL_GAP);
      }
      const padTop = Math.max(12, Math.ceil(10 - rawLabelYs[0]));
      const padBot = Math.max(12, Math.ceil(rawLabelYs.at(-1) - rawY + 10));
      const ys = rawYs.map(r => ({y:r.y + padTop, h:r.h, cy:r.cy + padTop}));
      const labelYs = rawLabelYs.map(v => v + padTop);
      const H = rawY + padTop + padBot;
      const pic = svg("svg", {viewBox:"0 0 " + W + " " + H, class:"stk-stack-svg", role:"img", "aria-label":"Interactive layer stack cross-section"});
      const defsNode = svg("defs");
      // Subtle prepreg diagonal hatch & core crosshatch patterns
      const ppPat = svg("pattern", {id:"stk-pat-pp", width:6, height:6, patternUnits:"userSpaceOnUse", patternTransform:"rotate(45)"});
      ppPat.append(svg("rect", {width:6, height:6, fill:"#8fa675"}), svg("line", {x1:0, y1:0, x2:0, y2:6, stroke:"#738a5b", "stroke-width":"1.5"}));
      const corePat = svg("pattern", {id:"stk-pat-core", width:8, height:8, patternUnits:"userSpaceOnUse"});
      corePat.append(svg("rect", {width:8, height:8, fill:"#5c7348"}), svg("path", {d:"M0 4h8M4 0v8", stroke:"#4c613b", "stroke-width":"0.8"}));
      const flexPat = svg("pattern", {id:"stk-pat-flex", width:8, height:8, patternUnits:"userSpaceOnUse", patternTransform:"rotate(45)"});
      flexPat.append(svg("rect", {width:8, height:8, fill:"#c98e30"}), svg("line", {x1:0, y1:0, x2:0, y2:8, stroke:"#b37a22", "stroke-width":"1.2"}));
      defsNode.append(ppPat, corePat, flexPat);
      pic.append(defsNode);

      const dielFill = l => (l.material || "").toLowerCase().includes("polyimide") ? "url(#stk-pat-flex)" : l.dielectric === "Prepreg" ? "url(#stk-pat-pp)" : "url(#stk-pat-core)";
      const spans = view ? [] : resolvedSpans();

      // Left dimension bracket for total board thickness
      const dimX = 18, topY = ys[0].y, botY = ys.at(-1).y + ys.at(-1).h;
      pic.append(
        svg("line", {x1:dimX, x2:dimX, y1:topY + 2, y2:botY - 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("line", {x1:dimX - 3, x2:dimX + 3, y1:topY + 2, y2:topY + 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("line", {x1:dimX - 3, x2:dimX + 3, y1:botY - 2, y2:botY - 2, stroke:"var(--muted)", "stroke-width":"1"}),
        svg("text", {x:dimX - 4, y:(topY + botY) / 2, "text-anchor":"middle", fill:"var(--muted)", "font-size":"9", "font-family":"var(--mono)",
          transform:"rotate(-90 " + (dimX - 4) + " " + ((topY + botY) / 2) + ")"}, round(totalMm, 2).toFixed(2) + " mm")
      );

      // Draw each layer band (clickable to select the layer!)
      list.forEach((row, i) => {
        const l = rowLayer(row), {y:ly, h:lh, cy} = ys[i], labelY = labelYs[i], isSel = row === selected;
        const g = svg("g", {class:"stk-svg-band", tabindex:"0", role:"button", "aria-pressed":String(isSel), "aria-label":"Select " + l.name});
        g.onclick = () => selectRow(row);
        g.onkeydown = e => {if (e.key === "Enter" || e.key === " ") {e.preventDefault(); selectRow(row);}};

        if (l.type === "Overlay") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"transparent"}));
          for (const ox of [BX + 14, BX + 56, BX + 102]) g.append(svg("rect", {x:ox, y:ly + 1, width:16, height:Math.max(2, lh - 2), fill:"var(--ink)", "fill-opacity":"0.35", stroke:"var(--line-strong)", "stroke-width":"0.5", rx:0.5}));
        } else if (l.type === "Solder Mask") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#2d6a3e"}));
        } else if (l.type === "Coverlay") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#b87d24"}));
        } else if (l.type === "Surface Finish") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#8fa1b5"}));
        } else if (l.type === "Adhesive") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#c6a868"}));
        } else if (l.type === "Stiffener") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"#6f7782"}));
        } else if (l.type === "Dielectric") {
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:dielFill(l)}));
          if (lh >= 22) {
            const label = (l.material || l.dielectric || "Core") + (l.dk ? " · Dk " + round(l.dk, 2) : "");
            g.append(svg("text", {x:BX + BW / 2, y:cy + 3, "text-anchor":"middle", fill:"#eef3ea", "font-size":"8.5", "font-weight":"500"}, label));
          }
        } else if (l.type === "Signal") {
          // Subtle dielectric/mask backdrop + etched copper trace segments
          g.append(svg("rect", {x:BX, y:ly, width:BW, height:lh, fill:"var(--soft)"}));
          const segs = [[8, 20], [34, 16], [56, 24], [86, 18], [110, 24]];
          for (const [sx, sw] of segs) g.append(svg("rect", {x:BX + sx, y:ly + 1, width:sw, height:Math.max(4, lh - 2), fill:"#d6923c", stroke:"#855217", "stroke-width":"0.7", rx:0.8}));
        } else if (l.type === "Plane") {
          g.append(svg("rect", {x:BX, y:ly + 0.5, width:BW, height:Math.max(4, lh - 1), fill:"#b8732a", stroke:"#7a4b16", "stroke-width":"0.6"}));
        }

        // Right-hand callout label + subtle leader tick when vertically displaced
        const copperN = cu.indexOf(row.ref || row);
        let rightTxt = "";
        if (copperN >= 0) rightTxt = "L" + (copperN + 1) + " " + shortKey(keyAt(copperN, cu.length)) + " · " + (l.type === "Plane" ? "Plane" : weight(l.thickness) + " oz");
        else if (l.type === "Dielectric") rightTxt = (l.dielectric === "Prepreg" ? "PP" : "Core") + " · " + round(l.thickness, 2).toFixed(2) + " mm";
        else if (l.type === "Solder Mask" || l.type === "Coverlay") rightTxt = (l.type === "Coverlay" ? "Coverlay" : "Mask") + " · " + Math.round(l.thickness * 1000) + " µm";
        else rightTxt = l.name;
        const shownTxt = rightTxt.length > 26 ? rightTxt.slice(0, 25) + "…" : rightTxt;
        if (Math.abs(labelY - cy) > 0.5) {
          g.append(svg("line", {x1:BX + BW + 1, y1:cy, x2:RX - 3, y2:labelY, stroke:isSel ? "var(--accent)" : "var(--line-strong)", "stroke-width":"0.75"}));
        }
        g.append(svg("text", {x:RX, y:labelY + 3, fill:isSel ? "var(--accent-text)" : "var(--muted)", "font-size":copperN >= 0 ? "9" : "8.5", "font-weight":isSel || copperN >= 0 ? "600" : "400"}, shownTxt));

        if (isSel) {
          g.append(svg("rect", {x:BX - 3, y:ly - 1, width:BW + 6, height:lh + 2, fill:"var(--accent)", "fill-opacity":"0.14", stroke:"var(--accent)", "stroke-width":"1.4", rx:2}));
        }
        g.append(svg("rect", {class:"stk-svg-focus", x:BX - 3, y:ly - 1, width:BW + 6, height:lh + 2, rx:2}));
        pic.append(g);
      });

      // Overlay plated via barrels inside the cross-section
      spans.slice(0, 3).forEach((sp, idx) => {
        const iA = list.indexOf(sp.a), iB = list.indexOf(sp.b);
        if (iA < 0 || iB < 0) return;
        const vx = idx === 0 ? BX + 15 : BX + BW - 16 - (idx - 1) * 18;
        const y1 = ys[iA].y + 1, y2 = ys[iB].y + ys[iB].h - 1;
        // Anti-pad clearance cutouts on internal planes match adjacent dielectric
        for (let k = iA + 1; k < iB; k++) {
          if (rowLayer(list[k]).type === "Plane") {
            const adj = [list[k - 1], list[k + 1]].map(x => x && rowLayer(x)).find(x => x?.type === "Dielectric");
            pic.append(svg("rect", {x:vx - 7, y:ys[k].y, width:14, height:ys[k].h, fill:adj ? dielFill(adj) : "var(--surface)"}));
          }
        }
        pic.append(
          svg("rect", {x:vx - 4, y:y1, width:8, height:Math.max(4, y2 - y1), fill:"#d6923c", stroke:"#7a4b16", "stroke-width":"0.6"}),
          svg("rect", {x:vx - 1.8, y:y1, width:3.6, height:Math.max(4, y2 - y1), fill:"var(--surface)"}),
          svg("rect", {x:vx - 7, y:y1 - 1, width:14, height:4, fill:"#e2a14c", stroke:"#7a4b16", "stroke-width":"0.6", rx:0.5}),
          svg("rect", {x:vx - 7, y:y2 - 3, width:14, height:4, fill:"#e2a14c", stroke:"#7a4b16", "stroke-width":"0.6", rx:0.5})
        );
      });

      visStage.append(pic);
    }

    // Selected Layer Properties inspector (clean .ui-prop-row rows synchronized with the flat grid).
    function paintLayerProps() {
      propBody.replaceChildren();
      if (!selected) {propBadge.textContent = "None"; propBody.append(el("p", "Select a layer in the stack to edit its properties.", "stk-note")); return;}
      const row = selected, l = rowLayer(row), shared = !!row.ref, cu = copperRows();
      const copperN = cu.indexOf(shared ? row.ref : row);
      propBadge.textContent = copperN >= 0 ? "L" + (copperN + 1) + " · " + keyAt(copperN, cu.length) : l.type;
      const addProp = (label, control) => {
        const pr = el(control.matches?.("input,select,textarea,.ui-field-measure") ? "label" : "div", null, "ui-prop-row");
        pr.append(el("span", label), control);
        propBody.append(pr);
      };
      // Name
      if (shared) addProp("Name", el("span", l.name + " (shared)", "ui-prop-value"));
      else {
        const nameIn = el("input", null, "ui-field", {type:"text", "aria-label":"Selected layer name", spellcheck:"false"});
        nameIn.value = l.name;
        nameIn.onchange = () => {row.layer.name = nameIn.value.trim() || row.layer.type; nameIn.value = row.layer.name; changed(); paintRows();};
        addProp("Name", nameIn);
      }
      // Type
      if (shared) {
        const used = new Set(view.rows.map(r => r.ref).filter(Boolean));
        const s = el("select", null, "ui-field", {"aria-label":"Shared main-stack copper layer"});
        for (const r of cu) if (r === row.ref || !used.has(r)) option(s, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", r === row.ref);
        s.onchange = () => {row.ref = cu.find(r => String(r.uid) === s.value) || row.ref; changed(); paintRows();};
        addProp("Shares", s);
      } else if (isCopper(l) || l.type === "Dielectric") {
        const s = el("select", null, "ui-field", {"aria-label":"Selected layer type"});
        for (const v of isCopper(l) ? ["Signal", "Plane"] : DIELECTRICS) option(s, v, v, (isCopper(l) ? l.type : l.dielectric) === v);
        s.onchange = () => {if (isCopper(l)) row.layer.type = s.value; else row.layer.dielectric = s.value; changed(); paintRows();};
        addProp("Type", s);
      } else addProp("Type", el("span", l.type, "ui-prop-value"));
      // Material & Library picker
      const ML = WaffleStackupMaterials;
      if (shared) addProp("Material", el("span", "Copper", "ui-prop-value"));
      else if (l.type !== "Overlay") {
        const matList = l.type === "Dielectric" || l.type === "Adhesive" ? ML.list("laminate", customMaterials)
          : l.type === "Coverlay" ? [...ML.list("laminate", customMaterials), ...ML.list("mask", customMaterials).filter(m => /coverlay/i.test(m.id + " " + m.name))]
          : l.type === "Solder Mask" ? ML.list("mask", customMaterials)
          : l.type === "Surface Finish" ? ML.list("finish", customMaterials) : null;
        if (matList) {
          const libSel = el("select", null, "ui-field", {"aria-label":"Material library preset"});
          option(libSel, "", "Custom / manual…", !l.materialId);
          for (const item of matList) {
            const detail = item.dk ? " · Dk " + item.dk + (item.df != null ? " / Df " + item.df : "") : (item.thickness ? " · " + showShort(item.thickness) : "");
            option(libSel, item.id, item.name + detail, l.materialId === item.id);
          }
          libSel.onchange = () => {
            if (!libSel.value) {setManualMaterial(row.layer, row.layer.material); changed(); paintRows(); return;}
            ML.applyToLayer(row.layer, libSel.value, {custom:customMaterials, applyThickness:l.type === "Surface Finish" || l.type === "Solder Mask"});
            changed(); paintRows();
          };
          addProp("Library", libSel);
        }
        const matIn = el("input", null, "ui-field", {type:"text", "aria-label":"Selected layer material", spellcheck:"false"});
        matIn.value = l.material || "";
        matIn.onchange = () => {setManualMaterial(row.layer, matIn.value.trim()); changed(); paintRows();};
        addProp("Material", matIn);
      }
      // Dielectric glass weave style & resin content
      if (!shared && l.type === "Dielectric") {
        const gPair = el("div", null, "stk-prop-pair");
        const gSel = el("select", null, "ui-field", {"aria-label":"Glass weave style"});
        option(gSel, "", "None", !l.glassStyle);
        for (const g of ML.list("glass", customMaterials)) option(gSel, g.id, g.name + " (" + g.resinPct + "%)", l.glassStyle === g.id);
        gSel.onchange = () => {
          if (!gSel.value) {delete row.layer.glassStyle; delete row.layer.resinPct; changed(); paintRows(); return;}
          const lam = ML.find(row.layer.materialId || row.layer.material, "laminate", customMaterials) || {dk:row.layer.dk || 4.2, df:row.layer.df ?? 0.02};
          const adj = ML.glassAdjusted(lam, gSel.value, undefined, customMaterials);
          row.layer.glassStyle = gSel.value;
          row.layer.resinPct = adj.resinPct;
          row.layer.dk = adj.dk;
          row.layer.df = adj.df;
          changed(); paintRows();
        };
        const rcBox = el("span", null, "ui-field-measure");
        const rcIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Resin content percent", spellcheck:"false"});
        rcIn.value = l.resinPct != null ? String(l.resinPct) : "";
        rcIn.onchange = () => {
          if (!rcIn.value.trim()) {delete row.layer.resinPct; changed(); paintRows(); return;}
          const v = Number(rcIn.value);
          if (!Number.isFinite(v) || v < 10 || v > 95) {say("Resin content: enter a percentage from 10 to 95.", "error"); rcIn.value = row.layer.resinPct ?? ""; return;}
          row.layer.resinPct = round(v, 1);
          if (row.layer.glassStyle) {
            const lam = ML.find(row.layer.materialId || row.layer.material, "laminate", customMaterials) || {dk:row.layer.dk || 4.2, df:row.layer.df ?? 0.02};
            const adj = ML.glassAdjusted(lam, row.layer.glassStyle, v, customMaterials);
            row.layer.dk = adj.dk; row.layer.df = adj.df;
          }
          say(""); changed(); paintRows();
        };
        rcBox.append(rcIn, el("span", "% RC", "ui-field-unit"));
        gPair.append(gSel, rcBox);
        addProp("Glass / Resin", gPair);
      }
      // Copper foil grade & surface roughness
      if (!shared && isCopper(l)) {
        const foilSel = el("select", null, "ui-field", {"aria-label":"Copper foil grade"});
        option(foilSel, "", "Default (Smooth)", !l.foil && !l.roughness);
        if (!l.foil && l.roughness) option(foilSel, "__custom__", "Custom / manual…", true);
        for (const f of ML.list("foil", customMaterials)) {
          const detail = f.rq != null ? " (Rq " + f.rq + " µm)"
            : f.hurayRadius != null ? " (a " + f.hurayRadius + " µm" + (f.sr != null ? ", SR " + f.sr : "") + ")"
            : "";
          option(foilSel, f.id, f.name + detail, l.foil === f.id);
        }
        foilSel.onchange = () => {
          if (foilSel.value === "__custom__") return;
          if (!foilSel.value) {delete row.layer.foil; delete row.layer.roughness; changed(); paintRows(); return;}
          ML.applyToLayer(row.layer, foilSel.value, {custom:customMaterials});
          changed(); paintRows();
        };
        addProp("Copper foil", foilSel);
        const rPair = el("div", null, "stk-prop-pair");
        const rMod = el("select", null, "ui-field", {"aria-label":"Copper roughness model"});
        for (const [mv, ml] of [["hammerstad", "Hammerstad"], ["groisse", "Groisse"], ["huray", "Huray"]]) option(rMod, mv, ml, (l.roughness?.model || "hammerstad") === mv);
        rMod.onchange = () => {
          const cur = row.layer.roughness ? {...row.layer.roughness} : {rq:1.0};
          cur.model = rMod.value;
          if (cur.model === "huray" && !(cur.hurayRadius > 0)) {cur.hurayRadius = 0.35; if (cur.sr == null) cur.sr = 2.4;}
          delete row.layer.foil;
          row.layer.roughness = cur; changed(); paintRows();
        };
        const rqBox = el("span", null, "ui-field-measure");
        const isHuray = l.roughness?.model === "huray";
        const defaultHurayA = l.roughness?.hurayRadius ?? (l.roughness?.rq != null ? round(l.roughness.rq * 0.5, 4) : 0.35);
        const rqIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":isHuray ? "Huray snowball radius in micrometers" : "Copper RMS roughness in micrometers", spellcheck:"false"});
        rqIn.value = isHuray ? String(defaultHurayA) : String(l.roughness?.rq ?? 0);
        rqIn.onchange = () => {
          const v = Number(rqIn.value);
          if (!Number.isFinite(v) || v < 0 || v > 50) {say("Roughness: enter a value from 0 to 50 µm.", "error"); rqIn.value = isHuray ? String(defaultHurayA) : String(row.layer.roughness?.rq ?? 0); return;}
          const cur = row.layer.roughness ? {...row.layer.roughness} : {model:"hammerstad"};
          if (isHuray) cur.hurayRadius = round(v, 4); else cur.rq = round(v, 4);
          delete row.layer.foil;
          row.layer.roughness = cur; say(""); changed(); paintRows();
        };
        rqBox.append(rqIn, el("span", isHuray ? "a µm" : "Rq µm", "ui-field-unit"));
        rPair.append(rMod, rqBox);
        addProp("Roughness", rPair);
        if (isHuray) {
          const srBox = el("span", null, "ui-field-measure");
          const srIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Huray matte surface area ratio SR", spellcheck:"false"});
          srIn.value = String(l.roughness?.sr ?? 2.4);
          srIn.onchange = () => {
            const v = Number(srIn.value);
            if (!Number.isFinite(v) || v < 0 || v > 100) {say("Huray SR: enter a ratio from 0 to 100.", "error"); srIn.value = String(row.layer.roughness?.sr ?? 2.4); return;}
            const cur = row.layer.roughness ? {...row.layer.roughness} : {model:"huray", hurayRadius:0.35};
            cur.sr = round(v, 3);
            delete row.layer.foil;
            row.layer.roughness = cur; say(""); changed(); paintRows();
          };
          srBox.append(srIn, el("span", "SR", "ui-field-unit"));
          addProp("Huray SR", srBox);
        }
      }
      // Surface finish note & RF loss factor
      if (!shared && l.type === "Surface Finish") {
        const finInfo = ML.find(l.materialId || l.material, "finish", customMaterials);
        const rfBox = el("span", null, "ui-field-measure");
        const rfIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Surface finish RF loss factor", spellcheck:"false", placeholder:String(finInfo?.rfLossFactor ?? 1)});
        rfIn.value = l.rfLossFactor != null ? String(l.rfLossFactor) : "";
        rfIn.onchange = () => {
          if (!rfIn.value.trim()) {delete row.layer.rfLossFactor; delete row.layer.materialId; say(""); changed(); paintRows(); return;}
          const v = Number(rfIn.value);
          if (!Number.isFinite(v) || v < 0.5 || v > 5) {say("RF loss factor: enter a value from 0.5 to 5.", "error"); rfIn.value = row.layer.rfLossFactor ?? ""; return;}
          row.layer.rfLossFactor = round(v, 4); delete row.layer.materialId; say(""); changed(); paintRows();
        };
        rfBox.append(rfIn, el("span", "×", "ui-field-unit"));
        addProp("RF loss", rfBox);
        if (finInfo?.note) addProp("Finish notes", el("span", finInfo.note, "ui-prop-value"));
      }
      // Weight / Thickness
      if (shared) {
        addProp("Weight / Thick", el("span", weight(l.thickness) + " oz · " + showShort(l.thickness), "ui-prop-value"));
      } else if (isCopper(l)) {
        const pair = el("div", null, "stk-prop-pair");
        const wBox = el("span", null, "ui-field-measure");
        const wIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected copper weight in ounces", spellcheck:"false"});
        wIn.value = String(weight(l.thickness)); wIn.dataset.numericUnit = "oz/ft²";
        const tBox = el("span", null, "ui-field-measure");
        const tIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected thickness in " + unit, spellcheck:"false"});
        tIn.value = show(l.thickness); tIn.dataset.unit = unit;
        wIn.onchange = () => {
          const v = Number(wIn.value);
          if (!Number.isFinite(v) || !(v > 0) || v > 20) {say("Copper weight: enter a value in oz, such as 0.5, 1 or 2.", "error"); wIn.value = String(weight(row.layer.thickness)); return;}
          row.layer.thickness = round(v * OZ); tIn.value = show(row.layer.thickness); say(""); changed(); paintRows();
        };
        tIn.onchange = () => {
          const v = parse(tIn.value);
          if (!Number.isFinite(v) || !(v > 0) || v > 10) {say("Thickness: enter a positive thickness in " + unit + ".", "error"); tIn.value = show(row.layer.thickness); return;}
          row.layer.thickness = round(v); wIn.value = String(weight(row.layer.thickness)); say(""); changed(); paintRows();
        };
        wBox.append(wIn, el("span", "oz", "ui-field-unit"));
        tBox.append(tIn, el("span", unit, "ui-field-unit"));
        pair.append(wBox, tBox);
        addProp("Weight / Thick", pair);
      } else if (l.type !== "Overlay") {
        const tBox = el("span", null, "ui-field-measure");
        const tIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected thickness in " + unit, spellcheck:"false"});
        tIn.value = show(l.thickness); tIn.dataset.unit = unit;
        tIn.onchange = () => {
          const v = parse(tIn.value), pos = l.type !== "Solder Mask" && l.type !== "Surface Finish";
          if (!Number.isFinite(v) || v < 0 || v > 10 || (pos && !(v > 0))) {say("Thickness: enter a valid thickness in " + unit + ".", "error"); tIn.value = show(row.layer.thickness); return;}
          row.layer.thickness = round(v); say(""); changed(); paintRows();
        };
        tBox.append(tIn, el("span", unit, "ui-field-unit"));
        addProp("Thickness", tBox);
      }
      // Dk / Df & frequency dispersion
      const hasDk = !shared && hasDkType(l.type);
      const hasDf = !shared && hasDfType(l.type);
      if (hasDk && hasDf) {
        const pair = el("div", null, "stk-prop-pair");
        const dkBox = el("span", null, "ui-field-measure");
        const dkIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected Dk", spellcheck:"false"});
        dkIn.value = l.dk ?? "";
        dkIn.onchange = () => {const v = Number(dkIn.value); if (!Number.isFinite(v) || v < 1 || v > 20) {say("Dk: enter a value between 1 and 20.", "error"); dkIn.value = row.layer.dk ?? ""; return;} row.layer.dk = v; say(""); changed(); paintRows();};
        dkBox.append(dkIn, el("span", "Dk", "ui-field-unit"));
        const dfBox = el("span", null, "ui-field-measure");
        const dfIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected Df", spellcheck:"false"});
        dfIn.value = l.df ?? "";
        dfIn.onchange = () => {const v = Number(dfIn.value); if (!Number.isFinite(v) || v < 0 || v > 1) {say("Df: enter a value between 0 and 1.", "error"); dfIn.value = row.layer.df ?? ""; return;} row.layer.df = v; say(""); changed(); paintRows();};
        dfBox.append(dfIn, el("span", "Df", "ui-field-unit"));
        pair.append(dkBox, dfBox);
        addProp("Dk / Df", pair);
        const fPair = el("div", null, "stk-prop-pair");
        const frBox = el("span", null, "ui-field-measure");
        const frIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Reference frequency in GHz", spellcheck:"false"});
        frIn.value = String(l.dkFreq ?? 1);
        frIn.onchange = () => {const v = Number(frIn.value); if (!Number.isFinite(v) || !(v > 0) || v > 1000) {say("Reference frequency: enter a positive GHz value.", "error"); frIn.value = String(row.layer.dkFreq ?? 1); return;} row.layer.dkFreq = round(v, 4); say(""); changed(); paintRows();};
        frBox.append(frIn, el("span", "GHz", "ui-field-unit"));
        const dSel = el("select", null, "ui-field", {"aria-label":"Dielectric dispersion model"});
        for (const [dv, dl] of [["djordjevic-sarkar", "Djordjevic-Sarkar"], ["table", "Tabular"], ["static", "Static"]]) option(dSel, dv, dl, (l.dispersion || "djordjevic-sarkar") === dv);
        dSel.onchange = () => {row.layer.dispersion = dSel.value; changed(); paintRows();};
        fPair.append(frBox, dSel);
        addProp("Ref Freq / Model", fPair);
        if (globalThis.WaffleImpedance?.dielectricAt && l.dk > 1) {
          const at10 = WaffleImpedance.dielectricAt(l, 10, {dispersion:l.dispersion || "djordjevic-sarkar"});
          addProp("At 10 GHz", el("span", "Dk " + round(at10.er, 3) + " · Df " + round(at10.tanD, 5), "ui-prop-value"));
        }
      } else if (hasDk) {
        const dkIn = el("input", null, "ui-field", {type:"text", inputmode:"decimal", "aria-label":"Selected Dk", spellcheck:"false"});
        dkIn.value = l.dk ?? "";
        dkIn.onchange = () => {const v = Number(dkIn.value); if (!Number.isFinite(v) || v < 1 || v > 20) {say("Dk: enter a value between 1 and 20.", "error"); dkIn.value = row.layer.dk ?? ""; return;} row.layer.dk = v; say(""); changed(); paintRows();};
        addProp("Dk", dkIn);
      }
    }

    function paintInspector() {paintCrossSection(); paintLayerProps(); paintViaColumn();}

    function selectRow(row) {
      if (!row) return;
      if (selected === row && !editingCell) return;
      selected = row;
      editingCell = null;
      for (const r of tbody.children) {
        const on = r.dataset.uid === String(row.uid);
        r.setAttribute("aria-selected", String(on));
        r.tabIndex = on ? 0 : -1;
      }
      syncButtons();
      paintInspector();
    }

    function startInlineEdit(row, field) {
      selected = row;
      editingCell = {uid:row.uid, field};
      paintRows();
      const target = tbody.querySelector('[data-uid="' + row.uid + '"][data-field="' + field + '"]');
      target?.focus();
      target?.select?.();
    }

    function paintRows() {
      tbody.replaceChildren();
      paintPresets();
      note.textContent = view ? "Substack " + view.name + ": copper layers are shared with the main stack. Click any cell to edit inline, or edit in Layer Properties."
        : "Click any cell to edit inline, or edit the selected layer in Layer Properties.";
      const cu = copperRows(), list = cur(), used = view ? new Set(view.rows.map(r => r.ref).filter(Boolean)) : null;
      for (const row of list) {
        const l = rowLayer(row), shared = !!row.ref, tr = el("tr", null, "stk-row stk-" + l.type.toLowerCase().replace(/\s+/g, "-"));
        tr.dataset.uid = row.uid; tr.setAttribute("aria-selected", String(row === selected));
        tr.tabIndex = row === selected ? 0 : -1;
        tr.onclick = e => {
          if (e.target.closest("input,select,button")) return;
          if (selected !== row) selectRow(row);
          if (e.target === tr || e.target.tagName === "TD") tr.focus();
        };
        tr.onkeydown = e => {
          if (e.target !== tr) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            const i = list.indexOf(row) + (e.key === "ArrowUp" ? -1 : 1);
            if (list[i]) {selected = list[i]; editingCell = null; paintRows(); tbody.querySelector('[data-uid="' + list[i].uid + '"]')?.focus();}
            e.preventDefault();
          } else if (e.key === "Delete" || e.key === "Backspace") {remove(row); e.preventDefault();}
        };
        const isEditing = field => editingCell && editingCell.uid === row.uid && editingCell.field === field;
        const finishInline = () => {editingCell = null; paintRows();};
        const attachInlineKeys = ctrl => {
          ctrl.addEventListener("keydown", e => {
            if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); finishInline();}
            else if (e.key === "Enter") {e.preventDefault(); e.stopPropagation(); ctrl.dispatchEvent(new Event("change")); finishInline();}
          });
          ctrl.addEventListener("blur", () => {
            if (ctrl.tagName === "SELECT") {
              setTimeout(() => {
                if (globalThis.WaffleSelectPopup?.field?.() !== ctrl && document.activeElement !== ctrl && editingCell?.uid === row.uid) finishInline();
              }, 0);
              return;
            }
            if (editingCell?.uid === row.uid) finishInline();
          });
        };

        // # column
        const copperN = cu.indexOf(shared ? row.ref : row);
        tr.append(el("td", copperN >= 0 ? String(copperN + 1) : "", "stk-num-cell", copperN >= 0 ? {title:keyAt(copperN, cu.length)} : {}));

        // Name column (with swatch + subtle key)
        const nameCell = el("td", null, "stk-name-cell"), nameLine = el("span", null, "stk-name-line");
        const sw = el("span", null, "stk-swatch"); sw.style.setProperty("--swatch", swatchFor(l));
        nameLine.append(sw);
        if (!shared && isEditing("name")) {
          const inp = cell(row, "name", el("input", null, "ui-field stk-inline-edit", {type:"text", "aria-label":"Layer name", spellcheck:"false", "data-grid-editing":""}));
          inp.value = l.name;
          inp.onchange = () => {row.layer.name = inp.value.trim() || row.layer.type; changed();};
          attachInlineKeys(inp);
          nameLine.append(inp);
        } else {
          const labelSpan = el("span", l.name, isCopper(l) ? "stk-cell-strong" : "stk-cell-val");
          nameLine.append(labelSpan);
          if (copperN >= 0) nameLine.append(el("small", shortKey(keyAt(copperN, cu.length)) + (shared ? " · shared" : row.orig && row.orig !== keyAt(copperN, cu.length) ? " · was " + shortKey(row.orig) : row.orig ? "" : " · new"), "stk-key"));
          if (!shared) {nameCell.classList.add("stk-editable"); nameCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "name");};}
        }
        nameCell.append(nameLine);
        tr.append(nameCell);

        // Material column
        const mCell = el("td");
        if (shared || l.type === "Overlay") mCell.append(el("span", shared ? "Copper" : "—", "stk-muted"));
        else if (isEditing("material")) {
          const inp = cell(row, "material", el("input", null, "ui-field stk-inline-edit", {type:"text", "aria-label":"Material", spellcheck:"false", "data-grid-editing":""}));
          inp.value = l.material || "";
          inp.onchange = () => {setManualMaterial(row.layer, inp.value.trim()); changed();};
          attachInlineKeys(inp);
          mCell.append(inp);
        } else {
          mCell.append(el("span", l.material || "—", l.material ? "stk-cell-val" : "stk-muted"));
          mCell.classList.add("stk-editable"); mCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "material");};
        }
        tr.append(mCell);

        // Type column
        const typeCell = el("td");
        if (shared && isEditing("shares")) {
          const s = cell(row, "shares", el("select", null, "ui-field stk-inline-edit", {"aria-label":"Shared main-stack copper layer", "data-grid-editing":""}));
          for (const r of cu) if (r === row.ref || !used.has(r)) option(s, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", r === row.ref);
          s.onchange = () => {row.ref = cu.find(r => String(r.uid) === s.value) || row.ref; editingCell = null; changed(); paintRows();};
          attachInlineKeys(s);
          typeCell.append(s);
        } else if (!shared && (isCopper(l) || l.type === "Dielectric") && isEditing("type")) {
          const s = cell(row, "type", el("select", null, "ui-field stk-inline-edit", {"aria-label":"Layer type", "data-grid-editing":""}));
          for (const v of isCopper(l) ? ["Signal", "Plane"] : DIELECTRICS) option(s, v, v, (isCopper(l) ? l.type : l.dielectric) === v);
          s.onchange = () => {if (isCopper(l)) row.layer.type = s.value; else row.layer.dielectric = s.value; editingCell = null; changed(); paintRows();};
          attachInlineKeys(s);
          typeCell.append(s);
        } else {
          const typeText = isCopper(l) ? l.type : l.type === "Dielectric" ? (l.dielectric || "Core") : l.type;
          typeCell.append(el("span", typeText, isCopper(l) ? "stk-cell-val" : "stk-type"));
          if (shared || isCopper(l) || l.type === "Dielectric") {
            typeCell.classList.add("stk-editable");
            typeCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, shared ? "shares" : "type");};
          }
        }
        tr.append(typeCell);

        // Weight column
        const wCell = el("td", null, "stk-r");
        if (isCopper(l)) {
          if (!shared && isEditing("weight")) {
            const inp = numberInput(row, "weight", String(weight(l.thickness)), "Copper weight in ounces", v => {row.layer.thickness = round(v * OZ);},
              {inline:true, positive:true, max:20, hint:"a weight in oz, such as 0.5, 1 or 2", text:() => String(weight(row.layer.thickness))});
            attachInlineKeys(inp);
            wCell.append(inp);
          } else {
            wCell.append(el("span", weight(l.thickness) + " oz", "stk-ro"));
            if (!shared) {wCell.classList.add("stk-editable"); wCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "weight");};}
          }
        }
        // Thickness column
        const tCell = el("td", null, "stk-r");
        if (l.type === "Overlay") tCell.append(el("span", "—", "stk-muted"));
        else if (!shared && isEditing("thickness")) {
          const inp = numberInput(row, "thickness", show(l.thickness), "Thickness in " + unit, v => {row.layer.thickness = round(v);},
            {inline:true, parse, positive:isCopper(l) || l.type !== "Solder Mask" && l.type !== "Surface Finish", max:10, hint:"a thickness in " + unit, text:() => show(row.layer.thickness)});
          attachInlineKeys(inp);
          tCell.append(inp);
        } else {
          tCell.append(el("span", showShort(l.thickness), isCopper(l) ? "stk-cell-strong" : "stk-ro"));
          if (!shared) {tCell.classList.add("stk-editable"); tCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "thickness");};}
        }
        tr.append(wCell, tCell);

        // Dk & Df columns
        const dkCell = el("td", null, "stk-r"), dfCell = el("td", null, "stk-r");
        if (!shared && hasDkType(l.type)) {
          if (isEditing("dk")) {
            const inp = numberInput(row, "dk", l.dk ?? "", "Dielectric constant", v => {row.layer.dk = v;}, {inline:true, min:1, max:20, hint:"a Dk between 1 and 20"});
            attachInlineKeys(inp); dkCell.append(inp);
          } else {
            dkCell.append(el("span", l.dk != null ? String(round(l.dk, 2)) : "—", "stk-ro"));
            dkCell.classList.add("stk-editable"); dkCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "dk");};
          }
        }
        if (!shared && hasDfType(l.type)) {
          if (isEditing("df")) {
            const inp = numberInput(row, "df", l.df ?? "", "Loss tangent", v => {row.layer.df = v;}, {inline:true, min:0, max:1, hint:"a Df between 0 and 1"});
            attachInlineKeys(inp); dfCell.append(inp);
          } else {
            dfCell.append(el("span", l.df != null ? String(round(l.df, 4)) : "—", "stk-ro"));
            dfCell.classList.add("stk-editable"); dfCell.onclick = e => {e.stopPropagation(); startInlineEdit(row, "df");};
          }
        }
        tr.append(dkCell, dfCell);
        tbody.append(tr);
      }
      syncButtons(); paintSummary(); paintInspector();
    }
    function syncButtons() {
      const list = cur(), i = list.indexOf(selected);
      upBtn.disabled = i <= 0; downBtn.disabled = i < 0 || i >= list.length - 1; delBtn.disabled = i < 0;
    }
    function viewProblems() {
      const layers = curLayers(), out = problems(layers, view ? 1 : 2);
      if (view) {const k = layers.filter(isCopper).map(l => copperIndex(l.key)); if (k.some((v, i) => i && v <= k[i - 1])) out.push("Shared copper layers must keep the main stack order.");}
      return out;
    }
    function paintSummary() {
      const layers = curLayers(), cu = layers.filter(isCopper).length, issues = viewProblems();
      const sym = isSymmetric(layers);
      symBadge.textContent = sym ? "Symmetric ✓" : "Asymmetric";
      symBadge.dataset.tone = sym ? "success" : "warning";
      const spanCount = view ? 0 : resolvedSpans().length;
      const meta = [
        cu + " copper layer" + (cu === 1 ? "" : "s"),
        layers.filter(l => INSULATING.has(l.type)).length + " dielectric" + (layers.filter(l => INSULATING.has(l.type)).length === 1 ? "" : "s"),
        spanCount ? spanCount + " via span" + (spanCount === 1 ? "" : "s") : null,
        subs.length ? (subs.length + 1) + " substacks" : null
      ].filter(Boolean).join(" · ");
      summary.replaceChildren(
        el("strong", (view ? view.name + " thickness " : "Total thickness ") + both(sum(layers.filter(l => l.type !== "Stiffener").map(l => Number(l.thickness) || 0)))),
        el("span", meta)
      );
      if (issues.length) summary.append(el("span", issues[0], "stk-warn"));
    }
    function insert(after, type = "Signal") {
      const list = cur();
      let layer = blank(type), row;
      if (isCopper(layer) && view) {
        const used = new Set(view.rows.map(r => r.ref).filter(Boolean)), ref = copperRows().find(r => !used.has(r));
        if (!ref) {say("Every main-stack copper layer is already in " + view.name + ".", "error"); return;}
        row = {uid:++uid, layer:{...ref.layer}, ref};
      } else {
        if (isCopper(layer) && copperRows().length >= MAX_COPPER) {say("Waffle supports at most " + MAX_COPPER + " copper layers.", "error"); return;}
        if (isCopper(layer)) layer.name = type === "Plane" ? "Plane " + (copperRows().length) : "Signal " + (copperRows().length);
        if (layer.type === "Dielectric") layer.name = (type === "Polyimide" ? "Polyimide " : "Dielectric ") + (list.filter(r => r.layer.type === "Dielectric").length + 1);
        row = {uid:++uid, layer, orig:null};
      }
      const i = selected ? list.indexOf(selected) + after : list.length;
      list.splice(i, 0, row);
      // New copper comes with a dielectric on whichever side keeps the stack valid.
      if (isCopper(layer)) {
        const gap = {uid:++uid, layer:{...blank(view?.flex ? "Polyimide" : "Prepreg"), name:"Dielectric " + (list.filter(r => r.layer.type === "Dielectric").length + 1)}, orig:null};
        const tries = after ? [i, i + 1] : [i + 1, i];
        for (const at of tries) {
          list.splice(at, 0, gap);
          if (!problems(list.map(rowLayer), view ? 1 : 2).length) break;
          list.splice(at, 1);
        }
        if (!list.includes(gap)) list.splice(tries[0], 0, gap);
      }
      selected = row; editingCell = null; changed(); paintRows();
      const issue = viewProblems()[0];
      say(rowLayer(row).name + " added." + (issue ? " " + issue : ""), issue ? "error" : "");
      tbody.querySelector('[data-uid="' + row.uid + '"]')?.focus();
    }
    function pruneBdPairsOuterStops() {
      const cu = copperRows(), top = cu[0], bot = cu.at(-1);
      bdPairsState = bdPairsState.filter(p => rows.includes(p.stop) && (p.side === "top" ? p.stop !== top : p.stop !== bot));
    }
    function shift(step) {
      const list = cur(), i = list.indexOf(selected), j = i + step;
      if (i < 0 || !list[j]) return;
      [list[i], list[j]] = [list[j], list[i]];
      if (!view) pruneBdPairsOuterStops();
      changed(); paintRows(); if (!view) paintVias();
      tbody.querySelector('[data-uid="' + selected.uid + '"]')?.focus();
    }
    function drop(row) {
      const list = cur(), i = list.indexOf(row);
      list.splice(i, 1);
      if (!view) {
        pairs = pairs.filter(p => p.a !== row && p.b !== row);
        pruneBdPairsOuterStops();
        for (const s of subs) s.rows = s.rows.filter(r => r.ref !== row);
        for (const p of profiles) {p.layers.delete(row); for (const e of p.layers.values()) if (e.reference) e.reference = e.reference.map(r => r === row ? null : r);}
      }
      selected = list[Math.min(i, list.length - 1)] || null;
      changed(); paintRows(); paintVias();
    }
    function remove(row) {
      if (!row) return;
      const l = rowLayer(row);
      if (view) {
        if (row.ref && view.rows.filter(r => r.ref).length <= 1) {say("A substack needs at least one copper layer.", "error"); return;}
        drop(row); say(l.name + " removed from " + view.name + ".", ""); return;
      }
      if (isCopper(l) && copperRows().length <= 2) {say("A board needs at least two copper layers.", "error"); return;}
      const count = isCopper(l) ? objectsOn(row) : 0;
      if (!count) {
        if (row.orig) moves.delete(row.orig);
        drop(row); say(l.name + " removed." + (subs.some(s => s.rows.some(r => r.ref === row)) ? " Substacks sharing it lose it too." : ""), ""); return;
      }
      // The layer still has objects: removing it is blocked unless they move.
      const u = row.orig ? usageOf(row.orig) : {total:0};
      const others = copperRows().filter(r => r !== row && r.orig);
      say("", "error");
      message.append(el("span", l.name + " holds " + count + " object" + (count === 1 ? "" : "s") + (u.total ? " (" + describe(u) + ")" : "") + ". Removing it would orphan them."));
      if (!others.length) {message.append(el("span", " No other existing copper layer can receive them.")); return;}
      const target = el("select", null, "stk-select", {"aria-label":"Move objects to"});
      for (const r of others) option(target, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")");
      const go = button("Move objects and delete", () => {
        const dest = others.find(r => String(r.uid) === target.value);
        if (!dest) return;
        for (const [k, r] of moves) if (r === row) moves.set(k, dest);
        if (row.orig) moves.set(row.orig, dest);
        drop(row); say("Objects from " + l.name + " will move to " + dest.layer.name + " when you click OK.", "");
      }, "stk-danger");
      const keep = button("Keep layer", () => say(""), "");
      const line = el("span", null, "stk-move"); line.append(el("label", "Move them to "), target, go, keep);
      message.append(line); target.focus();
    }
    function usePreset(id) {
      if (view) {
        const cu = copperRows(), refs = id === "flex1" ? [cu[0]] : [cu[0], cu.at(-1)];
        view.rows = flexLayers(refs.map(keyOfRow), refs.map(r => ({...r.layer, key:keyOfRow(r)}))).map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? refs.find(r => keyOfRow(r) === l.key) : null}));
        selected = view.rows[0]; changed(); paintRows(); say("Applied the " + (id === "flex1" ? "one" : "two") + "-layer flex preset to " + view.name + ".", ""); return;
      }
      const p = preset(id), cu = p.layers.filter(isCopper), n = cu.length, old = copperRows();
      const next = p.layers.map(l => ({uid:++uid, layer:{...l}, orig:null}));
      const nextCu = next.filter(r => isCopper(r.layer));
      // Outer layers keep their identity; inner layers by position.
      const keep = new Map();
      if (old.length) {keep.set(nextCu[0], old[0]); keep.set(nextCu[n - 1], old.at(-1));}
      for (let i = 1; i < n - 1 && i < old.length - 1; i++) keep.set(nextCu[i], old[i]);
      const dropped = old.filter(r => ![...keep.values()].includes(r));
      const busy = dropped.filter(r => objectsOn(r) > 0);
      if (busy.length) {say("The " + PRESETS.find(v => v.id === id).label.split(" · ")[0] + " preset would remove " + busy.map(r => r.layer.name + " (" + objectsOn(r) + " objects)").join(", ") + ". Move those objects first or choose a larger preset.", "error"); return;}
      for (const [r, was] of keep) {r.orig = was.orig; for (const [k, t] of moves) if (t === was) moves.set(k, r);}
      for (const [k, t] of moves) if (!next.includes(t)) moves.delete(k);
      const into = new Map([...keep].map(([a, b]) => [b, a]));
      const topRow = nextCu[0], botRow = nextCu.at(-1);
      pairs = pairs.map(pr => ({a:into.get(pr.a), b:into.get(pr.b)})).filter(pr => pr.a && pr.b);
      bdPairsState = bdPairsState.map(bp => ({...bp, stop:into.get(bp.stop)})).filter(bp => bp.stop && (bp.side === "top" ? bp.stop !== topRow : bp.stop !== botRow));
      for (const s of subs) s.rows = s.rows.filter(r => !r.ref || into.has(r.ref)).map(r => r.ref ? {...r, ref:into.get(r.ref)} : r);
      for (const pf of profiles) pf.layers = new Map([...pf.layers].filter(([r]) => into.has(r)).map(([r, e]) => [into.get(r), {...e, ...(e.reference ? {reference:e.reference.map(x => x ? into.get(x) || null : null)} : {})}]));
      pendingRuleLayers = null; stackSource = null; fieldRun = null;
      rows = next; selected = nextCu[0]; changed(); paintRows(); paintVias();
      say("Applied the " + PRESETS.find(v => v.id === id).label + " preset. Click OK to keep it.", "");
    }
    function loadImportedStack(parsed, {initial = false} = {}) {
      const impStack = normalize(parsed?.stackup || parsed);
      const impRuleLayers = parsed?.ruleLayers && typeof parsed.ruleLayers === "object" ? parsed.ruleLayers : null;
      const impWarnings = Array.isArray(parsed?.warnings) ? parsed.warnings : [];
      const next = impStack.layers.map(l => ({uid:++uid, layer:{...l}, orig:null}));
      const nextCu = next.filter(r => isCopper(r.layer)), old = copperRows(), keep = new Map();
      if (old.length) {keep.set(nextCu[0], old[0]); keep.set(nextCu.at(-1), old.at(-1));}
      for (let i = 1; i < nextCu.length - 1 && i < old.length - 1; i++) keep.set(nextCu[i], old[i]);
      const dropped = old.filter(r => ![...keep.values()].includes(r)), busy = dropped.filter(r => objectsOn(r) > 0);
      if (busy.length) {
        say("Importing this stackup would remove " + busy.map(r => r.layer.name + " (" + objectsOn(r) + " objects)").join(", ") + ". Move those objects first.", "error");
        return false;
      }
      for (const [r, was] of keep) {r.orig = was.orig; for (const [k, t] of moves) if (t === was) moves.set(k, r);}
      for (const [k, t] of moves) if (!next.includes(t)) moves.delete(k);
      const nextByKey = new Map(nextCu.map((r, i) => [keyAt(i, nextCu.length), r]));
      const nextRef = k => k ? nextByKey.get(k) || null : null;
      pairs = (impStack.drillPairs || []).map(p => ({a:nextByKey.get(p.from), b:nextByKey.get(p.to)})).filter(p => p.a && p.b);
      bdPairsState = (impStack.backdrillPairs || []).map(p => ({side:p.side, stop:nextByKey.get(p.toLayer), stubMax:p.stubMax ?? 0.2, oversize:p.oversize ?? 0.2, ...(p.diameter ? {diameter:p.diameter} : null)})).filter(p => p.stop);
      mainInfo.name = impStack.main?.name || ""; mainInfo.flex = !!impStack.main?.flex;
      subs = (impStack.substacks || []).map(s => ({id:s.id, name:s.name, flex:!!s.flex,
        rows:s.layers.map(l => ({uid:++uid, layer:{...l}, ref:isCopper(l) ? nextByKey.get(l.key) : null})).filter(r => !isCopper(r.layer) || r.ref)}));
      view = null;
      profiles = (impStack.impedanceProfiles || []).map(p => {
        const layers = new Map();
        for (const [k, e] of Object.entries(p.layers || {})) {
          const r = nextByKey.get(k);
          if (r) layers.set(r, {...e, ...(e.reference ? {reference:e.reference.map(nextRef)} : {})});
        }
        return {...JSON.parse(JSON.stringify(p)), layers};
      });
      profile = profiles[0] || null; profileRow = null; fieldRun = null;
      stackSource = impStack.source || null;
      pendingRuleLayers = impRuleLayers && Object.keys(impRuleLayers).length ? {...impRuleLayers} : null;
      regionsState = JSON.parse(JSON.stringify(impStack.regions || []));
      bendsState = JSON.parse(JSON.stringify(impStack.bends || []));
      rows = next; selected = nextCu[0] || rows[0]; editingCell = null;
      if (initial) dirty = true;
      else {changed(); paintSubBar(); paintRows(); paintVias(); if (tab === "impedance") paintImpedance(); if (tab === "regions") paintRegions();}
      const title = parsed?.summary?.name || impStack.main?.name || "stackup";
      say("Imported " + title + " (" + nextCu.length + " copper layers" + (profiles.length ? ", " + profiles.length + " impedance profile" + (profiles.length === 1 ? "" : "s") : "") + ")." + (impWarnings.length ? " " + impWarnings[0] : "") + " Click OK to apply.", "");
      return true;
    }
    async function importStackupFile() {
      const pick = ctx.pickFile || globalThis.WaffleIO?.pickFile;
      if (!pick) {say("File picking is unavailable in this build.", "error"); return;}
      try {
        const f = await pick([".stackup"]);
        if (!f) return;
        const parser = globalThis.WaffleAltiumStackup || (globalThis.WaffleLazy?.modules?.().includes("WaffleAltiumStackup") ? await WaffleLazy.need("WaffleAltiumStackup") : null);
        if (!parser) throw Error("Altium stackup importer is unavailable.");
        const data = typeof f.arrayBuffer === "function" ? new Uint8Array(await f.arrayBuffer()) : typeof f.text === "function" ? await f.text() : f.bytes || f.data || f.content || "";
        loadImportedStack(parser.parse(data));
      } catch (error) {say(error?.message || String(error), "error");}
    }
    // Via Types tab
    const viaTable = el("table", null, "ui-table stk-table stk-vias", {"aria-label":"Drill pairs"});
    const viaBody = el("tbody"), vh = el("tr");
    for (const h of ["Drill pair", "First layer", "Last layer", "Type", "Vias", "Pads", "Status", ""]) vh.append(el("th", h, null, {scope:"col"}));
    const vhead = el("thead"); vhead.append(vh); viaTable.append(vhead, viaBody);
    const addRow = el("div", null, "stk-toolbar");
    const fromSel = el("select", null, "stk-select", {"aria-label":"First layer"}), toSel = el("select", null, "stk-select", {"aria-label":"Last layer"});
    addRow.append(el("span", "Allow span", "stk-label"), fromSel, el("span", "to", "stk-label"), toSel, button("Add drill pair", () => {
      const a = rows.find(r => String(r.uid) === fromSel.value), b = rows.find(r => String(r.uid) === toSel.value);
      if (!a || !b || a === b) {say("Choose two different copper layers for the drill pair.", "error"); return;}
      const [x, y] = rows.indexOf(a) < rows.indexOf(b) ? [a, b] : [b, a], cu = copperRows();
      if (x === cu[0] && y === cu.at(-1)) {say("The through-hole pair is always available.", ""); return;}
      if (pairs.some(p => p.a === x && p.b === y)) {say("That drill pair is already defined.", ""); return;}
      pairs.push({a:x, b:y}); changed(); paintVias(); say("Drill pair " + x.layer.name + " – " + y.layer.name + " added.", "");
    }));
    // Backdrill Pairs table (top and bottom controlled-depth backdrilling).
    const bdHead = el("div", null, "ui-section-head");
    bdHead.append(el("h3", "Backdrill Pairs", "ui-section-title"));
    const bdTable = el("table", null, "ui-table stk-table stk-vias", {"aria-label":"Backdrill pairs"});
    const bdBody = el("tbody"), bdh = el("tr");
    for (const h of ["Side", "Stop layer", "Removed layers", "Max stub", "Oversize", "Vias", "Status", ""]) bdh.append(el("th", h, null, {scope:"col"}));
    const bdThead = el("thead"); bdThead.append(bdh); bdTable.append(bdThead, bdBody);
    const bdAddRow = el("div", null, "stk-toolbar");
    const bdSideSel = el("select", null, "stk-select", {"aria-label":"Backdrill side"});
    option(bdSideSel, "top", "From Top", true); option(bdSideSel, "bottom", "From Bottom", false);
    const bdStopSel = el("select", null, "stk-select", {"aria-label":"Backdrill stop layer"});
    const bdStubBox = el("span", null, "ui-field-measure");
    const bdStubIn = el("input", null, "stk-num ui-field", {type:"text", inputmode:"decimal", "aria-label":"Backdrill max stub in " + unit, value:show(0.2)});
    bdStubIn.dataset.unit = unit;
    bdStubBox.append(bdStubIn, el("span", unit, "ui-field-unit"));
    const bdOverBox = el("span", null, "ui-field-measure");
    const bdOverIn = el("input", null, "stk-num ui-field", {type:"text", inputmode:"decimal", "aria-label":"Backdrill oversize in " + unit, value:show(0.2)});
    bdOverIn.dataset.unit = unit;
    bdOverBox.append(bdOverIn, el("span", unit, "ui-field-unit"));
    bdAddRow.append(el("span", "Backdrill", "stk-label"), bdSideSel, el("span", "stop at", "stk-label"), bdStopSel,
      el("span", "stub", "stk-label"), bdStubBox, el("span", "oversize", "stk-label"), bdOverBox,
      button("Add backdrill pair", () => {
        const stop = rows.find(r => String(r.uid) === bdStopSel.value), side = bdSideSel.value === "bottom" ? "bottom" : "top", cu = copperRows();
        if (!stop) {say("Choose a copper stop layer for the backdrill pair.", "error"); return;}
        if ((side === "top" && stop === cu[0]) || (side === "bottom" && stop === cu.at(-1))) {say("The stop layer must be inside the board from the drilled side.", "error"); return;}
        if (bdPairsState.some(p => p.side === side && p.stop === stop)) {say("That backdrill pair is already defined.", ""); return;}
        const sm = parse(bdStubIn.value), ov = parse(bdOverIn.value);
        if (!Number.isFinite(sm) || sm < 0 || sm > 10) {say("Max stub: enter a length from 0 to " + showShort(10) + ".", "error"); return;}
        if (!Number.isFinite(ov) || ov < 0 || ov > 5) {say("Oversize: enter a length from 0 to " + showShort(5) + ".", "error"); return;}
        bdPairsState.push({side, stop, stubMax:round(sm, 4), oversize:round(ov, 4)});
        say(""); changed(); paintVias(); say("Backdrill pair " + (side === "top" ? "Top" : "Bottom") + " → " + stop.layer.name + " added.", "");
      }));
    panels.vias.append(el("p", "Hole spans used by vias and pads on this board, and the spans you allow for new blind and buried vias. Through holes run from the first to the last copper layer.", "stk-note"), viaTable, addRow,
      bdHead, el("p", "Allowed controlled-depth backdrill pairs from the top and bottom sides. Stop layer stays connected; layers outside it on the drilled side are removed.", "stk-note"), bdTable, bdAddRow);
    function paintVias() {
      const cu = copperRows(), top = cu[0], bottom = cu.at(-1), fromRow = new Map(cu.filter(r => r.orig).map(r => [r.orig, r]));
      const used = drillPairs(doc, defs), list = [];
      const find = (a, b) => list.find(p => p.a === a && p.b === b);
      const add = (a, b) => {
        const [x, y] = rows.indexOf(a) <= rows.indexOf(b) ? [a, b] : [b, a];
        return find(x, y) || (list.push({a:x, b:y, vias:0, pads:0, defined:false}), list.at(-1));
      };
      if (top && bottom) add(top, bottom).defined = true;
      for (const p of pairs) add(p.a, p.b).defined = true;
      const orphan = [];
      for (const u of used) {
        if (!u.used) continue;
        const target = k => fromRow.get(k) || moves.get(k);
        const a = target(u.from), b = target(u.to);
        if (!a || !b) {orphan.push(u); continue;}
        const e = add(a, b); e.vias += u.vias; e.pads += u.pads + u.npth;
      }
      viaBody.replaceChildren();
      for (const p of list) {
        const kind = p.a === top && p.b === bottom ? "Through" : p.a === top || p.b === bottom ? "Blind" : "Buried";
        const tr = el("tr");
        tr.append(el("td", p.a.layer.name + " – " + p.b.layer.name), el("td", keyOfRow(p.a)), el("td", keyOfRow(p.b)), el("td", kind),
          el("td", String(p.vias)), el("td", String(p.pads)), el("td", p.defined ? "Allowed" : "In use, not defined", p.defined ? "" : "stk-warn"));
        const act = el("td");
        if (kind !== "Through" && p.defined && pairs.some(v => v.a === p.a && v.b === p.b))
          act.append(button("Remove", () => {pairs = pairs.filter(v => !(v.a === p.a && v.b === p.b)); changed(); paintVias();}, "", "Remove drill pair " + p.a.layer.name + " – " + p.b.layer.name));
        else if (!p.defined) act.append(button("Allow", () => {pairs.push({a:p.a, b:p.b}); changed(); paintVias();}, "", "Allow drill pair " + p.a.layer.name + " – " + p.b.layer.name));
        tr.append(act); viaBody.append(tr);
      }
      for (const u of orphan) {
        const tr = el("tr");
        tr.append(el("td", u.from + " – " + u.to), el("td", u.from), el("td", u.to), el("td", u.kind), el("td", String(u.vias)), el("td", String(u.pads + u.npth)), el("td", "Layer missing from the stack", "stk-warn"), el("td"));
        viaBody.append(tr);
      }
      for (const s of [fromSel, toSel]) {
        const keep = s.value; s.replaceChildren();
        for (const r of cu) option(s, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", String(r.uid) === keep);
      }
      if (!fromSel.value || fromSel.value === toSel.value) {fromSel.value = String(cu[0]?.uid); toSel.value = String(cu[1]?.uid);}
      // Backdrill pairs table refresh
      const usedBd = backdrillPairs(doc, defs), bdList = [], orphanBd = [];
      const findBd = (side, stop) => bdList.find(p => p.side === side && p.stop === stop);
      const addBd = (side, stop, spec = {}) => findBd(side, stop) || (bdList.push({side, stop, stubMax:spec.stubMax ?? 0.2, oversize:spec.oversize ?? 0.2, ...(spec.diameter > 0 ? {diameter:spec.diameter} : null), vias:0, defined:false}), bdList.at(-1));
      for (const p of bdPairsState) if (rows.includes(p.stop)) addBd(p.side, p.stop, p).defined = true;
      for (const u of usedBd) {
        if (!u.used) continue;
        const stop = fromRow.get(u.toLayer) || moves.get(u.toLayer);
        if (!stop) {orphanBd.push(u); continue;}
        addBd(u.side, stop, u).vias += u.vias;
      }
      bdList.sort((a, b) => (a.side === "bottom" ? 1 : 0) - (b.side === "bottom" ? 1 : 0) || cu.indexOf(a.stop) - cu.indexOf(b.stop));
      bdBody.replaceChildren();
      for (const p of bdList) {
        const idx = cu.indexOf(p.stop);
        const removed = idx >= 0 ? (p.side === "top" ? cu.slice(0, idx) : cu.slice(idx + 1)).map(keyOfRow) : [];
        const tr = el("tr");
        tr.append(
          el("td", p.side === "top" ? "Top" : "Bottom"),
          el("td", p.stop.layer.name + " (" + keyOfRow(p.stop) + ")"),
          el("td", removed.length ? removed.join(", ") : "—"),
          el("td", showShort(p.stubMax)),
          el("td", "+" + showShort(p.oversize)),
          el("td", String(p.vias)),
          el("td", p.defined ? "Allowed" : "In use, not defined", p.defined ? "" : "stk-warn")
        );
        const act = el("td");
        if (p.defined) act.append(button("Remove", () => {bdPairsState = bdPairsState.filter(x => !(x.side === p.side && x.stop === p.stop)); changed(); paintVias();}, "", "Remove backdrill pair"));
        else act.append(button("Allow", () => {bdPairsState.push({side:p.side, stop:p.stop, stubMax:p.stubMax, oversize:p.oversize, ...(p.diameter > 0 ? {diameter:p.diameter} : null)}); changed(); paintVias();}, "", "Allow backdrill pair"));
        tr.append(act); bdBody.append(tr);
      }
      for (const u of orphanBd) {
        const tr = el("tr");
        tr.append(
          el("td", u.side === "top" ? "Top" : "Bottom"),
          el("td", u.toLayer),
          el("td", "—"),
          el("td", showShort(u.stubMax)),
          el("td", "+" + showShort(u.oversize)),
          el("td", String(u.vias)),
          el("td", "Layer missing from the stack", "stk-warn"),
          el("td")
        );
        bdBody.append(tr);
      }
      if (!bdList.length && !orphanBd.length) {
        const tr = el("tr"), td = el("td", "No backdrill pairs defined.", "stk-muted", {colspan:"8"});
        tr.append(td); bdBody.append(tr);
      }
      const keepStop = bdStopSel.value; bdStopSel.replaceChildren();
      for (const r of cu) option(bdStopSel, String(r.uid), r.layer.name + " (" + keyOfRow(r) + ")", String(r.uid) === keepStop);
      if ((!keepStop || !cu.some(r => String(r.uid) === keepStop)) && cu.length > 2) bdStopSel.value = String(cu[1].uid);
    }

    // Impedance tab: profiles (Altium's Impedance tab), solved live from the edited stack.
    const TYPE_LABEL = {single:"Single-ended", diff:"Differential", cpw:"Coplanar (CPWG)", "cpw-diff":"Coplanar differential"};
    const QUALITY_LABEL = {fast:"Fast", normal:"Normal", fine:"Fine"};
    const impList = el("div", null, "ui-list stk-imp-list", {role:"listbox", "aria-label":"Impedance profiles"});
    const impMain = el("div", null, "stk-imp-main");
    const newType = el("select", null, "stk-select", {"aria-label":"New profile type"});
    for (const [k, v] of Object.entries(TYPE_LABEL)) option(newType, k, v);
    const impTools = el("div", null, "stk-toolbar");
    const addBtn = button("Add profile · Single-ended", () => addProfile(newType.value), "", "Add an impedance profile of the type chosen on the left");
    newType.onchange = () => {addBtn.textContent = "Add profile · " + TYPE_LABEL[newType.value];};
    impTools.append(newType, addBtn,
      button("Delete profile", () => {if (!profile) return; profiles = profiles.filter(p => p !== profile); profile = profiles[0] || null; fieldRun = null; changed(); paintImpedance();}, "stk-danger", "Delete the selected profile"));
    const impBody = el("div", null, "stk-imp");
    const impSide = el("div", null, "stk-imp-side"); impSide.append(impTools, impList);
    impBody.append(impSide, impMain);
    panels.impedance.append(impBody, el("p", "Closed-form models: Hammerstad-Jensen microstrip with a filling-factor solder mask / coverlay model (±3 %), Cohn and Wheeler stripline (0.5 %), Kirschning-Jansen coupled microstrip (about 1 %), Cohn coupled stripline with a field-solver thickness correction (0.6 %), Ghione CPWG (3–5 %). Switch a profile to 2D Field Solver for a graded-mesh finite-volume Laplace solution (dual dielectrics, conformal solder mask, trapezoidal etch, RLGC matrices and frequency-dependent loss). In rigid-flex boards each region is checked against the profile solved on its own substack. Width left blank is solved from the target. Width and Differential Pairs Routing rules can use a profile.", "stk-note stk-approx"));

    // Dialog-local 2D field solver caches and async worker orchestrator.
    const fieldMemo = new Map();   // fieldSignature -> packed field result
    const compareMemo = new Map(); // compareKey -> packed field result
    const fieldErrors = new Map(); // fieldSignature | compareKey -> error string
    let solverStatusNode = null;
    const fmtDelta = pct => (pct >= 0 ? "+" : "") + pct.toFixed(1) + " %";
    function segmented(ariaLabel, items, value, onChange) {
      const grp = el("div", null, "ui-segmented", {role:"group", "aria-label":ariaLabel});
      for (const [val, label, title] of items) {
        const b = el("button", label, "ui-segment", {type:"button", "aria-pressed":String(val === value), ...(title ? {title} : null)});
        b.onclick = () => {if (val !== value) onChange(val);};
        grp.append(b);
      }
      return grp;
    }
    function setSolverStatus(text, tone, spinning) {
      if (!solverStatusNode) return;
      solverStatusNode.replaceChildren();
      if (tone) solverStatusNode.dataset.tone = tone; else delete solverStatusNode.dataset.tone;
      if (spinning) solverStatusNode.append(el("span", null, "ui-spinner", {"data-size":"sm", "aria-hidden":"true"}));
      if (text) solverStatusNode.append(el("span", text, "ui-status-text"));
    }
    function scheduleFieldSolve(p, opts = {}) {
      if (dialogClosed || tab !== "impedance" || !p || p !== profile) return;
      clearTimeout(solveDebounce);
      const delayMs = opts.immediate ? 0 : 40;
      if (!delayMs) {solveProfileField(p, opts); return;}
      solveDebounce = setTimeout(() => {solveDebounce = null; solveProfileField(p, opts);}, delayMs);
    }
    async function solveProfileField(p, {mode = "field", force = false} = {}) {
      if (dialogClosed || !p || p !== profile) return;
      const I = globalThis.WaffleImpedance;
      if (!I) return;
      let st;
      try {st = draft();} catch (error) {
        fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:0, text:"Fix the layer stack first", tone:"danger", notice:error.message};
        paintImpedance({skipAutoSolve:true});
        return;
      }
      const cleaned = (st.impedanceProfiles || []).find(x => x.id === p.id);
      if (!cleaned) return;
      const sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const subKeys = sub.layers.filter(isCopper).map(l => l.key);
      const cuRows = copperRows();
      const subRows = subKeys.map(k => cuRows[cuRows.findIndex(r => keyOfRow(r) === k)]).filter(Boolean);
      const diff = p.type === "diff" || p.type === "cpw-diff", cop = p.type === "cpw" || p.type === "cpw-diff";
      const fab = cleaned.policy === "fab";
      const limits = fabLimits(doc);
      const L = fab ? policyLimits({limits}) : null;
      const lim = fab ? {min:L.track, max:SOLVER_POLICY.maxWidth} : {min:LEGACY_POLICY.minWidth, max:LEGACY_POLICY.maxWidth};
      const quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const queue = [];
      let restored = false;

      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), cEntry = cleaned.layers?.[key];
        if (!entry || entry.enabled === false || !cEntry) continue;
        if (mode === "field") {
          const g = I.geometry(sub.layers, key, cEntry.reference || undefined, profileGeomOpts(cleaned));
          if (!g || g.structure === "none") continue;
          const fSig = fieldSignature(cleaned, cEntry, g, quality, L);
          if (force) {fieldMemo.delete(fSig); fieldErrors.delete(fSig); delete entry.field;}
          else if (entry.field && entry.field.sig === fSig) continue;
          else if (fieldMemo.has(fSig)) {entry.field = fieldMemo.get(fSig); fieldErrors.delete(fSig); restored = true; continue;}
          else if (fieldErrors.has(fSig)) continue;
          const {geom, hRef} = profileGeom(g, cEntry, diff, cop, fab, L, cleaned);
          queue.push({r, key, entry, cEntry, g, geom, fSig, hRef, sig:fSig});
        } else {
          let v = null;
          try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
          if (!v || v.error || !v.geom) continue;
          const cKey = compareKey(v, quality);
          if (force) {compareMemo.delete(cKey); fieldErrors.delete(cKey);}
          else if (compareMemo.has(cKey)) continue;
          queue.push({r, key, entry, v, cKey, sig:cKey});
        }
      }

      if (!queue.length) {
        if (restored) {
          fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:0, text:"2D field cached · " + quality, tone:"success", notice:null};
          paintImpedance({skipAutoSolve:true});
        } else if (mode === "compare") {
          const deltas = [];
          for (const r of subRows) {
            const key = keyOfRow(r), entry = p.layers.get(r);
            if (!entry || entry.enabled === false) continue;
            let v = null; try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
            if (!v || v.error || !v.geom) continue;
            const cKey = compareKey(v, quality);
            const cmp = compareMemo.get(cKey);
            if (cmp && v.z > 0) deltas.push(Math.abs((cmp.z - v.z) / v.z * 100));
          }
          fieldRun = {epoch:solveEpoch, profileId:p.id, mode, pendingSigs:new Set(), done:deltas.length, total:deltas.length,
            text:deltas.length ? "2D comparison ready · max Δ " + Math.max(...deltas).toFixed(1) + " %" : "No enabled layers to compare",
            tone:deltas.length ? "info" : "", notice:null};
          paintImpedance({skipAutoSolve:true});
        }
        return;
      }

      const epoch = ++solveEpoch;
      const pendingSigs = new Set(queue.map(q => q.sig));
      fieldRun = {epoch, profileId:p.id, mode, pendingSigs, done:0, total:queue.length,
        text:"Loading 2D field solver…", tone:"", notice:null};
      paintImpedance({skipAutoSolve:true});

      let FS = globalThis.WaffleFieldSolver;
      try {FS ||= await globalThis.WaffleLazy?.need("WaffleFieldSolver");}
      catch (error) {
        if (dialogClosed || epoch !== solveEpoch) return;
        fieldRun = {epoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:queue.length,
          text:"2D field solver unavailable", tone:"danger", notice:error?.message || String(error)};
        paintImpedance({skipAutoSolve:true});
        return;
      }
      if (dialogClosed || epoch !== solveEpoch) return;
      if (!FS) {
        fieldRun = {epoch, profileId:p.id, mode, pendingSigs:new Set(), done:0, total:queue.length,
          text:"2D field solver unavailable", tone:"danger", notice:"The 2D field solver (field-solver.js) is not available."};
        paintImpedance({skipAutoSolve:true});
        return;
      }

      let okCount = 0, errCount = 0, totalMs = 0, firstErr = null, maxDelta = null;
      for (const item of queue) {
        if (dialogClosed || epoch !== solveEpoch) return;
        const stepLabel = (mode === "compare" ? "Comparing 2D (" : "Solving 2D field (") + (fieldRun.done + 1) + "/" + queue.length + " · " + item.key + ")…";
        fieldRun.text = stepLabel;
        setSolverStatus(stepLabel, "", true);

        const fEval = cleaned.freq > 0 ? cleaned.freq : 1;
        const fSolveOpts = {quality, fGHz:fEval,
          ...(item.geom?.roughness ? {roughness:item.geom.roughness} : item.v?.geom?.roughness ? {roughness:item.v.geom.roughness} : null),
          ...(cleaned.dispersion && cleaned.dispersion !== "static" && !item.g?._dispersed && !item.v?.geometry?._dispersed ? {dispersion:cleaned.dispersion} : null)};
        if (mode === "compare") {
          let r = null;
          try {r = await FS.async(item.v.geom, fSolveOpts);} catch (e) {r = {ok:false, error:e?.message || String(e)};}
          if (dialogClosed || epoch !== solveEpoch) return;
          if (r?.ok) {
            const packed = packFieldResult(item.cKey, quality, item.v.width, item.v.gap, item.v.ground, item.v.solved, item.v.step, r);
            compareMemo.set(item.cKey, packed);
            fieldErrors.delete(item.cKey);
            okCount++; totalMs += r.ms || 0;
            if (item.v.z > 0) {const dPct = Math.abs((r.z - item.v.z) / item.v.z * 100); maxDelta = maxDelta == null ? dPct : Math.max(maxDelta, dPct);}
          } else {
            const msg = r?.error || "2D field solver failed.";
            fieldErrors.set(item.cKey, msg);
            errCount++; if (!firstErr) firstErr = item.key + ": " + msg;
          }
        } else {
          let packed = null, errMsg = null;
          const cEntry = item.cEntry, geom = item.geom;
          if (cEntry.width > 0) {
            let r = null;
            try {r = await FS.async({...geom, w:cEntry.width}, fSolveOpts);} catch (e) {r = {ok:false, error:e?.message || String(e)};}
            if (dialogClosed || epoch !== solveEpoch) return;
            if (r?.ok) {packed = packFieldResult(item.fSig, quality, cEntry.width, diff ? geom.s : null, cop ? geom.g : null, false, "fixed", r); totalMs += r.ms || 0;}
            else errMsg = r?.error || "2D field solver failed.";
          } else {
            // Auto width: seed from closed-form synthesis so worker converges in ~3 solves.
            let seedW = null;
            try {const cs = I.synthesize(geom, {target:cleaned.target, ...lim}); if (cs.w > 0) seedW = cs.w;} catch { /* optional seed */ }
            let s = null;
            try {s = await FS.synthesizeAsync(geom, {target:cleaned.target, vary:"w", min:lim.min, max:lim.max, ...fSolveOpts, ...(seedW > 0 ? {seed:seedW} : null)});}
            catch (e) {s = {ok:false, error:e?.message || String(e)};}
            if (dialogClosed || epoch !== solveEpoch) return;
            if (s?.ok && s.result?.ok) {
              packed = packFieldResult(item.fSig, quality, s.w, diff ? geom.s : null, cop ? geom.g : null, true, fab ? "gap" : "legacy", s.result);
              totalMs += s.result.ms || 0;
            } else if (!s?.ok && s?.clamped && fab && diff && !(cEntry.gap > 0) && Math.abs((s.w ?? 0) - lim.min) <= 1e-9) {
              // Policy "fab" step 2: pin width at fab minimum and widen differential gap up to maxGapPerH * h.
              const sMax = Math.max(geom.s * 1.001, SOLVER_POLICY.maxGapPerH * item.hRef);
              let seedS = null;
              try {const cs = I.synthesize({...geom, w:lim.min}, {target:cleaned.target, vary:"s", min:geom.s, max:sMax}); if (cs.s > 0) seedS = cs.s;} catch { /* optional seed */ }
              let q = null;
              try {q = await FS.synthesizeAsync({...geom, w:lim.min}, {target:cleaned.target, vary:"s", min:geom.s, max:sMax, ...fSolveOpts, ...(seedS > 0 ? {seed:seedS} : null)});}
              catch (e) {q = {ok:false, error:e?.message || String(e)};}
              if (dialogClosed || epoch !== solveEpoch) return;
              if (q?.ok && q.result?.ok) {
                packed = packFieldResult(item.fSig, quality, lim.min, q.s, cop ? geom.g : null, true, "pin-width", q.result);
                totalMs += q.result.ms || 0;
              } else {
                errMsg = "The target needs a width below the fab minimum " + r4(lim.min) + " mm even at gap " + r4(sMax) + " mm.";
              }
            } else {
              if (fab && s?.clamped) {
                const low = Math.abs((s.w ?? 0) - lim.min) <= 1e-9;
                errMsg = low ? "The target needs a width below the fab minimum " + r4(lim.min) + " mm." : "The target needs a width above the " + lim.max + " mm width limit.";
              } else errMsg = s?.error || "2D field solver could not reach the target impedance.";
            }
          }
          if (packed) {
            fieldMemo.set(item.fSig, packed);
            fieldErrors.delete(item.fSig);
            item.entry.field = packed;
            okCount++;
          } else {
            fieldErrors.set(item.fSig, errMsg);
            delete item.entry.field;
            errCount++; if (!firstErr) firstErr = item.key + ": " + errMsg;
          }
        }
        fieldRun.pendingSigs.delete(item.sig);
        fieldRun.done++;
        paintImpedance({skipAutoSolve:true});
      }

      if (dialogClosed || epoch !== solveEpoch) return;
      if (mode === "field") {
        fieldRun = {
          epoch, profileId:p.id, mode, pendingSigs:new Set(), done:queue.length, total:queue.length,
          text:errCount
            ? "2D field solved · " + okCount + "/" + queue.length + " layers (" + errCount + " failed)"
            : "2D field solved · " + okCount + " layer" + (okCount === 1 ? "" : "s") + (totalMs ? " · " + Math.round(totalMs) + " ms" : ""),
          tone:errCount ? "warning" : "success",
          notice:errCount === queue.length ? firstErr : null
        };
      } else {
        fieldRun = {
          epoch, profileId:p.id, mode, pendingSigs:new Set(), done:queue.length, total:queue.length,
          text:errCount && !okCount
            ? "2D comparison failed"
            : "2D comparison · " + okCount + " layer" + (okCount === 1 ? "" : "s") + (maxDelta != null ? " · max Δ " + maxDelta.toFixed(1) + " %" : ""),
          tone:errCount ? "warning" : "info",
          notice:errCount === queue.length ? firstErr : null
        };
      }
      paintImpedance({skipAutoSolve:true});
    }
    function applySolvedWidths(p, st, cleaned, subRows) {
      const limits = fabLimits(doc), diff = p.type === "diff" || p.type === "cpw-diff", fab = cleaned.policy === "fab";
      const L = fab ? policyLimits({limits}) : null, quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const I = globalThis.WaffleImpedance;
      let applied = 0;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r);
        if (!entry || entry.enabled === false || entry.width > 0) continue;
        let v = null;
        try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch {v = null;}
        if (!v || v.error || v.solver !== "field-solver" || v.stale || !(v.width > 0)) continue;
        entry.width = round(v.width, 4);
        if (diff && !(entry.gap > 0) && v.step === "pin-width" && v.gap > 0) entry.gap = round(v.gap, 4);
        // Re-stamp the identical cross-section cache under the new fixed-width signature so it stays fresh without re-solving.
        if (entry.field && I) {
          const refKeys = entry.reference ? entry.reference.map(x => x && rows.includes(x) ? keyOfRow(x) : null) : undefined;
          const g = I.geometry(sub.layers, key, refKeys, profileGeomOpts(cleaned));
          if (g && g.structure !== "none") {
            const nextEntry = {...entry, ...(refKeys ? {reference:refKeys} : null)};
            const newSig = fieldSignature(cleaned, nextEntry, g, quality, L);
            const restamped = {...entry.field, sig:newSig, solved:false, step:"fixed"};
            entry.field = restamped;
            fieldMemo.set(newSig, restamped);
          }
        }
        applied++;
      }
      if (!applied) return;
      changed(); paintImpedance();
      say("Applied 2D solved width" + (applied === 1 ? "" : "s") + " to " + applied + " layer" + (applied === 1 ? "" : "s") + ".", "");
    }
    function addProfile(type) {
      const ids = new Set(profiles.map(p => p.id));
      let n = profiles.length + 1; while (ids.has("profile-" + n)) n++;
      const target = type === "diff" || type === "cpw-diff" ? 90 : 50, layers = new Map();
      for (const r of copperRows().filter(r => r.layer.type === "Signal")) layers.set(r, {enabled:true, etch:0});
      profile = {id:"profile-" + n, name:TYPE_LABEL[type] + " " + target + " Ω", type, target, tolerance:10, policy:"fab", layers};
      profiles.push(profile); profileRow = null; fieldRun = null; changed(); paintImpedance();
    }
    // Cross-section of the line on its layer: references, dielectrics, cover, traces.
    function crossSection(sub, p, v) {
      const g = v.geometry, layers = sub.layers, at = layers.findIndex(l => l.key === g.key);
      const iTop = g.refTop ? layers.findIndex(l => l.key === g.refTop) : 0, iBot = g.refBottom ? layers.findIndex(l => l.key === g.refBottom) : layers.length - 1;
      const band = layers.slice(iTop, iBot + 1).filter(l => l.thickness > 0 && l.type !== "Stiffener"), W = 480, X0 = 64;
      const real = band.reduce((s, l) => s + l.thickness, 0), px = Math.min(130 / real, 1e4), hOf = l => Math.max(isCopper(l) ? 14 : 10, l.thickness * px);
      const H = band.reduce((s, l) => s + hOf(l), 0) + 34, out = svg("svg", {viewBox:"0 0 " + W + " " + H, class:"stk-xsec", role:"img", "aria-label":"Cross-section of " + p.name + " on " + g.key});
      const diff = p.type.includes("diff"), cop = p.type.startsWith("cpw"), w = v.width, s = v.gap || 0, gg = v.ground || 0;
      const span = (diff ? 2 * w + s : w) + (cop ? 2 * (gg + w * 1.2) : 3 * w), sx = (W - X0 - 20) / span, cx = X0 + (W - X0 - 20) / 2;
      let y = 14;
      for (const l of band) {
        const h = hOf(l), signal = layers.indexOf(l) === at, ref = l.key && (l.key === g.refTop || l.key === g.refBottom);
        const cls = isCopper(l) ? (ref ? "stk-x-plane" : "stk-x-air") : l.type === "Solder Mask" || l.type === "Coverlay" ? "stk-x-mask" : "stk-x-diel";
        out.append(svg("rect", {x:X0, y, width:W - X0 - 20, height:h, class:signal ? "stk-x-air" : cls}));
        out.append(svg("text", {x:X0 - 6, y:y + h / 2 + 3, class:"stk-x-label", "text-anchor":"end"}, isCopper(l) ? (l.key || "") : (l.dk ? "Dk " + round(l.dk, 2) : l.type)));
        if (signal) {
          const t = h, top = e => e > 0 ? Math.min(w * sx / 2 - 1, (l.thickness / e) * sx) : 0, etch = top(v.geom?.etch || 0);
          const trace = (x0, ww) => out.append(svg("path", {d:"M" + x0 + " " + (y + t) + "h" + ww + "l" + (-etch) + " " + (-t) + "h" + (-(ww - 2 * etch)) + "z", class:"stk-x-trace"}));
          const left = diff ? cx - (s / 2 + w) * sx : cx - w / 2 * sx;
          trace(left, w * sx); if (diff) trace(cx + s / 2 * sx, w * sx);
          if (cop) {const gx = (diff ? (s / 2 + w + gg) : (w / 2 + gg)) * sx; out.append(svg("rect", {x:X0, y, width:cx - gx - X0, height:t, class:"stk-x-plane"}), svg("rect", {x:cx + gx, y, width:W - 20 - cx - gx, height:t, class:"stk-x-plane"}));}
          out.append(svg("text", {x:left + w * sx / 2, y:y - 3, class:"stk-x-dim", "text-anchor":"middle"}, "W " + show(w)));
          if (diff) out.append(svg("text", {x:cx, y:y + t + 11, class:"stk-x-dim", "text-anchor":"middle"}, "S " + show(s)));
          if (cop) out.append(svg("text", {x:cx + (diff ? (s / 2 + w + gg / 2) : (w / 2 + gg / 2)) * sx, y:y + t + 11, class:"stk-x-dim", "text-anchor":"middle"}, "G " + show(gg)));
        }
        y += h;
      }
      out.append(svg("text", {x:W - 20, y:H - 6, class:"stk-x-dim", "text-anchor":"end"}, g.structure === "stripline" ? "H1 " + show(g.h1) + " · H2 " + show(g.h2) + " · T " + show(g.t) : "H " + show(g.h) + " · T " + show(g.t) + (g.cover ? " · cover " + show(g.cover.t) : "")));
      return out;
    }
    function paintImpedance(opts = {}) {
      impList.replaceChildren();
      for (const p of profiles) {
        // A library list row: the profile, then its type and target as the detail.
        const b = el("button", null, "ui-row stk-imp-item"), text = el("span", null, "ui-row-text"); b.type = "button";
        b.onclick = () => {if (profile !== p) {profile = p; profileRow = null; fieldRun = null; cancelFieldSolve(); paintImpedance();}};
        b.setAttribute("role", "option"); b.setAttribute("aria-selected", String(p === profile));
        text.append(el("span", p.name, "ui-row-title"), el("span", TYPE_LABEL[p.type] + " · " + p.target + " Ω ±" + p.tolerance + " %", "ui-row-detail"));
        b.append(text);
        if (p.solver === "field-solver") b.append(el("span", "2D", "ui-badge ui-row-meta", {"data-tone":"accent", title:"2D Field Solver"}));
        impList.append(b);
      }
      impMain.replaceChildren();
      solverStatusNode = null;
      if (!profile) {impMain.append(el("p", "No impedance profiles yet. Add one, then point Width or Differential Pairs Routing rules at it.", "stk-note")); return;}
      let st = null;
      try {st = draft();} catch (error) {impMain.append(el("p", "Fix the layer stack to calculate impedance: " + error.message, "stk-warn")); return;}
      const p = profile, isField = p.solver === "field-solver", quality = SOLVER_QUALITIES.includes(p.solverQuality) ? p.solverQuality : "normal";
      const form = el("div", null, "stk-imp-form");
      const field = (label, input, suffix) => {const f = el("label", null, "stk-field"); input.classList.add("ui-field"); f.append(el("span", label)); const box = el("span", null, "stk-field-box"); box.append(input); if (suffix) box.append(el("span", suffix, "stk-unit")); f.append(box); return f;};
      const name = el("input", null, "stk-text", {type:"text", "aria-label":"Profile name"}); name.value = p.name;
      name.onchange = () => {p.name = name.value.trim().slice(0, 80) || p.name; changed(); paintImpedance();};
      const type = el("select", null, "stk-select", {"aria-label":"Profile type"});
      for (const [k, v] of Object.entries(TYPE_LABEL)) option(type, k, v, k === p.type);
      type.onchange = () => {p.type = type.value; changed(); paintImpedance();};
      const num = (value, label, set, lo, hi, u) => {const i = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "aria-label":label});i.dataset.numericUnit=u;i.value = String(value);
        i.onchange = () => {const x = Number(i.value); if (!(x >= lo && x <= hi)) {say(label + ": enter a value from " + lo + " to " + hi + ".", "error"); i.value = String(value); return;} set(x); say(""); changed(); paintImpedance();}; return i;};
      const stackSel = el("select", null, "stk-select", {"aria-label":"Substack"});
      for (const s of substacks(st)) option(stackSel, s.id, s.name, s.id === (p.stack || "main"));
      stackSel.onchange = () => {if (stackSel.value === "main") delete p.stack; else p.stack = stackSel.value; changed(); paintImpedance();};
      const dispSel = el("select", null, "stk-select", {"aria-label":"Dielectric dispersion"});
      for (const [dk, dl] of [["", "Layer default"], ["djordjevic-sarkar", "Djordjevic-Sarkar"], ["table", "Tabular"], ["static", "Static"]]) option(dispSel, dk, dl, (p.dispersion || "") === dk);
      dispSel.onchange = () => {if (!dispSel.value) delete p.dispersion; else p.dispersion = dispSel.value; changed(); paintImpedance();};
      form.append(field("Name", name), field("Type", type), field("Target", num(p.target, "Target impedance in ohms", x => {p.target = x;}, 1, 1000,"Ω"), "Ω"),
        field("Tolerance", num(p.tolerance, "Tolerance in percent", x => {p.tolerance = x;}, 0, 100,"%"), "%"),
        field("Freq", num(p.freq ?? 1, "Evaluation frequency in GHz", x => {p.freq = x;}, 0.001, 1000, "GHz"), "GHz"),
        field("Dispersion", dispSel), field("Substack", stackSel));
      impMain.append(form);

      const cleaned = (st.impedanceProfiles || []).find(x => x.id === p.id), sub = substacks(st).find(s => s.id === (p.stack || "main")) || substacks(st)[0];
      const subKeys = sub.layers.filter(isCopper).map(l => l.key), subRows = subKeys.map(k => copperRows()[copperRows().findIndex(r => keyOfRow(r) === k)]).filter(Boolean);
      const diff = p.type.includes("diff"), cop = p.type.startsWith("cpw");
      const limits = fabLimits(doc);
      const activeRun = fieldRun && fieldRun.epoch === solveEpoch && fieldRun.profileId === p.id ? fieldRun : null;
      const solving = !!(activeRun && activeRun.pendingSigs && activeRun.pendingSigs.size > 0);

      // Pre-resolve every layer so toolbar actions (Apply solved widths) know current solved state.
      const resolved = new Map();
      let autoSolvedCount = 0, needsFieldSolve = false;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), on = !!entry && entry.enabled !== false;
        let v = null;
        if (on && cleaned) try {v = resolveProfileLayer(st, cleaned, key, undefined, {limits});} catch (error) {v = {error:error.message};}
        resolved.set(r, v);
        if (on && isField && v && v.stale && v.fieldSig && !fieldErrors.has(v.fieldSig)) needsFieldSolve = true;
        if (on && isField && !(entry.width > 0) && v && !v.error && v.solver === "field-solver" && !v.stale && v.width > 0) autoSolvedCount++;
      }

      // Solver control bar (Altium-style solver & quality selector + actions + live status).
      const solverBar = el("div", null, "stk-toolbar stk-solver-bar", {role:"toolbar", "aria-label":"Impedance solver options"});
      const solverSeg = segmented("Impedance solver", [
        ["closed-form", "Closed-form", "Fast analytical quasi-static models"],
        ["field-solver", "2D Field Solver", "Graded-mesh 2D finite-volume Laplace field solver"]
      ], isField ? "field-solver" : "closed-form", next => {
        if (next === "field-solver") {p.solver = "field-solver"; if (!SOLVER_QUALITIES.includes(p.solverQuality)) p.solverQuality = "normal";}
        else delete p.solver;
        fieldRun = null; changed(); paintImpedance({immediate:true});
      });
      solverBar.append(el("span", "Solver", "stk-label"), solverSeg);
      if (isField) {
        const qualSeg = segmented("Field solver quality", [
          ["fast", "Fast", "Coarser graded mesh (~10 ms/layer)"],
          ["normal", "Normal", "Balanced accuracy (~20–100 ms/layer)"],
          ["fine", "Fine", "High-resolution mesh (~150–800 ms/layer)"]
        ], quality, next => {
          p.solverQuality = next; fieldRun = null; changed(); paintImpedance({immediate:true});
        });
        const reSolveBtn = button("Re-solve", () => {fieldRun = null; cancelFieldSolve(); solveProfileField(p, {mode:"field", force:true});}, "", "Re-run the 2D field solver for every enabled layer", {size:"sm", ariaLabel:"Re-solve"});
        const applyBtn = button("Apply solved widths", () => applySolvedWidths(p, st, cleaned, subRows), "", "Lock the 2D field-solved widths into the layer table", {size:"sm", ariaLabel:"Apply solved widths"});
        applyBtn.disabled = solving || !autoSolvedCount;
        solverBar.append(el("span", null, "stk-sep"), el("span", "Quality", "stk-label"), qualSeg, el("span", null, "stk-sep"), reSolveBtn, applyBtn);
      } else {
        const cmpBtn = button("Compare 2D", () => {fieldRun = null; cancelFieldSolve(); solveProfileField(p, {mode:"compare", force:true});}, "", "Compare each enabled layer against the 2D field solver", {size:"sm", ariaLabel:"Compare 2D"});
        solverBar.append(el("span", null, "stk-sep"), cmpBtn);
      }
      solverStatusNode = el("div", null, "ui-status-line stk-solver-status", {role:"status", "aria-live":"polite"});
      if (activeRun && activeRun.text) setSolverStatus(activeRun.text, activeRun.tone, solving);
      else if (isField && needsFieldSolve) setSolverStatus("2D field solve queued…", "", true);
      else if (isField) setSolverStatus("2D field · " + QUALITY_LABEL[quality], "success", false);
      solverBar.append(solverStatusNode);
      impMain.append(solverBar);

      if (activeRun && activeRun.notice) {
        const notice = el("div", activeRun.notice, "ui-notice stk-solver-notice", {"data-tone":activeRun.tone || "danger", role:"alert"});
        impMain.append(notice);
      }

      const tw = el("div", null, "stk-table-wrap stk-imp-table"), t = el("table", null, "ui-table stk-table", {"aria-label":"Profile values per layer"}), th = el("tr"), tb = el("tbody");
      const fHeader = round(cleaned?.freq ?? p.freq ?? 1, 4);
      for (const h of ["On", "Layer", "Reference above", "Reference below", "Width (" + unit + ")", diff ? "Gap" : null, cop ? "Ground gap" : null, "Etch E", diff ? "Zdiff" : "Z0", diff ? "Zodd / Zeven" : null, "εeff", "Delay", "Loss @" + fHeader + " GHz", "Model"].filter(Boolean)) th.append(el("th", h, null, {scope:"col"}));
      const thd = el("thead"); thd.append(th); t.append(thd, tb); tw.append(t);
      let shown = null, shownCmp = null;
      for (const r of subRows) {
        const key = keyOfRow(r), entry = p.layers.get(r), on = !!entry && entry.enabled !== false, tr = el("tr", null, "stk-row");
        tr.setAttribute("aria-selected", String(r === profileRow));
        const v = resolved.get(r) || null;
        const fErr = isField && v?.fieldSig ? fieldErrors.get(v.fieldSig) || null : null;
        const cKey = !isField && v && !v.error && v.geom ? compareKey(v, quality) : null;
        const cmp = cKey ? compareMemo.get(cKey) || null : null;
        const cErr = cKey ? fieldErrors.get(cKey) || null : null;
        const isPending = on && (
          (isField && v?.fieldSig && (activeRun?.pendingSigs?.has(v.fieldSig) || (v.stale && !fErr && (!v.error || v.unreachable)))) ||
          (!isField && cKey && activeRun?.pendingSigs?.has(cKey))
        );
        if (on && !profileRow) profileRow = r;
        if (r === profileRow && v && !v.error && !fErr) {shown = v; shownCmp = cmp;}
        tr.onclick = e => {if (profileRow !== r && !["INPUT", "SELECT", "BUTTON"].includes(e.target.tagName)) {profileRow = r; paintImpedance({skipAutoSolve:true});}};
        const box = el("input", null, null, {type:"checkbox", "aria-label":"Use " + r.layer.name});
        box.checked = on; box.onchange = () => {if (box.checked) p.layers.set(r, {...(entry || {}), enabled:true, etch:entry?.etch || 0}); else p.layers.delete(r); profileRow = r; changed(); paintImpedance();};
        const c0 = el("td"); c0.append(box); tr.append(c0, el("td", r.layer.name + " (" + key + ")"));
        const refs = [0, 1].map(side => {
          const s = el("select", null, "stk-select", {"aria-label":(side ? "Reference below " : "Reference above ") + r.layer.name});
          option(s, "auto", "Adjacent"); option(s, "none", "None");
          const idx = subKeys.indexOf(key);
          for (const k of side ? subKeys.slice(idx + 1) : subKeys.slice(0, idx)) {const rr = copperRows().find(x => keyOfRow(x) === k); option(s, String(rr.uid), rr.layer.name);}
          const cur = entry?.reference ? entry.reference[side] : undefined;
          s.value = cur === undefined ? "auto" : cur === null ? "none" : String(cur.uid);
          s.disabled = !on;
          s.onchange = () => {
            const val = x => x === "auto" ? undefined : x === "none" ? null : copperRows().find(rr => String(rr.uid) === x);
            const pick = [refsSel[0].value, refsSel[1].value];
            if (pick.every(x => x === "auto")) delete entry.reference;
            else {
              const adj = globalThis.WaffleImpedance?.geometry?.(sub.layers, key);
              const auto = adj ? [adj.refTop, adj.refBottom].map(k => k ? copperRows().find(rr => keyOfRow(rr) === k) : null) : [null, null];
              entry.reference = pick.map((x, i) => x === "auto" ? auto[i] : val(x));
            }
            changed(); paintImpedance();
          };
          const td = el("td"); td.append(s); tr.append(td); return s;
        });
        const refsSel = refs;
        const lenInput = (f, label, placeholder) => {
          const i = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "aria-label":label + " " + r.layer.name}); i.dataset.unit=unit;i.value = entry?.[f] > 0 ? show(entry[f]) : ""; i.placeholder = placeholder || ""; i.disabled = !on;
          i.onchange = () => {const s = i.value.trim(); if (!s) delete entry[f]; else {const x = parse(s); if (!(x > 0 && x <= 100)) {say(label + ": enter a length.", "error"); return;} entry[f] = round(x);} say(""); changed(); paintImpedance();};
          const td = el("td"); td.append(i); tr.append(td);
        };
        lenInput("width", "Width", v?.solved && v.width ? show(v.width) : "auto");
        if (diff) lenInput("gap", "Gap", v?.gap ? show(v.gap) : "");
        if (cop) lenInput("ground", "Ground gap", v?.ground ? show(v.ground) : "");
        const etch = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "aria-label":"Etch factor " + r.layer.name}); etch.value = entry?.etch ? String(entry.etch) : ""; etch.placeholder = "none"; etch.disabled = !on;
        etch.onchange = () => {const x = Number(etch.value || 0); if (!(x >= 0 && x <= 100)) {say("Etch factor: enter 0 (rectangular) to 100.", "error"); return;} entry.etch = x; changed(); paintImpedance();};
        const te = el("td"); te.append(etch); tr.append(te);

        const errText = fErr || v?.error || null;
        const R = v?.result, ok = !fErr && v && !v.error && R;
        const cellState = errText && !isPending ? "error" : isPending || (isField && v?.stale) ? "stale" : null;
        const markCell = (td, state) => {if (state) td.dataset.state = state; return td;};
        const zc = markCell(el("td", ok ? R.z.toFixed(1) + " Ω" : errText ? "—" : "", ok ? (v.within ? "stk-strong" : "stk-warn") : ""), cellState);
        if (errText) zc.title = errText;
        tr.append(zc);
        if (diff) tr.append(markCell(el("td", ok && Number.isFinite(R.zodd) && Number.isFinite(R.zeven) ? R.zodd.toFixed(1) + " / " + R.zeven.toFixed(1) : ""), cellState));
        tr.append(
          markCell(el("td", ok && Number.isFinite(R.eeff) ? R.eeff.toFixed(3) : ""), cellState),
          markCell(el("td", ok && Number.isFinite(R.delay) ? R.delay.toFixed(2) + " ps/mm" : ""), cellState),
          markCell(el("td", ok && Number.isFinite(R.loss?.total) ? (R.loss.total * 1000).toFixed(1) + " dB/m" : ""), cellState)
        );
        const mc = markCell(el("td", null, errText && !isPending ? "stk-warn" : "stk-muted"), cellState);
        if (isPending) {
          mc.textContent = isField ? "Solving 2D…" : "Comparing 2D…";
        } else if (errText) {
          mc.textContent = errText;
          mc.title = errText;
        } else if (ok) {
          mc.append(el("span", R.model));
          if (v.solver === "field-solver" && Number.isFinite(v.deltaPct)) {
            mc.append(el("span", " (" + fmtDelta(v.deltaPct) + ")", "stk-imp-delta"));
          } else if (cmp && v.z > 0) {
            const cmpDelta = (cmp.z - v.z) / v.z * 100;
            mc.append(el("span", " · 2D " + cmp.z.toFixed(1) + " Ω (" + fmtDelta(cmpDelta) + ")", "stk-imp-delta"));
          } else if (cErr) {
            mc.append(el("span", " · 2D err", "stk-warn"));
            mc.title = cErr;
          }
        }
        tr.append(mc);
        tb.append(tr);
      }
      impMain.append(tw);
      if (shown) {
        const xs = el("div", null, "stk-xsec-wrap"); xs.append(crossSection(sub, p, shown));
        const facts = el("dl", null, "stk-imp-values"), row = (k, val) => facts.append(el("dt", k), el("dd", val));
        const R = shown.result;
        row("Width range for ±" + p.tolerance + " %", show(shown.minWidth) + " – " + show(shown.maxWidth) + " " + unit);
        if (shown.window < p.tolerance) row("DRC warns outside ±" + round(shown.window, 2) + " %", show(shown.warnMinWidth) + " – " + show(shown.warnMaxWidth) + " " + unit);
        if (diff) row("Gap range", show(shown.minGap) + " – " + show(shown.maxGap) + " " + unit);
        if (Number.isFinite(R.zcommon)) row("Zcommon", R.zcommon.toFixed(1) + " Ω");
        const lc = R.loss?.conductor ?? R.loss?.alpha_c, ld = R.loss?.dielectric ?? R.loss?.alpha_d;
        if (Number.isFinite(lc) && Number.isFinite(ld)) {
          const fRow = round(R.loss?.fGHz ?? R.loss?.freq ?? cleaned?.freq ?? p.freq ?? 1, 4);
          row("Loss @" + fRow + " GHz", (lc * 1000).toFixed(2) + " conductor + " + (ld * 1000).toFixed(2) + " dielectric dB/m");
        }
        if (shown.solver === "field-solver") {
          if (shown.closedForm && Number.isFinite(shown.deltaPct)) {
            row("Δ vs closed-form", fmtDelta(shown.deltaPct) + " (closed-form " + shown.closedForm.z.toFixed(1) + " Ω, εeff " + shown.closedForm.eeff.toFixed(3) + ")");
          }
          if (Number.isFinite(R.c) && Number.isFinite(R.l)) {
            row("C / L", R.c.toFixed(4) + " pF/mm · " + R.l.toFixed(3) + " nH/mm");
          }
          if (diff && Number.isFinite(R.kb) && Number.isFinite(R.kf)) {
            row("Kb / Kf", (R.kb * 100).toFixed(2) + " % / " + (R.kf * 100).toFixed(2) + " %" + (Number.isFinite(R.kfPsPerMm) ? " (" + R.kfPsPerMm.toFixed(3) + " ps/mm)" : ""));
          }
          if (R.mesh) {
            row("Mesh", R.mesh.nx + " × " + R.mesh.ny + " · " + R.mesh.iterations + " iters" + (Number.isFinite(R.ms) ? " · " + R.ms + " ms" : ""));
          }
        } else if (shownCmp && shown.z > 0) {
          const cmpDelta = (shownCmp.z - shown.z) / shown.z * 100;
          row("2D Field Solver", shownCmp.z.toFixed(1) + " Ω (" + fmtDelta(cmpDelta) + " vs closed-form · εeff " + shownCmp.eeff.toFixed(3) + " · " + shownCmp.delay.toFixed(2) + " ps/mm)");
          if (Number.isFinite(shownCmp.c) && Number.isFinite(shownCmp.l)) {
            row("C / L (2D)", shownCmp.c.toFixed(4) + " pF/mm · " + shownCmp.l.toFixed(3) + " nH/mm");
          }
          if (diff && Number.isFinite(shownCmp.kb) && Number.isFinite(shownCmp.kf)) {
            row("Kb / Kf (2D)", (shownCmp.kb * 100).toFixed(2) + " % / " + (shownCmp.kf * 100).toFixed(2) + " %");
          }
          if (shownCmp.mesh) {
            row("Mesh (2D)", shownCmp.mesh.nx + " × " + shownCmp.mesh.ny + " · " + shownCmp.mesh.iterations + " iters" + (Number.isFinite(shownCmp.ms) ? " · " + shownCmp.ms + " ms" : ""));
          }
        }
        if (Array.isArray(R.warnings) && R.warnings.length) row("Note", R.warnings.join(" "));
        xs.append(facts); impMain.append(xs);
      }

      if (!opts.skipAutoSolve && isField && needsFieldSolve) {
        scheduleFieldSolve(p, {mode:"field", immediate:!!opts.immediate});
      }
    }

    // Board Regions tab: the region inspector and bend lines.
    const regionsBody = el("div", null, "stk-regions");
    panels.regions.append(regionsBody);
    const ratios = () => {try {return globalThis.WaffleRules?.resolver?.(doc, {project})("bendRadius", {}) || null;} catch {return null;}};
    function ensureRegions() {
      if (regionsState.length) return true;
      if (!Array.isArray(doc.outline) || doc.outline.length < 3) {say("Define the board shape before splitting it into regions.", "error"); return false;}
      regionsState = [{id:"board", name:"Board", stack:"main", points:doc.outline.map(p => [p[0], p[1]])}];
      return true;
    }
    function splitAt(axis, value) {
      if (!Number.isFinite(value) || !ensureRegions() || !globalThis.WaffleRigidFlex) return;
      const ys = doc.outline.map(p => p[axis === "x" ? 1 : 0]), lo = Math.min(...ys) - 1, hi = Math.max(...ys) + 1;
      const a = axis === "x" ? [value, lo] : [lo, value], b = axis === "x" ? [value, hi] : [hi, value];
      const next = [], ids = new Set(regionsState.map(r => r.id));
      let n = regionsState.length, count = 0;
      for (const r of regionsState) {
        const pieces = WaffleRigidFlex.splitPolygon(r.points, a, b);
        if (pieces.length < 2) {next.push(r); continue;}
        count++;
        pieces.forEach((pts, i) => {
          if (!i) {next.push({...r, points:pts}); return;}
          while (ids.has("region-" + ++n));
          ids.add("region-" + n); next.push({id:"region-" + n, name:"Region " + n, stack:r.stack, points:pts});
        });
      }
      if (!count) {say("A " + (axis === "x" ? "vertical" : "horizontal") + " line at " + show(value) + " " + unit + " crosses no region.", "error"); return;}
      regionsState = next; changed(); paintRegions(); say("Split " + count + " region" + (count === 1 ? "" : "s") + ". Assign substacks below.", "");
    }
    function paintRegions() {
      regionsBody.replaceChildren();
      if (!globalThis.WaffleRigidFlex) {regionsBody.append(el("p", "Rigid-flex support is not loaded.", "stk-warn")); return;}
      let res, st;
      try {st = draft(); res = WaffleRigidFlex.regionsResolved(draftDoc(), defs);} catch (error) {regionsBody.append(el("p", "Fix the layer stack first: " + error.message, "stk-warn")); return;}
      const subsList = substacks(st);
      regionsBody.append(el("p", "Board regions split the outline; each uses one substack. Draw split and bend lines on the board in Board Planning mode (View › Board planning mode, key 1), or split here by coordinate.", "stk-note"));
      const splitBar = el("div", null, "stk-toolbar");
      for (const axis of ["x", "y"]) {
        const i = el("input", null, "stk-num", {type:"text", inputmode:"decimal", "data-unit":unit,"aria-label":"Split at " + axis.toUpperCase() + " in " + unit});
        splitBar.append(el("span", "Split at " + axis.toUpperCase(), "stk-label"), i, button("Split", () => splitAt(axis, parse(i.value)), "", "Split the regions crossed by a " + (axis === "x" ? "vertical" : "horizontal") + " line"));
      }
      splitBar.append(el("span", null, "stk-sep"), button("Merge all", () => {regionsState = []; changed(); paintRegions();}, "stk-danger", "Return to one region on the main stack"));
      regionsBody.append(splitBar);
      const t = el("table", null, "ui-table stk-table", {"aria-label":"Board regions"}), th = el("tr"), tb = el("tbody");
      for (const h of ["Region", "Substack", "Area (mm²)", "Copper layers", "Thickness", "Notes"]) th.append(el("th", h, null, {scope:"col"}));
      const thd = el("thead"); thd.append(th); t.append(thd, tb);
      for (const g of res.regions) {
        const tr = el("tr", null, "stk-row"), name = el("input", null, "stk-text", {type:"text", "aria-label":"Region name"});
        name.value = g.name; name.onchange = () => {if (!ensureRegions()) return; const r = regionsState.find(x => x.id === g.id); if (r) r.name = name.value.trim().slice(0, 80) || r.name; changed();};
        const s = el("select", null, "stk-select", {"aria-label":"Substack of " + g.name});
        for (const x of subsList) option(s, x.id, x.name + (x.flex ? " · flex" : ""), x.id === g.stack);
        s.onchange = () => {if (!ensureRegions()) return; const r = regionsState.find(x => x.id === g.id); if (r) r.stack = s.value; changed(); paintRegions();};
        const c1 = el("td"), c2 = el("td"); c1.append(name); c2.append(s);
        const notes = [g.flex ? "Flex" : "Rigid", ...g.stiffeners.map(x => x.side + " stiffener " + show(x.thickness) + " " + unit)];
        tr.append(c1, c2, el("td", g.area.toFixed(1)), el("td", g.copper.join(", ")), el("td", show(g.thickness) + " " + unit), el("td", notes.join(" · ")));
        tb.append(tr);
      }
      const tw = el("div", null, "stk-table-wrap"); tw.append(t); regionsBody.append(tw);
      if (!res.coverage.ok) regionsBody.append(el("p", "Regions cover " + res.coverage.regionArea.toFixed(1) + " of " + res.coverage.outlineArea.toFixed(1) + " mm². Redo the splits so every area has exactly one region.", "stk-warn"));
      // Bends
      regionsBody.append(el("h3", "Bend lines", "stk-h3"));
      const bt = el("table", null, "ui-table stk-table", {"aria-label":"Bend lines"}), bh = el("tr"), bb = el("tbody");
      for (const h of ["Name", "Region", "From", "To", "Angle (°)", "Radius (" + unit + ")", "Zone width", "Fold order", "Dynamic", "IPC-2223 minimum", ""]) bh.append(el("th", h, null, {scope:"col"}));
      const bhd = el("thead"); bhd.append(bh); bt.append(bhd, bb);
      const r = ratios();
      bendsState.forEach((b, i) => {
        const rb = res.bends[i], tr = el("tr", null, "stk-row"), td = n => {const c = el("td"); c.append(n); tr.append(c);};
        const txt = (val, label, set, isLen) => {const x = el("input", null, isLen === "name" ? "stk-text" : "stk-num", {type:"text", inputmode:"decimal", "aria-label":label});if(isLen==="name")x.inputMode="text";else if(isLen)x.dataset.unit=unit;else x.dataset.numericUnit="deg";x.value = val;
          x.onchange = () => {const s = x.value.trim(), q = isLen === "name" ? s : isLen ? parse(s) : Number(s); if (isLen !== "name" && !Number.isFinite(q)) {say(label + ": enter a number.", "error"); return;} set(q); changed(); paintRegions();}; return x;};
        td(txt(b.name, "Bend name", q => {b.name = q || b.name;}, "name"));
        tr.append(el("td", res.regions.find(g => g.id === rb?.region)?.name || "Outside"));
        td(el("span", show(b.a[0]) + ", " + show(b.a[1]), "stk-ro")); td(el("span", show(b.b[0]) + ", " + show(b.b[1]), "stk-ro"));
        td(txt(String(b.angle), "Bend angle", q => {b.angle = Math.max(-180, Math.min(180, q));}));
        td(txt(show(b.radius), "Bend radius", q => {if (q > 0) b.radius = round(q);}, true));
        td(txt(b.width ? show(b.width) : "", "Bend zone width", q => {b.width = q >= 0 ? round(q) : 0;}, true));
        // Fold order (flex-fold.js): lower folds first in the 3D view; empty folds with the first group.
        td(txt(b.order ? String(b.order) : "", "Fold order", q => {if (Number.isInteger(q) && q >= 1 && q <= 99) b.order = q; else delete b.order;}));
        const dyn = el("input", null, null, {type:"checkbox", "aria-label":"Dynamic flexing"}); dyn.checked = !!b.dynamic; dyn.onchange = () => {b.dynamic = dyn.checked; changed(); paintRegions();}; td(dyn);
        const need = rb?.flex ? WaffleRigidFlex.minBendRadius(rb.thickness, rb.copperCount, b.dynamic, r || undefined) : null;
        tr.append(el("td", need ? show(need.radius) + " " + unit + " (" + need.ratio + "× " + show(rb.thickness) + ")" : rb?.region ? "Rigid region" : "—", need && b.radius + 1e-9 < need.radius ? "stk-warn" : ""));
        td(button("Remove", () => {bendsState.splice(i, 1); changed(); paintRegions();}, "", "Remove bend " + b.name));
        if (rb && !b.width) tr.title = "Zone width defaults to the arc length, " + show(rb.width) + " " + unit;
        bb.append(tr);
      });
      const btw = el("div", null, "stk-table-wrap"); btw.append(bt); regionsBody.append(btw);
      const add = el("div", null, "stk-toolbar"), co = ["X1", "Y1", "X2", "Y2"].map(k => el("input", null, "stk-num", {type:"text", inputmode:"decimal", "data-unit":unit,"aria-label":"Bend line " + k + " in " + unit, placeholder:k}));
      add.append(el("span", "Add bend from", "stk-label"), co[0], co[1], el("span", "to", "stk-label"), co[2], co[3], button("Add bend", () => {
        const v = co.map(x => parse(x.value));
        if (!v.every(Number.isFinite) || Math.hypot(v[2] - v[0], v[3] - v[1]) < 1e-6) {say("Enter two different end points for the bend line.", "error"); return;}
        const ids = new Set(bendsState.map(x => x.id)); let n = bendsState.length + 1; while (ids.has("bend-" + n)) n++;
        bendsState.push({id:"bend-" + n, name:"Bend " + n, a:[v[0], v[1]], b:[v[2], v[3]], angle:90, radius:1, width:0, dynamic:false}); changed(); paintRegions();
      }));
      regionsBody.append(add);
    }

    function select(id) {
      if (tab === "impedance" && id !== "impedance") cancelFieldSolve();
      tab = id;
      for (const [k, b] of Object.entries(tabButtons)) {b.setAttribute("aria-selected", String(k === id)); b.tabIndex = k === id ? 0 : -1; panels[k].hidden = k !== id;}
      if (id === "vias") paintVias();
      if (id === "impedance") paintImpedance();
      if (id === "regions") paintRegions();
    }

    function commit() {
      const layers = rows.map(r => ({...r.layer, source:isCopper(r.layer) ? r.orig ?? undefined : undefined}));
      const cu = copperRows(), drill = pairs.map(p => ({from:keyAt(cu.indexOf(p.a), cu.length), to:keyAt(cu.indexOf(p.b), cu.length)}));
      const bdPairs = serializeBdPairs(cu);
      const movesByKey = {};
      for (const [k, r] of moves) if (r.orig) movesByKey[k] = r.orig;
      const result = plan(doc, defs, layers, {moves:movesByKey, drillPairs:drill, backdrillPairs:bdPairs, project, extras:extras(), source:stackSource});
      if (!result.ok) {select("stackup"); say(result.problems.join(" "), "error"); return;}
      let moved = 0;
      const touched = [{doc, items:[], fields:["sourceRuleLayers"]}];
      try {
        ctx.edit(() => {
          moved = apply(doc, defs, result, touched);
          if (pendingRuleLayers !== undefined) {
            if (pendingRuleLayers && Object.keys(pendingRuleLayers).length) doc.sourceRuleLayers = JSON.parse(JSON.stringify(pendingRuleLayers));
            else delete doc.sourceRuleLayers;
          } else if (doc.sourceRuleLayers) {
            const keptOrig = new Set(rows.filter(r => isCopper(r.layer) && r.orig).map(r => r.orig));
            const remapped = [...result.map].some(([a, b]) => a !== b) || Object.values(doc.sourceRuleLayers).some(v => v != null && !keptOrig.has(v));
            if (remapped) {
              const nextMap = {};
              for (const [k, v] of Object.entries(doc.sourceRuleLayers)) {
                nextMap[k] = v != null && keptOrig.has(v) ? (result.map.get(v) ?? v) : null;
              }
              doc.sourceRuleLayers = nextMap;
            }
          }
        }, undefined, () => touched);
      }
      catch (error) {say(error.message, "error"); return;}
      ctx.info?.("Layer stack saved · " + copperOf(result.stackup).length + " copper layers · " + both(total(result.stackup)) + (result.stackup.substacks ? " · " + (result.stackup.substacks.length + 1) + " substacks" : "") + (moved ? " · " + moved + " layer references updated" : ""));
      dirty = false; d.close();
    }
    const actions = el("div", null, "work-actions ui-dialog-actions");
    const ok = button("OK", commit);
    ok.dataset.variant = "primary";
    actions.append(button("Cancel", () => d.close()), ok);
    const foot = el("footer", null, "stk-foot");
    foot.append(summary, actions);
    d.append(head, tabs, panels.stackup, panels.vias, panels.impedance, panels.regions, message, foot);
    d.addEventListener("cancel", e => {if (dirty && !confirmDiscard()) e.preventDefault();});
    function confirmDiscard() {return typeof confirm !== "function" || confirm("Discard the layer stack changes?");}
    d.addEventListener("close", () => {dialogClosed = true; cancelFieldSolve(); d.remove();}, {once:true});
    document.body.append(d);
    const preImport = ctx.importStackup || ctx.importedStack;
    if (preImport) {
      try {loadImportedStack(preImport, {initial:true});}
      catch (error) {say(error?.message || String(error), "error");}
    }
    paintSubBar(); paintRows(); select(ctx.tab && panels[ctx.tab] ? ctx.tab : "stackup"); globalThis.WaffleShell?.adoptDialog?.(d, {initialFocus: () => tbody.querySelector('[aria-selected="true"]'), defaultAction: false}); d.showModal();
    tbody.querySelector('[aria-selected="true"]')?.focus();
    return d;
  }

  return Object.freeze({VERSION, OZ, TYPES, PRESETS, UNASSIGNED_PLANE, guard, newerStack, copperIndex, keyAt, weight, isCopper, isReferenceNet, copperFill, referenceCopper, references, boardNets, planeNet, build, preset, blank, normalize, problems,
    stored, derive, get, copperLayers, thickness, layerDepths, layerInfo, drillPairs, backdrillPairs, mirrorProblem, usage, describe, plan, apply, kicad, open,
    substacks, flexLayers, impedanceProfiles, profileValues, profileAlong, stackAt, signature, revision, touch, resolveProfileLayer, fieldSignature, packFieldResult, delay, pairDelay,
    fabLimits, SOLVER_POLICY, LEGACY_POLICY, DEFAULT_FAB,
    regions, splitRegion, assignStack, regionsResolved, setPlanning, planning, isPlanning:planning});
})();
