"use strict";
// Assembly variants (Altium Variant Management, KiCad 10 design variants).
//
// Data (saved in the project; validated by model.js through validate()):
//   project.variants = [{id, name, description?, parts: {<key>: <entry>}}]
//   project.activeVariant = <variant id>          // absent: the base design
//   <key>   = part.link (shared by a schematic part and its board footprint), else part.id
//   <entry> = {fitted: false}                     // not fitted in this variant
//           | {fitted: true}                      // fitted even where the base design says DNP
//           | {alternate: {def?, value?, params?}} // fitted with another library part / comment
//           | {params: {Name: "text" | null}}     // parameter overrides (null removes one)
//   An entry may combine alternate and params; fitted:false wins over an alternate.
//   The base design is "no variant": a part's existing DNP state (item.dnp, DNP or
//   Fitted parameters and comment marks, with WaffleBOM's rules when loaded) is the
//   base not-fitted state, and a variant inherits it unless its entry says otherwise.
//
// DOM-free API (outputs, automation, tests):
//   resolve(project, variant?)  -> {<key>: {key, ref, fitted, baseFitted, def, value, params, alternate, overridden, items:[{docId,id,kind}]}}
//   apply(project, variant?)    -> a resolved copy for outputs: activeVariant removed, variantApplied {id,name}|null,
//                                  each part's dnp, value and parameters set, and schematic parts' def (board
//                                  footprints keep theirs: variants never change copper). Only part objects are copied;
//                                  everything else is shared with the source, so treat the copy as read-only.
//   forOutput(project, variant?) -> the project itself when nothing changes, else apply()'s copy
//   includer(project, variant?) -> (item, def) => fitted?   (STEP / 3D include hook)
//   variant argument: undefined = the project's active variant; null or "" = the base design;
//   otherwise a variant id or name (case-insensitive). An unknown explicit variant throws.
//
// Output job sets (project.outputJobs): an output's options may carry `variant` with the same
// meaning (id or name; null or "" for the base design; absent for the active variant). Pass it to
// forOutput(project, options.variant) before generating, or to WaffleBOM.collect / report as
// settings.variant. BOM views (project.bomViews) may also store `variant`.
globalThis.WaffleVariants = (() => {
  const LIMIT = {variants: 64, name: 80, description: 1000, parts: 100000, params: 200, key: 300, text: 1000};
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const sameName = (a, b) => clean(a).toUpperCase() === clean(b).toUpperCase();
  const newId = () => globalThis.Waffle?.id?.() || "v" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const keyOf = item => item.link || item.id;

  // ------------------------------------------------------------ validation
  function bad(msg) { throw Error("Assembly variants: " + msg); }
  function checkParams(p, where) {
    if (!obj(p)) bad(where + " parameters must be an object.");
    const keys = Object.keys(p);
    if (keys.length > LIMIT.params) bad(where + " has too many parameters.");
    for (const k of keys) {
      if (!k || k.length > LIMIT.name) bad(where + " has an invalid parameter name.");
      if (p[k] !== null && !str(p[k]) || str(p[k]) && p[k].length > LIMIT.text) bad(where + " parameter " + k + " must be text or null.");
    }
  }
  // Forward compatibility: in a project from a newer minor format (WaffleCompat marks project.variants
  // with this symbol while it validates such a file; setParts reads project.atriumCompat), fields this
  // build doesn't know are kept as they are instead of refused. In this format they are still invalid.
  const NEWER = Symbol.for("atrium.compat.newer");
  function checkEntry(e, where, lenient) {
    if (!obj(e)) bad(where + " must be an object.");
    if (!lenient) for (const k of Object.keys(e)) if (!["fitted", "alternate", "params"].includes(k)) bad(where + " has the unknown field " + k + ".");
    if (e.fitted != null && typeof e.fitted !== "boolean") bad(where + " fitted must be true or false.");
    if (e.alternate != null) {
      const a = e.alternate;
      if (!obj(a)) bad(where + " alternate must be an object.");
      if (!lenient) for (const k of Object.keys(a)) if (!["def", "value", "params"].includes(k)) bad(where + " alternate has the unknown field " + k + ".");
      if (a.def != null && (!str(a.def) || !a.def || a.def.length > LIMIT.key)) bad(where + " alternate def must be a library ID.");
      if (a.value != null && (!str(a.value) || a.value.length > LIMIT.text)) bad(where + " alternate value must be text.");
      if (a.params != null) checkParams(a.params, where + " alternate");
    }
    if (e.params != null) checkParams(e.params, where);
  }
  function validate(list) {
    if (!Array.isArray(list)) bad("project.variants must be a list.");
    if (list.length > LIMIT.variants) bad("at most " + LIMIT.variants + " variants are supported.");
    const ids = new Set(), names = new Set(), lenient = !!list[NEWER];
    for (const v of list) {
      if (!obj(v)) bad("each variant must be an object.");
      if (!str(v.id) || !v.id || v.id.length > LIMIT.key || ids.has(v.id)) bad("each variant needs a unique id.");
      ids.add(v.id);
      if (!str(v.name) || !clean(v.name) || v.name.length > LIMIT.name) bad("each variant needs a name of at most " + LIMIT.name + " characters.");
      const n = clean(v.name).toUpperCase();
      if (names.has(n)) bad("two variants are called " + v.name + ".");
      names.add(n);
      if (v.description != null && (!str(v.description) || v.description.length > LIMIT.description)) bad(v.name + " has an invalid description.");
      if (v.parts != null) {
        if (!obj(v.parts)) bad(v.name + " parts must be an object.");
        const keys = Object.keys(v.parts);
        if (keys.length > LIMIT.parts) bad(v.name + " lists too many parts.");
        for (const k of keys) { if (!k || k.length > LIMIT.key) bad(v.name + " has an invalid part key."); checkEntry(v.parts[k], v.name + " part " + k, lenient); }
      }
      if (!lenient) for (const k of Object.keys(v)) if (!["id", "name", "description", "parts"].includes(k)) bad(v.name + " has the unknown field " + k + ".");
    }
    return list;
  }

  // ------------------------------------------------------------ lookup & revision tracking
  let variantEpoch = 1;
  const variantMeta = new WeakMap();
  const entryIds = new WeakMap();
  let nextEntryId = 1;
  const eid = o => {
    if (!obj(o)) return 0;
    let id = entryIds.get(o);
    if (!id) entryIds.set(o, id = nextEntryId++);
    return id;
  };
  const strHash = s => {
    const t = String(s);
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (Math.imul(h, 31) + t.charCodeAt(i)) | 0;
    return h;
  };
  // Lightweight O(min(K, 65)) structural fallback so direct external mutations on small test variants
  // invalidate without ever running JSON.stringify or walking 5,000-part maps per frame.
  function partsFingerprint(parts) {
    if (!parts) return 0;
    let h = 0, n = 0;
    for (const k in parts) {
      if (!own(parts, k)) continue;
      if (++n > 64) return -1;
      const e = parts[k];
      h = (Math.imul(h, 31) + strHash(k) + eid(e) * 3 + (e?.fitted === false ? 11 : e?.fitted === true ? 19 : 23)
        + eid(e?.alternate) * 7 + (e?.alternate?.def ? strHash(e.alternate.def) : 0)
        + (e?.alternate?.value != null ? strHash(e.alternate.value) : 0)
        + eid(e?.params) * 13) | 0;
    }
    return (n << 16) ^ (h & 0xffff);
  }
  const resetMeta = (v, parts, fp = partsFingerprint(parts)) => {
    const m = {rev: ++variantEpoch, partsRef: parts, fp, pairsSch: new WeakMap(), pairsPcb: new WeakMap()};
    variantMeta.set(v, m);
    return m;
  };
  function bumpVariant(v) { return obj(v) ? resetMeta(v, obj(v.parts) ? v.parts : null).rev : 0; }
  function metaForVariant(v) {
    const parts = obj(v.parts) ? v.parts : null, m = variantMeta.get(v);
    if (!m || m.partsRef !== parts) return resetMeta(v, parts);
    const fp = partsFingerprint(parts);
    return fp !== m.fp ? resetMeta(v, parts, fp) : m;
  }
  const list = project => Array.isArray(project?.variants) ? project.variants.filter(v => obj(v) && str(v.id)) : [];
  function find(project, ref) {
    if (ref == null || ref === "") return null;
    if (obj(ref)) ref = ref.id;
    const arr = project?.variants;
    if (!Array.isArray(arr) || !arr.length) return null;
    let byName = null;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!obj(v) || !str(v.id)) continue;
      if (v.id === ref) return v;
      if (!byName && sameName(v.name, ref)) byName = v;
    }
    return byName;
  }
  // The variant an output uses. undefined: the active one; null or "": the base design.
  function current(project, requested) {
    if (project?.variantApplied !== undefined) return null; // already resolved by apply()
    if (requested === undefined) return find(project, project?.activeVariant);
    if (requested === null || requested === "") return null;
    const v = find(project, requested);
    if (!v) throw Error("There is no assembly variant called " + (obj(requested) ? requested.name || requested.id : requested) + ". Variants: " +
      (list(project).map(x => x.name).join(", ") || "none") + ".");
    return v;
  }

  // ------------------------------------------------------------ parts
  // Every part instance grouped by key (link or id), in document order.
  function groups(project) {
    const out = new Map();
    for (const doc of project.documents || []) for (const item of doc.items || []) {
      if (item.kind !== "part") continue;
      const k = keyOf(item);
      let g = out.get(k);
      if (!g) { g = {key: k, items: []}; out.set(k, g); }
      g.items.push({doc, item});
    }
    return out;
  }
  const truthy = v => /^(1|y|yes|true|t|x|on)$/i.test(clean(v));
  const falsy = v => /^(0|n|no|false|f|off|none)$/i.test(clean(v));
  // Base not-fitted state. WaffleBOM holds the full rules (parameter spellings, comment marks).
  function baseDnp(item, def) {
    const B = globalThis.WaffleBOM;
    if (B?.isDnp) return B.isDnp(item, def);
    if (item?.dnp === false) return false;
    if (item?.dnp === true || item?.doNotPopulate === true || item?.populate === false || item?.fitted === false) return true;
    const PP = globalThis.Waffle?.partParameters;
    let params;
    if (PP?.parameters) params = PP.parameters(item, def);
    else {
      params = Object.create(null);
      for (const src of [def?.parameters, item?.parameters]) if (obj(src)) for (const [k, v] of Object.entries(src)) {
        if (typeof v !== "object") params[clean(k).toUpperCase().replace(/[_\s]+/g, " ")] = clean(v);
      }
    }
    for (const k of ["DNP", "DNI", "DNF", "DO NOT POPULATE", "NOT FITTED", "NO POP"]) if (k in params && (truthy(params[k]) || params[k] === "")) return true;
    for (const k of ["FITTED", "POPULATE", "STUFF"]) if (k in params && falsy(params[k])) return true;
    return /^(dnp|dni|dnf)$/i.test(clean(item?.value));
  }
  let cachedFieldKeys = null, cachedFieldEntries = [];
  const paramsOf = (...sources) => {
    const values = new Map(), PP = globalThis.Waffle?.partParameters;
    const normKey = PP?.paramKey || (k => clean(k).toUpperCase().replace(/[_\s]+/g, " "));
    const fk = PP?.FIELD_KEYS;
    if (fk !== cachedFieldKeys) { cachedFieldKeys = fk; cachedFieldEntries = fk ? Object.entries(fk) : []; }
    for (const s of sources) if (obj(s)) for (const [k, v] of Object.entries(s)) {
      const normalized = normKey(k);
      const field = cachedFieldEntries.find(([, re]) => re.test(normalized))?.[0];
      const key = field ? "field:" + field : "parameter:" + clean(k).toLowerCase();
      if (v === null) values.delete(key);
      else if (typeof v !== "object") values.set(key, [k, String(v)]);
    }
    return Object.fromEntries(values.values());
  };
  function entryOf(variant, key) {
    const e = variant?.parts && own(variant.parts, key) ? variant.parts[key] : null;
    return obj(e) ? e : null;
  }
  function fittedBy(entry, base) {
    if (!entry) return base;
    if (entry.fitted === false) return false;
    if (entry.alternate) return true;
    return typeof entry.fitted === "boolean" ? entry.fitted : base;
  }
  // Applied views carry the complete parameters for these placements. A PCB
  // placement still references its physical footprint, even for another fitted part.
  function appliedParameters(project, defs) {
    const v = project.variantApplied && find(project, project.variantApplied.id);
    if (!v) return null;
    const {parameters, fallbackParameters} = globalThis.Waffle.partParameters;
    return (item, def, fallback) => {
      const e = entryOf(v, keyOf(item)), alt = e?.fitted === false ? null : e?.alternate;
      if (!alt && !e?.params) return fallbackParameters(parameters(item, def), fallback);
      if (!fallback || (alt?.def && defs.has(alt.def))) return parameters(item);
      // A parameter-only edit still inherits fields from its linked schematic.
      // Replay explicit removals after the merge so a cleared field stays clear.
      return parameters({parameters: paramsOf(fallback, item.parameters, alt?.params, e?.params)});
    };
  }

  function appliedDescription(project, defs) {
    const v = project?.variantApplied && find(project, project.variantApplied.id);
    if (!v) return null;
    const {parameters, clean} = globalThis.Waffle.partParameters;
    return (item, params) => {
      const e = entryOf(v, keyOf(item));
      const alternate = e?.fitted !== false && e?.alternate?.def && defs.get(e.alternate.def);
      if (!alternate) return undefined;
      return (params ?? parameters(item)).DESCRIPTION || clean(alternate.description);
    };
  }

  // ------------------------------------------------------------ resolve
  function overrideState(project, defs, item, baseDef, entry, alt) {
    const ad = alt?.def ? lookupDef(project, defs, alt.def) : null;
    const switched = !!(ad && ad.id !== item.def);
    const srcDef = baseDef || lookupDef(project, defs, item.def);
    const params = paramsOf((switched ? ad : srcDef)?.parameters, switched ? null : item.parameters, alt?.params, entry?.params);
    let value = item.value;
    if (switched && alt.value == null) value = String(ad.value ?? ad.name ?? item.value ?? "");
    if (alt?.value != null) value = alt.value;
    return {ad, switched, defId: switched ? ad.id : item.def, value, params};
  }
  function resolve(project, variant) {
    const v = current(project, variant), defs = new Map((project.library || []).map(d => [d.id, d])), out = {};
    for (const g of groups(project).values()) {
      const first = g.items.find(x => x.doc.kind === "schematic") || g.items[0], item = first.item, def = defs.get(item.def);
      const baseFitted = !g.items.some(x => baseDnp(x.item, defs.get(x.item.def)));
      const e = entryOf(v, g.key), fitted = fittedBy(e, baseFitted);
      const alt = fitted && e?.alternate ? e.alternate : null;
      const ov = overrideState(project, defs, item, def, e, alt);
      out[g.key] = {key: g.key, ref: String(item.ref ?? ""), fitted, baseFitted, def: ov.defId, value: String(ov.value ?? ""), params: ov.params,
        alternate: !!alt, overridden: !!e, items: g.items.map(x => ({docId: x.doc.id, id: x.item.id, kind: x.doc.kind}))};
    }
    return out;
  }
  function apply(project, variant) {
    const v = current(project, variant), defs = new Map((project.library || []).map(d => [d.id, d]));
    const copy = {...project, documents: (project.documents || []).map(d => ({...d, items: d.items.map(i => i.kind === "part" ? {...i, ...(obj(i.parameters) ? {parameters: {...i.parameters}} : {})} : i)}))};
    delete copy.activeVariant;
    copy.variantApplied = v ? {id: v.id, name: v.name} : null;
    if (!v) return copy;
    for (const doc of copy.documents) for (const item of doc.items) {
      if (item.kind !== "part") continue;
      const e = entryOf(v, keyOf(item));
      if (!e) continue;
      const explicit = e.fitted === false || !!e.alternate || typeof e.fitted === "boolean";
      const fitted = fittedBy(e, true);
      if (explicit) item.dnp = !fitted;
      const alt = fitted ? e.alternate : null;
      if (alt || e.params) {
        const ov = overrideState(project, defs, item, null, e, alt);
        item.parameters = ov.params;
        // Variants never change copper: board footprints keep their library part (and pads);
        // the schematic part takes the alternate's symbol.
        if (ov.switched && doc.kind !== "pcb" && ov.ad.symbol) item.def = ov.ad.id;
        if (ov.switched && alt.value == null || alt?.value != null) item.value = ov.value;
      }
    }
    return copy;
  }
  function forOutput(project, variant) {
    if (!project || project.variantApplied !== undefined) return project;
    const v = current(project, variant);
    if (!v && project.activeVariant == null) return project;
    return apply(project, v ? v.id : null);
  }
  function includer(project, variant) {
    const r = resolve(project, variant);
    return item => r[keyOf(item)]?.fitted !== false;
  }
  function activeOrApplied(project, variant) {
    if (!project) return null;
    if (project.variantApplied !== undefined) {
      return project.variantApplied ? find(project, project.variantApplied.id) : null;
    }
    return current(project, variant);
  }
  function lookupDef(project, defs, id) {
    if (!id) return null;
    if (defs?.get) return defs.get(id) || null;
    return (project?.library || []).find(d => d.id === id) || null;
  }
  // Stable O(1) key for canvas / 2D cache invalidation when active variant or its overrides change.
  function signature(project, variant) {
    if (!project || project.variantApplied !== undefined) return "";
    const v = current(project, variant);
    if (!v) return "";
    return v.id + ":" + metaForVariant(v).rev;
  }
  // Single-lookup, WeakMap-cached live preview projection for canvas rendering: returns {item, def}
  // reflecting alternate value, parameters, and (on schematic, never PCB) alternate symbol def.
  function displayPair(project, doc, item, defs, fallbackDef, variant) {
    if (!item || item.kind !== "part" || !project || project.variantApplied !== undefined) return {item, def: fallbackDef};
    const v = current(project, variant);
    if (!v) return {item, def: fallbackDef};
    const e = entryOf(v, keyOf(item)), alt = e && fittedBy(e, true) ? e.alternate : null;
    if (!e || (!alt && !e.params)) return {item, def: fallbackDef};
    const baseDef = fallbackDef !== undefined ? fallbackDef : lookupDef(project, defs, item.def);
    const isPcb = doc?.kind === "pcb", m = metaForVariant(v), cacheMap = isPcb ? m.pairsPcb : m.pairsSch;
    const hit = cacheMap.get(item);
    if (hit && hit.entry === e && hit.alt === alt && hit.params === e.params && hit.itemDef === item.def
      && hit.itemValue === item.value && hit.itemParams === item.parameters && hit.baseDef === baseDef && hit.defs === defs) {
      return hit.pair;
    }
    const ov = overrideState(project, defs, item, baseDef, e, alt);
    const view = Object.create(item);
    view.value = ov.value;
    view.parameters = ov.params;
    const outDef = (!isPcb && ov.ad && ov.ad.symbol) ? ov.ad : baseDef;
    if (ov.switched && !isPcb && ov.ad.symbol) view.def = ov.ad.id;
    const pair = {item: view, def: outDef};
    cacheMap.set(item, {entry: e, alt, params: e.params, itemDef: item.def, itemValue: item.value, itemParams: item.parameters, baseDef, defs, pair});
    return pair;
  }
  // Non-mutating live preview projection for a placed part under the active (or requested) variant:
  // reflects alternate value, parameters, and (on schematic, never PCB) alternate symbol def.
  function displayItem(project, doc, item, defsOrVariant, maybeVariant) {
    const defs = defsOrVariant && typeof defsOrVariant.get === "function" ? defsOrVariant : null;
    return displayPair(project, doc, item, defs, undefined, defs ? maybeVariant : defsOrVariant).item;
  }
  // Non-mutating alternate symbol definition for schematic canvas preview (PCB always keeps base copper/pads).
  const displayDef = (project, doc, item, defs, fallbackDef, variant) =>
    doc?.kind === "pcb" ? fallbackDef : displayPair(project, doc, item, defs, fallbackDef, variant).def;
  // Alternate library definition for 3D / STEP model & height swap (works on both live and applied projects).
  function modelDef(project, item, defs, variant) {
    if (!item || item.kind !== "part" || !project) return null;
    const v = activeOrApplied(project, variant);
    if (!v) return null;
    const e = entryOf(v, keyOf(item));
    if (!e || e.fitted === false || !e.alternate?.def) return null;
    const ad = lookupDef(project, defs, e.alternate.def);
    return ad && ad.id !== item.def ? ad : null;
  }
  // Stable key for 3D mesh cache invalidation when active variant swaps alternate 3D models or heights.
  function modelSignature(project, doc, variant) {
    const v = activeOrApplied(project, variant);
    if (!v) return "";
    const parts = [];
    for (const i of doc?.items || []) {
      if (i.kind !== "part") continue;
      const k = keyOf(i), e = entryOf(v, k);
      if (!e || e.fitted === false) continue;
      if (e.alternate?.def || e.alternate?.value != null || e.alternate?.params || e.params) {
        parts.push(k + "=" + (e.alternate?.def || "") + "|" + (e.alternate?.value ?? "") + "|" +
          JSON.stringify(e.alternate?.params || null) + "|" + JSON.stringify(e.params || null));
      }
    }
    return v.id + ":" + parts.join(";");
  }
  // Rows that differ between two variants (null for the base design).
  function compare(project, a, b) {
    const ra = resolve(project, a ?? null), rb = resolve(project, b ?? null), out = [];
    for (const k of Object.keys(ra)) {
      const x = ra[k], y = rb[k], fields = [];
      if (!y) continue;
      if (x.fitted !== y.fitted) fields.push("fitted");
      if (x.fitted && y.fitted) {
        if (x.def !== y.def) fields.push("def");
        if (x.value !== y.value) fields.push("value");
        if (JSON.stringify(sorted(x.params)) !== JSON.stringify(sorted(y.params))) fields.push("params");
      }
      if (fields.length) out.push({key: k, ref: x.ref, fields, a: pickState(x), b: pickState(y)});
    }
    return out.sort((p, q) => natural(p.ref, q.ref));
  }
  const sorted = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
  const pickState = r => ({fitted: r.fitted, def: r.def, value: r.value, params: r.params});
  const natural = (a, b) => String(a).localeCompare(String(b), "en", {numeric: true, sensitivity: "base"});

  // ------------------------------------------------------------ physical parts (manager rows)
  // One row per designator: the keys of its schematic units and board footprint.
  function rows(project) {
    const defs = new Map((project.library || []).map(d => [d.id, d])), byRef = new Map(), out = [];
    for (const g of groups(project).values()) {
      const placed = g.items.find(x => x.doc.kind === "pcb")?.item, onBoard = !!placed;
      const first = g.items.find(x => x.doc.kind === "schematic") || g.items[0], item = first.item, def = defs.get(item.def);
      const ref = clean(item.ref);
      if (/^#/.test(ref) || def?.power === true || def?.virtual === true || item.virtual === true || item.excludeFromBOM === true || def?.excludeFromBOM === true) continue;
      const pins = def?.symbol?.pins || [];
      const footprint = clean(onBoard ? Waffle.resolveFootprint(defs.get(placed.def), placed)?.name : def?.footprintName || Waffle.resolveFootprint(def, item)?.name || item.parameters?.Footprint);
      if (!onBoard && !footprint) continue; // power ports, graphics and symbol-only parts
      if (!onBoard && pins.length && pins.every(p => p.electrical === 7)) continue;
      const id = ref && !ref.includes("?") ? ref.toUpperCase() : "#" + g.key;
      let row = byRef.get(id);
      if (!row) {
        row = {id, ref: ref || "?", keys: [], comment: clean(item.value), footprint, def: item.def, prefix: def?.prefix || ref.replace(/\d.*$/, "")};
        byRef.set(id, row); out.push(row);
      }
      row.keys.push(g.key);
      if (!row.footprint) row.footprint = footprint;
    }
    return out.sort((a, b) => natural(a.ref, b.ref));
  }

  // ------------------------------------------------------------ editing (in place)
  function uniqueName(project, base, except) {
    let name = clean(base).slice(0, LIMIT.name) || "Variant", n = 1;
    const taken = x => list(project).some(v => v.id !== except && sameName(v.name, x));
    while (taken(name)) name = (clean(base).slice(0, LIMIT.name - 4) || "Variant") + " " + (++n);
    return name;
  }
  function create(project, {name, description, from} = {}) {
    if (list(project).length >= LIMIT.variants) throw Error("At most " + LIMIT.variants + " variants are supported.");
    const src = from != null ? find(project, from) : null;
    const v = {id: newId(), name: uniqueName(project, name || (src ? src.name + " copy" : "Variant " + (list(project).length + 1))), parts: src ? JSON.parse(JSON.stringify(src.parts || {})) : {}};
    const d = description ?? src?.description;
    if (d) v.description = String(d).slice(0, LIMIT.description);
    if (!Array.isArray(project.variants)) project.variants = [];
    project.variants.push(v);
    bumpVariant(v);
    return v;
  }
  const duplicate = (project, id, name) => {
    const src = find(project, id) || fail(id);
    return create(project, {name: name || src.name + " copy", from: src.id});
  };
  function fail(id) { throw Error("There is no assembly variant called " + id + "."); }
  function rename(project, id, {name, description} = {}) {
    const v = find(project, id) || fail(id);
    if (name != null) {
      const n = clean(name);
      if (!n) throw Error("Give the variant a name.");
      if (n.length > LIMIT.name) throw Error("Variant names are at most " + LIMIT.name + " characters.");
      if (list(project).some(x => x !== v && sameName(x.name, n))) throw Error("There is already a variant called " + n + ".");
      v.name = n;
    }
    if (description != null) { const d = String(description).trim().slice(0, LIMIT.description); if (d) v.description = d; else delete v.description; }
    bumpVariant(v);
    return v;
  }
  function remove(project, id) {
    const v = find(project, id);
    if (!v) return false;
    project.variants = project.variants.filter(x => x !== v);
    if (project.activeVariant === v.id) delete project.activeVariant;
    if (!project.variants.length) delete project.variants;
    bumpVariant(v);
    return true;
  }
  function setActive(project, id) {
    if (id == null || id === "") { delete project.activeVariant; return null; }
    const v = find(project, id) || fail(id);
    project.activeVariant = v.id;
    bumpVariant(v);
    return v;
  }
  // change: {fitted:true|false} | {alternate:{def,value,params}|null} | {params:{...}|null} | {reset:true}
  // variant null edits the base design (fitted only: the parts' DNP flag).
  // touched (optional): a list that receives what the call changed, as the undo journal's hints.
  function setParts(project, variant, keys, change, touched) {
    keys = [...new Set(keys)];
    if (variant == null || variant === "") {
      if (typeof change.fitted !== "boolean" && !change.reset) throw Error("The base design only has fitted and not fitted.");
      const want = new Set(keys);
      let n = 0;
      for (const doc of project.documents) {
        const items = [];
        for (const item of doc.items) {
          if (item.kind !== "part" || !want.has(keyOf(item))) continue;
          if (change.reset) delete item.dnp; else item.dnp = !change.fitted;
          items.push(item); n++;
        }
        if (items.length) touched?.push({doc, items});
      }
      return n;
    }
    touched?.push(FIELDS);
    const v = find(project, variant) || fail(variant);
    if (!obj(v.parts)) v.parts = {};
    let base = null;
    const baseFitted = k => {
      if (!base) {
        const defs = new Map((project.library || []).map(d => [d.id, d]));
        base = new Map([...groups(project).values()].map(g => [g.key, !g.items.some(x => baseDnp(x.item, defs.get(x.item.def)))]));
      }
      return base.get(k) !== false;
    };
    for (const k of keys) {
      const e = {...(entryOf(v, k) || {})};
      if (change.reset) { delete v.parts[k]; continue; }
      if (own(change, "fitted")) {
        if (change.fitted === false) { e.fitted = false; delete e.alternate; }
        else if (change.fitted === true) { delete e.alternate; e.fitted = true; }
        else delete e.fitted;
      }
      if (own(change, "alternate")) {
        const a = change.alternate;
        if (a && (a.def || a.value != null && a.value !== "" || a.params && Object.keys(a.params).length)) {
          // Fields a newer Waffle wrote on the alternate stay (forward compatibility).
          const alt = Object.fromEntries(Object.entries(obj(e.alternate) ? e.alternate : {}).filter(([k]) => !["def", "value", "params"].includes(k)));
          if (a.def) alt.def = String(a.def);
          if (a.value != null && a.value !== "") alt.value = String(a.value);
          if (a.params && Object.keys(a.params).length) alt.params = {...a.params};
          e.alternate = alt; delete e.fitted;
        } else delete e.alternate;
      }
      if (own(change, "params")) {
        if (change.params && Object.keys(change.params).length) e.params = {...change.params}; else delete e.params;
      }
      if (e.fitted === true && !e.alternate) {
        // fitted:true only matters where the base design says not fitted.
        if (baseFitted(k)) delete e.fitted;
      }
      if (Object.keys(e).length) v.parts[k] = e; else delete v.parts[k];
    }
    checkEntryList(v, !!(project.atriumCompat?.newer || project.atriumCompat?.readOnly));
    bumpVariant(v);
    return keys.length;
  }
  function checkEntryList(v, lenient) { for (const [k, e] of Object.entries(v.parts || {})) checkEntry(e, v.name + " part " + k, lenient); }
  // "Name = value" lines; "-Name" removes a parameter.
  function parseParams(text) {
    const out = {};
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (/^-/.test(line)) { const k = line.slice(1).trim(); if (k) out[k] = null; continue; }
      const i = line.indexOf("=");
      if (i <= 0) throw Error("Write each parameter as Name = value (or -Name to remove it): " + line);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  }
  const formatParams = p => Object.entries(p || {}).map(([k, v]) => v === null ? "-" + k : k + " = " + v).join("\n");

  // ------------------------------------------------------------ canvas overlay
  // Not-fitted parts of one document as world boxes, drawn faded with a hairline cross.
  function notFittedBoxes(project, doc, variant, filter) {
    const r = resolve(project, variant), A = globalThis.Waffle, defs = new Map((project.library || []).map(d => [d.id, d])), out = [];
    if (!A) return out;
    for (const item of doc.items || []) {
      if (item.kind !== "part" || r[keyOf(item)]?.fitted !== false) continue;
      if (filter && !filter(item)) continue;
      let b = null;
      try { b = A.bounds(A.itemPoints(item, defs.get(item.def), doc.kind)); } catch { b = null; }
      if (b) {
        if (b[2] - b[0] < 1e-6) b = [b[0] - .5, b[1], b[2] + .5, b[3]];
        if (b[3] - b[1] < 1e-6) b = [b[0], b[1] - .5, b[2], b[3] + .5];
        out.push(b);
      }
    }
    return out;
  }
  // A not-fitted part is information, not a fault (Altium greys it): the part fades toward the
  // canvas under a veil of the canvas's own colour, and a hairline cross in the canvas's neutral ink
  // (black on a light canvas, white on a dark one, at low alpha) runs corner to corner. The colours
  // come from the canvas palettes (the board colour of View Configuration, the schematic paper), so
  // the face follows every theme. The cross stays one screen pixel wide at every zoom.
  const NOT_FITTED = Object.freeze({veil: .3, cross: .45, width: 1.25});
  function canvasInk(kind) {
    const pcb = kind === "pcb", hex = String((pcb ? globalThis.WafflePCBAppearance?.system?.board : globalThis.WaffleSchAppearance?.paper) || (pcb ? "#000000" : "#fffcf8"));
    const m = /^#([0-9a-f]{6})$/i.exec(hex), n = m ? parseInt(m[1], 16) : 0;
    const light = .2126 * (n >> 16 & 255) + .7152 * (n >> 8 & 255) + .0722 * (n & 255) > 140;
    return {veil: hex, cross: light ? "#000000" : "#ffffff"};
  }
  function paint(ctx, boxes, scale, kind) {
    if (!boxes.length) return;
    const ink = canvasInk(kind), px = 1 / (scale > 0 ? scale : 1);
    ctx.save();
    ctx.setLineDash?.([]);
    for (const b of boxes) {
      ctx.globalAlpha = NOT_FITTED.veil; ctx.fillStyle = ink.veil;
      ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      ctx.globalAlpha = NOT_FITTED.cross; ctx.strokeStyle = ink.cross;
      ctx.lineWidth = NOT_FITTED.width * px; ctx.lineCap = "butt";
      ctx.beginPath(); ctx.moveTo(b[0], b[1]); ctx.lineTo(b[2], b[3]); ctx.moveTo(b[2], b[1]); ctx.lineTo(b[0], b[3]); ctx.stroke();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------ UI
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function btn(text, fn, cls) {
    const b = el("button", text, cls); b.type = "button";
    b.classList.add("ui-button"); b.dataset.size = "lg";
    if (cls === "primary" || cls === "danger") b.dataset.variant = cls;
    b.onclick = fn;
    return b;
  }
  let host = null, switcher = null, switchSig = "";
  // Where every variant edit but one writes: these two fields of the project (the base design's fitted flags are on the parts).
  const FIELDS = Object.freeze({fields: ["variants", "activeVariant"]});

  function contextFrom(ctx) {
    const live = () => ctx?.currentProject?.() || host?.project?.() || ctx?.project;
    // touched: what the edit changes, for the undo journal; the variant list and the active variant unless said.
    const edit = (fn, touched = [FIELDS]) => { if (typeof ctx?.edit === "function") ctx.edit(fn, undefined, touched); else if (host?.edit) host.edit(fn, undefined, touched); else fn(); };
    return {live, edit, info: m => (ctx?.info || host?.info)?.(m)};
  }
  function activate(c, id) {
    (globalThis.WaffleRevisions?.allow || (f => f()))(() => c.edit(() => setActive(c.live(), id))); // viewing a variant is not a design edit
    const v = find(c.live(), id);
    c.info("Active variant: " + (v ? v.name : "base design (no variations)"));
    syncSwitcher(true);
    host?.invalidate?.();
  }

  // ---- Variant Management dialog
  function open(ctx) {
    if (!hasDOM()) throw Error("The variant manager needs a window.");
    document.querySelector("dialog.variants-dialog[open]")?.close();
    const c = contextFrom(ctx);
    const d = el("dialog", null, "ui-dialog ui-split-dialog variants-dialog");
    d.setAttribute("aria-labelledby", "variants-heading");

    const head = el("header", null, "ui-split-head"), headMain = el("div", null, "ui-split-head-main");
    const heading = el("h2", "Variant Management", "ui-dialog-title"); heading.id = "variants-heading";
    const activeBadge = el("span", "Active: Base design", "ui-badge"); activeBadge.dataset.tone = "accent";
    headMain.append(heading, activeBadge);
    const closeX = btn("", () => d.close(), "ui-close"); closeX.setAttribute("aria-label", "Close Variant Management");
    head.append(headMain, closeX);

    const state = {
      tab: "assembly",
      selectedId: list(c.live())[0]?.id ?? null, // null = Base design
      selRows: new Set(),
      anchorRow: -1,
      query: "",
      modOnly: false,
      compareA: "@base",
      compareB: list(c.live())[0]?.id ?? "",
      diffOnly: false,
      panel: null,
    };

    const tabs = el("div", null, "ui-tabs");
    tabs.dataset.strip = ""; tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Variant Management views");
    const asmCount = el("span", "1", "ui-count");
    const tabAsm = el("button", null, "ui-tab"); tabAsm.type = "button"; tabAsm.setAttribute("role", "tab");
    tabAsm.append("Assembly ", asmCount);
    const tabCmp = el("button", "Compare", "ui-tab"); tabCmp.type = "button"; tabCmp.setAttribute("role", "tab");
    tabs.append(tabAsm, tabCmp);
    function switchTab(next) {
      if (next === state.tab) return;
      state.tab = next; state.panel = null; panel.hidden = true; panel.replaceChildren();
      paint_();
    }
    tabAsm.onclick = () => switchTab("assembly");
    tabCmp.onclick = () => switchTab("compare");
    tabs.onkeydown = e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? "assembly" : e.key === "End" ? "compare" : (state.tab === "assembly" ? "compare" : "assembly");
      switchTab(next);
      (next === "assembly" ? tabAsm : tabCmp).focus();
    };

    // Tab 1: Assembly Master-Detail (.ui-split-manager)
    const split = el("div", null, "ui-split-manager");
    const side = el("div", null, "ui-manager-side");
    const sideList = el("div", null, "ui-list ui-manager-side-list");
    sideList.setAttribute("role", "listbox"); sideList.setAttribute("aria-label", "Assembly variants");
    const sideFoot = el("div", null, "ui-manager-side-foot");
    const newInput = el("input", null, "ui-field");
    newInput.placeholder = "New variant name…"; newInput.setAttribute("aria-label", "New variant name");
    const createNew = () => {
      const name = newInput.value.trim();
      run(p => {
        const v = create(p, name ? {name} : {});
        state.selectedId = v.id; state.selRows.clear(); state.tab = "assembly";
        if (!state.compareB) state.compareB = v.id;
        newInput.value = "";
        return "Added " + v.name + ".";
      });
    };
    newInput.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); createNew(); } };
    const newBtn = btn("New", createNew);
    sideFoot.append(newInput, newBtn);
    side.append(sideList, sideFoot);

    const main = el("div", null, "ui-manager-main");
    const mainBar = el("div", null, "ui-manager-bar");
    const mainBarLeft = el("div", null, "vr-bar-left");
    const mainBarRight = el("div", null, "vr-bar-right");
    const detailTitle = el("span", "Base design", "vr-title");
    const detailActive = el("span", "Active", "ui-badge"); detailActive.dataset.tone = "accent";
    const detailMeta = el("span", "", "ui-split-meta");
    mainBarLeft.append(detailTitle, detailActive, detailMeta);

    const search = el("input", null, "ui-field");
    search.type = "search"; search.placeholder = "Filter designators…"; search.setAttribute("aria-label", "Filter designators");
    const searchWrap = globalThis.WaffleUI?.searchField ? WaffleUI.searchField(search, {cls: "vr-search"}) : search;
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "parts", project: () => c.live(), onReady: () => paint_(), onAccept: () => { state.query = search.value; paint_(); }});
    const modChip = el("button", "Modified 0", "ui-chip"); modChip.type = "button"; modChip.setAttribute("aria-pressed", "false");
    modChip.onclick = () => { state.modOnly = !state.modOnly; state.selRows.clear(); paint_(); };
    const makeActiveBtn = btn("Make active", () => { activate(c, state.selectedId); paint_(); });
    const actionsBtn = btn("Actions", null);
    actionsBtn.classList.add("action-menu-button");
    globalThis.WaffleNavCommon?.actionMenu?.(actionsBtn, () => {
      const p = c.live(), v = state.selectedId ? find(p, state.selectedId) : null;
      if (!v) return [];
      const isAct = p.activeVariant === v.id;
      return [
        {label: isAct ? "Active variant" : "Make active", enabled: !isAct, run: () => { activate(c, v.id); paint_(); }},
        {label: "Duplicate", run: () => run(pr => { const copy = duplicate(pr, v.id); state.selectedId = copy.id; state.selRows.clear(); return "Duplicated as " + copy.name + "."; })},
        {label: "Rename…", run: () => showPanel("rename")},
        {label: "Delete", danger: true, run: () => showPanel("delete")},
      ];
    });
    mainBarRight.append(searchWrap, modChip, makeActiveBtn, actionsBtn);
    mainBar.append(mainBarLeft, mainBarRight);

    const panel = el("div", null, "variants-panel"); panel.hidden = true;
    const tableWrap = el("div", null, "ui-manager-table-wrap");
    main.append(mainBar, panel, tableWrap);
    split.append(side, main);

    // Tab 2: Compare pane
    const cmpPane = el("div", null, "vr-compare-pane"); cmpPane.hidden = true;
    const cmpBar = el("div", null, "ui-manager-bar");
    const cmpControls = el("div", null, "vr-cmp-bar");
    const cmpA = el("select", null, "ui-field"), cmpB = el("select", null, "ui-field");
    cmpA.setAttribute("aria-label", "Compare variant"); cmpB.setAttribute("aria-label", "With variant");
    const diffOnly = el("input", null, "ui-checkbox"); diffOnly.type = "checkbox";
    const diffLbl = el("label", null, "ui-checkbox-row"); diffLbl.append(diffOnly, el("span", "Differences only"));
    const cmpCountBadge = el("span", "0 differences", "ui-badge");
    cmpControls.append(el("span", "Compare", "vr-lbl"), cmpA, el("span", "with", "vr-lbl"), cmpB, diffLbl);
    cmpBar.append(cmpControls, cmpCountBadge);
    const cmpTableWrap = el("div", null, "ui-manager-table-wrap");
    cmpPane.append(cmpBar, cmpTableWrap);

    // Footer
    const selInfo = el("span", "Select rows to edit", "vr-lbl");
    const aFit = btn("Fitted", () => bulk({fitted: true}, "fitted"));
    const aNot = btn("Not fitted", () => bulk({fitted: false}, "not fitted"));
    const aAlt = btn("Alternate…", () => showPanel("alternate"));
    const aPar = btn("Parameters…", () => showPanel("params"));
    const aReset = btn("Reset", () => bulk({reset: true}, "reset to base design"));
    aFit.title = "Fitted (F)"; aNot.title = "Not fitted (N)"; aAlt.title = "Alternate part or comment (A)"; aPar.title = "Parameter overrides (P)"; aReset.title = "Reset to base design (Delete)";
    const bulkBox = el("div", null, "vr-bulk"); bulkBox.append(selInfo, aFit, aNot, aAlt, aPar, aReset);
    const status = el("span", "", "vr-status"); status.setAttribute("role", "status");
    const foot = el("footer", null, "ui-split-foot");
    const footStart = el("div", null, "ui-split-foot-start"); footStart.append(bulkBox, status);
    const footEnd = el("div", null, "work-actions ui-split-foot-end");
    footEnd.append(btn("Done", () => d.close(), "primary"));
    foot.append(footStart, footEnd);

    d.append(head, tabs, split, cmpPane, foot);

    let model = {rows: [], variants: [], resolvedBase: {}, resolvedById: new Map(), shown: []};
    function run(fn, after) {
      status.textContent = "";
      if (globalThis.WaffleRevisions?.locked?.(c.live())) { status.textContent = WaffleRevisions.message(c.live()); return false; }
      let msg = "";
      const touched = [];
      try { c.edit(() => { msg = fn(c.live(), touched) || ""; }, () => touched.length ? touched : [FIELDS]); } catch (e) { status.textContent = e.message || String(e); return false; }
      status.textContent = msg; paint_(); host?.invalidate?.(); syncSwitcher(true);
      after?.();
      return true;
    }
    function selectedRowObjs() {
      return model.shown.filter(r => state.selRows.has(r.id));
    }
    function bulk(change, what) {
      const picked = selectedRowObjs();
      if (!picked.length) { status.textContent = "Select component rows first."; return; }
      if (!state.selectedId && typeof change.fitted !== "boolean" && !change.reset) {
        status.textContent = "The base design only supports Fitted and Not fitted."; return;
      }
      const keys = picked.flatMap(r => r.keys);
      run((p, touched) => { setParts(p, state.selectedId || null, keys, change, touched); return "Set " + picked.length + " part" + (picked.length === 1 ? "" : "s") + " " + what + "."; });
    }
    function showPanel(kind) {
      state.panel = kind; panel.replaceChildren(); panel.hidden = false;
      const close = () => { state.panel = null; panel.hidden = true; panel.replaceChildren(); };
      panel.onkeydown = e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
      const cancel = btn("Cancel", close);
      const field = (label, control, hint) => { const l = el("label", null, "variants-field"); l.append(el("span", label), control); if (hint) l.append(el("small", hint)); return l; };
      const v = state.selectedId ? find(c.live(), state.selectedId) : null;
      if (kind === "rename" || kind === "delete") {
        if (!v) { close(); return; }
        if (kind === "delete") {
          const go = btn("Delete " + v.name, () => {
            close();
            run(p => { remove(p, v.id); state.selectedId = list(p)[0]?.id ?? null; state.selRows.clear(); return "Deleted " + v.name + "."; });
          }, "danger");
          const box = el("div", null, "variants-confirm");
          box.append(el("span", "Delete variant “" + v.name + "” and its " + Object.keys(v.parts || {}).length + " part override(s)? Undo restores it."), cancel, go);
          panel.append(box); go.focus(); return;
        }
        const name = el("input", null, "ui-field"); name.value = v.name; name.maxLength = LIMIT.name;
        const desc = el("textarea", null, "ui-field"); desc.value = v.description || ""; desc.rows = 2; desc.maxLength = LIMIT.description;
        const ok = btn("Save", () => { if (run(p => { rename(p, v.id, {name: name.value, description: desc.value}); return "Renamed to " + clean(name.value) + "."; })) close(); }, "primary");
        name.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); ok.click(); } };
        panel.append(el("strong", "Rename variant"), field("Name", name), field("Description", desc), el("div", null, "variants-panel-actions"));
        panel.lastChild.append(cancel, ok); name.focus(); name.select(); return;
      }
      const picked = selectedRowObjs();
      if (!v || !picked.length) { close(); status.textContent = !v ? "Select an assembly variant first." : "Select component rows first."; return; }
      const firstEntry = entryOf(v, picked[0].keys[0]) || {};
      const apply_ = btn("Apply to " + picked.length + " part" + (picked.length === 1 ? "" : "s"), null, "primary");
      if (kind === "alternate") {
        const lib = el("select", null, "ui-field"), value = el("input", null, "ui-field"), params = el("textarea", null, "ui-field");
        params.spellcheck = false;
        const defs = (c.live().library || []).filter(x => x.symbol || x.footprint);
        const prefix = picked[0].prefix;
        lib.add(new Option("Keep library part", ""));
        const near = el("optgroup"), rest = el("optgroup"); near.label = "Same prefix (" + (prefix || "?") + ")"; rest.label = "Library";
        for (const x of defs.sort((a, b) => natural(a.name, b.name))) (x.prefix && x.prefix === prefix ? near : rest).append(new Option(x.name + (x.description ? " — " + clean(x.description).slice(0, 50) : ""), x.id));
        if (near.childElementCount) lib.append(near);
        if (rest.childElementCount) lib.append(rest);
        lib.value = firstEntry.alternate?.def || "";
        value.value = firstEntry.alternate?.value || ""; value.placeholder = "Comment, e.g. 4.7k"; params.rows = 3;
        params.value = formatParams(firstEntry.alternate?.params); params.placeholder = "Manufacturer Part Number = RC0603FR-074K7L";
        apply_.onclick = () => {
          let p;
          try { p = parseParams(params.value); } catch (e) { status.textContent = e.message; return; }
          const alt = {def: lib.value || undefined, value: value.value.trim() || undefined, params: p};
          if (!alt.def && !alt.value && !Object.keys(p).length) { status.textContent = "Choose a library part, comment, or parameters."; return; }
          const keys = picked.flatMap(r => r.keys);
          if (run(pr => { setParts(pr, v.id, keys, {alternate: alt}); return "Set alternate on " + picked.length + " part" + (picked.length === 1 ? "" : "s") + "."; })) close();
        };
        panel.append(el("strong", "Alternate part"), field("Library part", lib), field("Comment", value), field("Parameters", params, "One per line: Name = value. -Name removes a parameter."));
        lib.focus();
      } else {
        const params = el("textarea", null, "ui-field"); params.rows = 4; params.spellcheck = false; params.value = formatParams(firstEntry.params);
        params.placeholder = "Value = 4.7k\nTolerance = 1%\n-Supplier";
        apply_.onclick = () => {
          let p;
          try { p = parseParams(params.value); } catch (e) { status.textContent = e.message; return; }
          const keys = picked.flatMap(r => r.keys);
          if (run(pr => { setParts(pr, v.id, keys, {params: p}); return "Updated parameter overrides on " + picked.length + " part" + (picked.length === 1 ? "" : "s") + "."; })) close();
        };
        panel.append(el("strong", "Parameter overrides"), field("Parameters", params, "One per line: Name = value. -Name removes a parameter. Empty clears overrides."));
        params.focus();
      }
      const pActs = el("div", null, "variants-panel-actions"); pActs.append(cancel, apply_); panel.append(pActs);
    }

    function stateNode(resolved, variant, key) {
      const box = el("span", null, "vr-state");
      if (!resolved) { box.append(el("span", "—", "vr-muted")); return box; }
      if (!resolved.fitted) {
        const b = el("span", "Not fitted", "ui-badge"); b.dataset.tone = "warning"; box.append(b);
      } else if (resolved.alternate) {
        const b = el("span", "Alternate · " + (resolved.value || "part"), "ui-badge"); b.dataset.tone = "info"; box.append(b);
      } else if (variant && resolved.overridden && resolved.fitted !== resolved.baseFitted) {
        const b = el("span", "Fitted (override)", "ui-badge"); b.dataset.tone = "success"; box.append(b);
      } else {
        box.append(el("span", variant ? "Fitted (base)" : "Fitted", "vr-muted"));
      }
      if (variant) {
        const entry = entryOf(variant, key);
        if (entry?.params && Object.keys(entry.params).length) {
          const pb = el("span", "+P", "ui-badge"); pb.dataset.tone = "accent";
          pb.title = "Parameters: " + formatParams(entry.params).replace(/\n/g, "; ");
          box.append(pb);
        }
      }
      return box;
    }

    function rebuild() {
      const p = c.live();
      model.variants = list(p);
      if (state.selectedId && !find(p, state.selectedId)) state.selectedId = model.variants[0]?.id ?? null;
      model.rows = rows(p);
      model.resolvedBase = resolve(p, null);
      model.resolvedById = new Map();
      for (const v of model.variants) model.resolvedById.set(v.id, resolve(p, v.id));
    }

    function variantStats(v) {
      const res = v ? model.resolvedById.get(v.id) : model.resolvedBase;
      let dnp = 0, alt = 0, mods = 0;
      for (const r of model.rows) {
        const st = res[r.keys[0]];
        if (!st) continue;
        if (!st.fitted) dnp++;
        if (st.alternate) alt++;
        if (v && st.overridden) mods++;
      }
      return {dnp, alt, mods};
    }

    function paintSelection() {
      const n = state.selRows.size, isBase = !state.selectedId;
      selInfo.textContent = n ? n + " selected" : "Select rows";
      for (const b of [aFit, aNot, aReset]) b.disabled = !n;
      aAlt.hidden = aPar.hidden = isBase;
      aAlt.disabled = aPar.disabled = !n || isBase;
      for (const tr of tableWrap.querySelectorAll("tbody tr[data-id]")) {
        const on = state.selRows.has(tr.dataset.id);
        tr.setAttribute("aria-selected", String(on));
        const cb = tr.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = on;
      }
      const allCb = tableWrap.querySelector('thead input[type="checkbox"]');
      if (allCb) {
        allCb.checked = model.shown.length > 0 && model.shown.every(r => state.selRows.has(r.id));
        allCb.indeterminate = n > 0 && !allCb.checked;
      }
    }

    const emptyState = (wrap, title, text) => {
      const emp = el("div", null, "ui-empty"); emp.dataset.centred = "";
      emp.append(el("p", title, "ui-empty-title"), el("p", text));
      wrap.append(emp);
    };
    function paint_(skipRebuild = false) {
      if (!skipRebuild || !model.rows.length) rebuild();
      const p = c.live(), active = find(p, p.activeVariant);
      activeBadge.textContent = "Active: " + (active ? active.name : "Base design");
      asmCount.textContent = String(1 + model.variants.length);
      tabAsm.setAttribute("aria-selected", String(state.tab === "assembly"));
      tabAsm.tabIndex = state.tab === "assembly" ? 0 : -1;
      tabCmp.setAttribute("aria-selected", String(state.tab === "compare"));
      tabCmp.tabIndex = state.tab === "compare" ? 0 : -1;

      split.hidden = state.tab !== "assembly";
      cmpPane.hidden = state.tab !== "compare";
      bulkBox.hidden = state.tab !== "assembly" || !model.rows.length;

      if (state.tab === "compare") { paintCompare(); return; }

      // Sidebar list: Base design + separator + assembly variants
      const hadSideFocus = sideList.contains(document.activeElement);
      sideList.replaceChildren();
      const sideIds = [null, ...model.variants.map(v => v.id)];
      const baseBtn = el("button", null, "ui-row vr-row"); baseBtn.type = "button";
      baseBtn.setAttribute("role", "option"); baseBtn.setAttribute("aria-selected", String(state.selectedId === null));
      baseBtn.tabIndex = state.selectedId === null ? 0 : -1;
      baseBtn.onclick = () => { state.selectedId = null; state.modOnly = false; state.selRows.clear(); paint_(); };
      baseBtn.append(el("span", "Base design", "vr-row-name"));
      if (!active) { const ab = el("span", "Active", "ui-badge"); ab.dataset.tone = "accent"; baseBtn.append(ab); }
      baseBtn.append(el("span", String(model.rows.length), "ui-row-meta"));
      sideList.append(baseBtn);

      if (model.variants.length) sideList.append(el("div", null, "ui-manager-side-sep"));
      for (const v of model.variants) {
        const st = variantStats(v);
        const b = el("button", null, "ui-row vr-row"); b.type = "button";
        b.setAttribute("role", "option"); b.setAttribute("aria-selected", String(state.selectedId === v.id));
        b.tabIndex = state.selectedId === v.id ? 0 : -1;
        b.onclick = () => { state.selectedId = v.id; state.selRows.clear(); paint_(); };
        b.append(el("span", v.name, "vr-row-name"));
        if (active?.id === v.id) { const ab = el("span", "Active", "ui-badge"); ab.dataset.tone = "accent"; b.append(ab); }
        b.append(el("span", String(st.mods), "ui-row-meta"));
        sideList.append(b);
      }
      sideList.onkeydown = e => {
        const step = {ArrowDown: 1, ArrowUp: -1}[e.key];
        const edge = e.key === "Home" ? 0 : e.key === "End" ? sideIds.length - 1 : -1;
        if (!step && edge < 0) return;
        e.preventDefault();
        const idx = sideIds.indexOf(state.selectedId);
        const next = edge >= 0 ? edge : Math.max(0, Math.min(sideIds.length - 1, idx + step));
        state.selectedId = sideIds[next];
        if (state.selectedId === null) state.modOnly = false;
        state.selRows.clear();
        paint_();
        sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});
      };
      if (hadSideFocus) sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});

      // Right detail bar
      const curVar = state.selectedId ? find(p, state.selectedId) : null;
      const isCurActive = curVar ? active?.id === curVar.id : !active;
      const st = variantStats(curVar);
      detailTitle.textContent = curVar ? curVar.name : "Base design";
      detailActive.hidden = !isCurActive;
      detailMeta.textContent = curVar
        ? [st.dnp ? st.dnp + " DNP" : "", st.alt ? st.alt + " alt" : ""].filter(Boolean).join(" · ") || "Matches base"
        : (model.rows.length - st.dnp) + " fitted" + (st.dnp ? " · " + st.dnp + " DNP" : "");
      modChip.hidden = !curVar;
      modChip.textContent = "Modified " + st.mods;
      modChip.setAttribute("aria-pressed", String(state.modOnly));
      makeActiveBtn.hidden = !!curVar || isCurActive;
      actionsBtn.hidden = !curVar;

      // Table
      const res = curVar ? model.resolvedById.get(curVar.id) : model.resolvedBase;
      const rawQ = state.query.trim(), q = rawQ.toLowerCase();
      const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, p, null, {domain: "parts"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      model.shown = model.rows.filter(r => {
        if (rawQ && (useQuery ? !qf.matchesPart(r.ref) : (!r.ref.toLowerCase().includes(q) && !r.comment.toLowerCase().includes(q) && !r.footprint.toLowerCase().includes(q)))) return false;
        if (curVar && state.modOnly && !res[r.keys[0]]?.overridden) return false;
        return true;
      });
      for (const id of [...state.selRows]) if (!model.shown.some(r => r.id === id)) state.selRows.delete(id);

      tableWrap.replaceChildren();
      if (!model.rows.length) {
        emptyState(tableWrap, "No physical components yet", "Place parts with footprints to manage assembly variants.");
        paintSelection();
        return;
      }
      if (!model.shown.length) {
        emptyState(tableWrap, "No matching components", state.modOnly ? "This variant currently matches the base design." : "Try clearing the filter.");
        paintSelection();
        return;
      }
      const tbl = el("table", null, "ui-table vr-table"); tbl.dataset.flush = "";
      const thead = el("thead"), htr = el("tr");
      const thCb = el("th"); thCb.style.width = "36px";
      const allCb = el("input", null, "ui-checkbox"); allCb.type = "checkbox"; allCb.setAttribute("aria-label", "Select all components");
      allCb.onchange = () => {
        if (allCb.checked) for (const r of model.shown) state.selRows.add(r.id);
        else state.selRows.clear();
        paintSelection();
      };
      thCb.append(allCb);
      htr.append(thCb, el("th", "Designator"), el("th", "Base value"), el("th", "Footprint"), el("th", "Variant state"));
      thead.append(htr); tbl.append(thead);

      const tbody = el("tbody");
      model.shown.forEach((row, idx) => {
        const rState = res[row.keys[0]];
        const tr = el("tr"); tr.dataset.id = row.id;
        const cbTd = el("td");
        const cb = el("input", null, "ui-checkbox"); cb.type = "checkbox"; cb.setAttribute("aria-label", "Select " + row.ref);
        cb.onclick = e => e.stopPropagation();
        cb.onchange = () => {
          if (cb.checked) state.selRows.add(row.id); else state.selRows.delete(row.id);
          state.anchorRow = idx;
          paintSelection();
        };
        cbTd.append(cb);
        tr.onclick = e => {
          if (e.target.closest("input,button")) return;
          if (e.shiftKey && state.anchorRow >= 0) {
            const lo = Math.min(state.anchorRow, idx), hi = Math.max(state.anchorRow, idx);
            for (let k = lo; k <= hi; k++) state.selRows.add(model.shown[k].id);
          } else if (e.metaKey || e.ctrlKey) {
            if (state.selRows.has(row.id)) state.selRows.delete(row.id); else state.selRows.add(row.id);
          } else {
            state.selRows.clear(); state.selRows.add(row.id);
          }
          state.anchorRow = idx;
          paintSelection();
        };
        tr.ondblclick = () => {
          state.selRows.clear(); state.selRows.add(row.id);
          bulk({fitted: rState?.fitted === false}, rState?.fitted === false ? "fitted" : "not fitted");
        };
        const refTd = el("td", null, "vr-mono"); refTd.append(el("strong", row.ref));
        const stTd = el("td"); stTd.append(stateNode(rState, curVar, row.keys[0]));
        tr.append(cbTd, refTd, el("td", row.comment || "—"), el("td", row.footprint || "—", "vr-mono vr-muted"), stTd);
        tbody.append(tr);
      });
      tbl.append(tbody); tableWrap.append(tbl);
      paintSelection();
    }

    function paintCompare() {
      const p = c.live();
      const fillSel = (sel, val) => {
        sel.replaceChildren(new Option("Base design", "@base"), ...model.variants.map(v => new Option(v.name, v.id)));
        sel.value = [...sel.options].some(o => o.value === val) ? val : sel.options[0]?.value || "@base";
      };
      fillSel(cmpA, state.compareA);
      fillSel(cmpB, state.compareB || model.variants[0]?.id || "@base");
      state.compareA = cmpA.value; state.compareB = cmpB.value;
      diffOnly.checked = state.diffOnly;
      cmpTableWrap.replaceChildren();
      if (!model.variants.length) {
        cmpCountBadge.textContent = "0 variants"; delete cmpCountBadge.dataset.tone;
        emptyState(cmpTableWrap, "Create a variant to compare", "Add an assembly variant on the Assembly tab, then compare fitted parts, alternates, and parameter overrides side by side.");
        return;
      }
      const idOf = v => v === "@base" ? null : v;
      const diffs = state.compareA !== state.compareB ? compare(p, idOf(state.compareA), idOf(state.compareB)) : [];
      const diffSet = new Set(diffs.map(x => x.key));
      cmpCountBadge.textContent = diffs.length + " difference" + (diffs.length === 1 ? "" : "s");
      if (diffs.length) cmpCountBadge.dataset.tone = "warning"; else delete cmpCountBadge.dataset.tone;

      const vA = idOf(state.compareA) ? find(p, state.compareA) : null;
      const vB = idOf(state.compareB) ? find(p, state.compareB) : null;
      const resA = vA ? model.resolvedById.get(vA.id) : model.resolvedBase;
      const resB = vB ? model.resolvedById.get(vB.id) : model.resolvedBase;
      const rowsShown = model.rows.filter(r => !state.diffOnly || r.keys.some(k => diffSet.has(k)));
      if (!rowsShown.length) {
        emptyState(cmpTableWrap, "No differences found", "Both selected configurations have identical part states.");
        return;
      }
      const tbl = el("table", null, "ui-table vr-table"); tbl.dataset.flush = "";
      const thead = el("thead"), htr = el("tr");
      for (const h of ["Designator", "Base value", vA ? vA.name : "Base design", vB ? vB.name : "Base design"]) htr.append(el("th", h));
      thead.append(htr); tbl.append(thead);
      const tbody = el("tbody");
      for (const row of rowsShown) {
        const tr = el("tr");
        if (row.keys.some(k => diffSet.has(k))) tr.dataset.diff = "true";
        const refTd = el("td", null, "vr-mono"); refTd.append(el("strong", row.ref));
        const tdA = el("td"); tdA.append(stateNode(resA[row.keys[0]], vA, row.keys[0]));
        const tdB = el("td"); tdB.append(stateNode(resB[row.keys[0]], vB, row.keys[0]));
        tr.append(refTd, el("td", row.comment || "—"), tdA, tdB);
        tbody.append(tr);
      }
      tbl.append(tbody); cmpTableWrap.append(tbl);
    }

    let searchTimer = 0;
    search.oninput = () => {
      state.query = search.value;
      clearTimeout(searchTimer);
      if (globalThis.WaffleQueryFilter?.looksLikeQuery?.(state.query)) searchTimer = setTimeout(() => paint_(true), 90);
      else paint_(true);
    };
    cmpA.onchange = () => { state.compareA = cmpA.value; paintCompare(); };
    cmpB.onchange = () => { state.compareB = cmpB.value; paintCompare(); };
    diffOnly.onchange = () => { state.diffOnly = diffOnly.checked; paintCompare(); };
    d.addEventListener("keydown", e => {
      if (e.target.closest("input,textarea,select,button")) return;
      if (state.tab !== "assembly" || !state.selRows.size) return;
      const k = e.key.toLowerCase();
      if (k === "f") { e.preventDefault(); bulk({fitted: true}, "fitted"); }
      else if (k === "n") { e.preventDefault(); bulk({fitted: false}, "not fitted"); }
      else if (k === "a") { e.preventDefault(); showPanel("alternate"); }
      else if (k === "p") { e.preventDefault(); showPanel("params"); }
      else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); bulk({reset: true}, "reset to base design"); }
    });
    d.oncancel = e => { if (state.panel) { e.preventDefault(); panel.hidden = true; panel.replaceChildren(); state.panel = null; } };
    d.onclose = () => { clearTimeout(searchTimer); disposeQF?.(); d.remove(); };
    document.body.append(d);
    globalThis.WaffleShell.adoptDialog(d, {title: heading, body: split, actions: footEnd, order: "provided", defaultAction: false});
    d.showModal();
    paint_();
    return d;
  }

  // ---- Status bar switcher
  function syncSwitcher(force) {
    if (!switcher || !host) return;
    const p = host.project?.();
    const vs = list(p), sig = vs.map(v => v.id + "\u0001" + v.name).join("\u0002") + "|" + (p?.activeVariant || "");
    if (!force && sig === switchSig) return;
    switchSig = sig;
    const {root, select:s} = switcher;
    root.hidden = !vs.length;
    if (!vs.length) { s.replaceChildren(); return; }
    s.replaceChildren(new Option("Base design", ""), ...vs.map(v => new Option(v.name, v.id)));
    const sep = new Option("──────────", "@sep"); sep.disabled = true;
    s.append(sep, new Option("Manage variants…", "@manage"));
    const active = find(p, p?.activeVariant);
    s.value = active ? active.id : "";
    switcher.root.classList.toggle("has-variant", !!active);
    switcher.root.title = active ? "Active assembly variant: " + active.name + (active.description ? " — " + active.description : "") + ". Not-fitted parts are crossed out; outputs use this variant." :
      "Assembly variant: the base design. Choose a variant to see and output it.";
  }
  function installSwitcher() {
    const bar = document.querySelector("footer.statusbar");
    if (!bar || bar.querySelector(".variant-switch")) return;
    const root = el("label", null, "variant-switch"); root.dataset.sbItem = "variant";
    const select = el("select", null, "status-action"); select.setAttribute("aria-label", "Active assembly variant");
    const arrow = globalThis.WaffleNavCommon?.icon?.("chevron");
    if (arrow) arrow.classList.add("status-chevron");
    root.append(el("span", "Variant", "variant-switch-label"), select);
    if (arrow) root.append(arrow);
    const anchor = bar.querySelector(".hv-status") || bar.querySelector(".status-sep-project") || bar.querySelector("#doc-kind");
    if (anchor) anchor.after(root); else bar.append(root);
    switcher = {root, select};
    select.onchange = () => {
      const v = select.value;
      if (v === "@manage") { syncSwitcher(true); open({}); return; }
      if (v === "@sep") return;
      activate(contextFrom({}), v || null);
    };
    syncSwitcher(true);
  }
  // No variants: only base do-not-populate parts are drawn not fitted. A part can be one only with a
  // fitted-state field, a parameter whose name could mark it, or a value that could; when no part of
  // the project has any of these, notFittedBoxes() returns nothing, so the overlay skips it.
  const DNP_KEY = /dn|pop|fit|stuff|variant|assembl|status/i, DNP_VALUE = /dn[pif]|pop|fit|stuff|place|mount/i;
  const maybeParams = o => { if (obj(o)) for (const k in o) if (DNP_KEY.test(k)) return true; return false; };
  function mayBeDnp(project, defs) {
    const byDef = new Map();
    for (const doc of project.documents || []) for (const i of doc.items || []) {
      if (i.kind !== "part") continue;
      if (i.dnp !== undefined || i.doNotPopulate !== undefined || i.populate !== undefined || i.fitted !== undefined || maybeParams(i.parameters)) return true;
      if (i.value != null && DNP_VALUE.test(String(i.value))) return true;
      let d = byDef.get(i.def);
      if (d === undefined) { const def = defs?.get?.(i.def) ?? (project.library || []).find(x => x.id === i.def); byDef.set(i.def, d = maybeParams(def?.parameters)); }
      if (d) return true;
    }
    return false;
  }
  function install(h) {
    host = h;
    h.registerAction?.("variants", () => { try { open({}); } catch (e) { h.info?.(e.message); } });
    globalThis.WaffleNavCommon?.menuItem?.("project", "variants", "Variants…", {after: "compare"});
    if (hasDOM()) installSwitcher();
    h.on?.("change", () => syncSwitcher(false));
    let cache = {project: null, key: "", boxes: []};
    h.addRenderer?.(doc => {
      syncSwitcher(false);
      const p = h.project?.();
      if (!p || !doc) return null;
      const key = h.revision?.() + "|" + doc.id + "|" + (p.activeVariant || "");
      if (cache.project !== p || cache.key !== key) {
        let boxes = [];
        try { boxes = list(p).length || mayBeDnp(p, h.defs?.()) ? notFittedBoxes(p, doc) : []; } catch { boxes = []; }
        cache = {project: p, key, boxes};
      }
      const boxes = cache.boxes;
      if (!boxes.length) return null;
      return {overlay: (ctx, v) => paint(ctx, boxes, v.scale, doc.kind)};
    });
  }
  globalThis.WaffleNavCommon?.ready?.(install);

  return Object.freeze({validate, list, find, current, resolve, apply, forOutput, appliedParameters, appliedDescription, includer,
    signature, displayPair, displayItem, displayDef, modelDef, modelSignature, compare, rows, keyOf, baseDnp,
    create, duplicate, rename, remove, setActive, setParts, parseParams, formatParams, notFittedBoxes, paint, open, LIMIT});
})();
