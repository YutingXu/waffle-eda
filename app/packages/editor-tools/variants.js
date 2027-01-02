"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Assembly variants (Altium Variant Management, KiCad 10 design variants).
//
// Data (saved in the project; validated by Waffle.variants):
//   project.variants = [{id, name, description?, parts: {<key>: <entry>}}]
//   project.activeVariant = <variant id>          // absent: the base design
//   <key>   = part.link (shared by a schematic part and its board footprint), else part.id
//   <entry> = {fitted: false}                     // not fitted in this variant
//           | {fitted: true}                      // fitted even where the base design says DNP
//           | {alternate: {def?, value?, params?}} // fitted with another library part / comment
//           | {params: {Name: "text" | null}}     // parameter overrides (null removes one)
//   An entry may combine alternate and params; fitted:false wins over an alternate.
//   A variant inherits each part's base DNP state unless its entry overrides it.
//
// DOM-free API (outputs, automation, tests):
//   resolve(project, variant?)  -> {<key>: {key, ref, fitted, baseFitted, def, value, params, alternate, overridden, items:[{docId,id,kind}]}}
//   apply(project, variant?)    -> a resolved copy for outputs: activeVariant removed, variantApplied {id,name,channels?}|null,
//                                  each part's dnp, value and parameters set, and schematic parts' def (board
//                                  footprints keep theirs: variants never change copper). Only part objects are copied;
//                                  everything else is shared with the source, so treat the copy as read-only.
//   forOutput(project, variant?) -> the project itself when nothing changes, else apply()'s copy
//   includer(project, variant?) -> (item, def) => fitted?   (STEP / 3D include hook)
//   fitter(project, doc, defs)  -> the same for a board under the active variant; leftOut(...) -> the ids of its parts not fitted
//   variant argument: undefined = the project's active variant; null or "" = the base design;
//   otherwise a variant id or name (case-insensitive). An unknown explicit variant throws.
//
// Output job sets (project.outputJobs): an output's options may carry `variant` with the same
// meaning (id or name; null or "" for the base design; absent for the active variant). Pass it to
// forOutput(project, options.variant) before generating, or to WaffleBOM.collect / report as
// settings.variant. BOM views (project.bomViews) may also store `variant`.
if (!globalThis.Waffle && typeof require === "function") require("../../kernel/model/model.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
globalThis.WaffleVariants = (() => {
  const {LIMIT, sameName, checkEntry, validate, list, find, current} = globalThis.Waffle.variants;
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const newId = () => globalThis.Waffle?.id?.() || "v" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const {clean, paramKey, parameterKeys, purchasingField, keyOf, channelSource, channelEntries, isDnp: baseDnp, notFittedParts} = globalThis.Waffle.partParameters;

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
  // ------------------------------------------------------------ parts
  // Saved variant keys have no namespace. Never silently apply one override
  // to two unrelated parts or partially edit a batch containing such a key.
  function ambiguous(key) {
    throw Error("Assembly variants: " + key + " is both a component link and an unlinked part ID.");
  }
  function checkTargets(project, matches, targets) {
    let ids;
    for (const doc of project.documents) for (const item of doc.items) {
      if (item.kind !== "part" || (!targets && item.link)) continue;
      const key = keyOf(item);
      if (!matches(key)) continue;
      targets?.set(key, item);
      if (!item.link) (ids ??= new Set()).add(key);
    }
    if (ids) for (const doc of project.documents) for (const item of doc.items) {
      if (item.kind === "part" && ids.has(item.link)) ambiguous(item.link);
    }
  }
  function outputVariant(project, requested) {
    const v = current(project, requested);
    if (v?.parts) checkTargets(project, key => own(v.parts, key));
    return v;
  }
  // Every part instance grouped by key (link or id), in document order.
  function groups(project) {
    const out = new Map();
    for (const doc of project.documents || []) for (const item of doc.items || []) {
      if (item.kind !== "part") continue;
      const k = keyOf(item);
      let g = out.get(k);
      if (!g) { g = {key: k, items: []}; out.set(k, g); }
      else if (!!item.link !== !!g.items[0].item.link) ambiguous(k);
      g.items.push({doc, item});
    }
    return out;
  }
  const paramsOf = (...sources) => {
    const values = new Map();
    // Each layer overrides the previous one. Within a layer use saved key
    // order, allowing a blank purchasing field to fall through to an alias.
    for (const source of sources) if (obj(source)) for (const k of parameterKeys(source)) {
      const value = source[k], name = paramKey(k);
      if (!name || (value !== null && typeof value === "object")) continue;
      const field = purchasingField(name), key = field || name, prior = values.get(key);
      if (prior?.source === source && (!field || prior.name === name || prior.value === null || clean(prior.value))) continue;
      values.set(key, {source, name, k, value});
    }
    const entries = [];
    for (const {k, value} of values.values()) if (value !== null) entries.push([k, String(value)]);
    return Object.fromEntries(entries);
  };
  function entryOf(variant, key) {
    const e = variant?.parts && own(variant.parts, key) ? variant.parts[key] : null;
    return obj(e) ? e : null;
  }
  // A repeated sheet's source entry applies unless this instance has its own.
  function partEntry(variant, item) {
    if (!variant) return null;
    const direct = entryOf(variant, keyOf(item));
    if (direct) return direct;
    const source = channelSource(item);
    return source ? entryOf(variant, source) : null;
  }
  function fittedBy(entry, base) {
    if (!entry) return base;
    if (entry.fitted === false) return false;
    if (entry.alternate) return true;
    return typeof entry.fitted === "boolean" ? entry.fitted : base;
  }
  // Applied views carry the complete parameters for these placements. A PCB
  // placement still references its physical footprint, even for another fitted part.
  const overridesParameters = e => e?.params || (e?.fitted !== false && e?.alternate);
  function appliedParameters(project, defs) {
    const v = find(project, project.variantApplied);
    if (!v) return null;
    const {parameters, fallbackParameters} = globalThis.Waffle.partParameters;
    return (item, def, fallback, existing) => {
      const e = partEntry(v, item), alt = e?.fitted === false ? null : e?.alternate;
      if (!overridesParameters(e)) return fallbackParameters(existing || parameters(item, def), fallback);
      if (!fallback || (alt?.def && defs.has(alt.def))) return existing || parameters(item);
      // A parameter-only edit still inherits fields from its linked schematic.
      // Replay explicit removals after the merge so a cleared field stays clear.
      return parameters({parameters: paramsOf(fallback, item.parameters, alt?.params, e?.params)});
    };
  }

  function appliedDescription(project, defs) {
    const v = find(project, project?.variantApplied);
    if (!v) return null;
    const {parameters} = globalThis.Waffle.partParameters;
    return (item, params) => {
      const e = partEntry(v, item);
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
    // Parameter-only edits can mark or clear DNP. The merged parameters already
    // include library defaults, so reading the definition again would undo removals.
    const dnp = entry?.params && entry.fitted == null && !alt ? baseDnp({...globalThis.WafflePackedBoard.plain(item), parameters: params}) : undefined;
    return {ad, switched, defId: switched ? ad.id : item.def, value, params, dnp};
  }
  function resolve(project, variant) {
    const v = current(project, variant), defs = new Map((project.library || []).map(d => [d.id, d])), out = {};
    const dnp = notFittedParts(project, defs), applied = find(project, project.variantApplied);
    let include;
    for (const g of groups(project).values()) {
      const first = g.items.find(x => x.doc.kind === "schematic") || g.items[0], item = first.item, def = defs.get(item.def);
      const baseFitted = !dnp(item);
      const e = partEntry(v, item), alt = e?.fitted !== false && e?.alternate;
      const ov = applied && overridesParameters(partEntry(applied, item))
        ? {defId: item.def, value: item.value, params: item.parameters}
        : overrideState(project, defs, item, def, e, alt);
      const fitted = ov.dnp === undefined ? fittedBy(e, baseFitted) :
        (include ??= includer(project, variant, defs))(item);
      out[g.key] = {key: g.key, ref: String(item.ref ?? ""), fitted, baseFitted, def: ov.defId, value: String(ov.value ?? ""), params: ov.params,
        alternate: !!alt, overridden: !!e, items: g.items.map(x => ({docId: x.doc.id, id: x.item.id, kind: x.doc.kind}))};
    }
    return out;
  }
  // A channel-specific entry is applied to the original schematic part,
  // before any source-wide alternate. Project copies never acquire extra saved fields.
  function apply(project, variant) {
    const v = outputVariant(project, variant), defs = new Map((project.library || []).map(d => [d.id, d]));
    const instances = channelEntries(project, v);
    const variantApplied = v ? {id: v.id, name: v.name} : null;
    function placement(item, doc, e = partEntry(v, item)) {
      const copy = {...globalThis.WafflePackedBoard.plain(item)};
      const fitted = fittedBy(e), alt = fitted ? e.alternate : null;
      if (fitted !== undefined) copy.dnp = !fitted;
      if (alt || e?.params) {
        const ov = overrideState(project, defs, item, null, e, alt);
        copy.parameters = ov.params;
        if (ov.dnp !== undefined) copy.dnp = ov.dnp;
        // Board footprints keep their copper. Only the schematic takes the alternate symbol.
        if (ov.switched && doc.kind !== "pcb" && ov.ad.symbol) copy.def = ov.ad.id;
        if (ov.switched || alt?.value != null) copy.value = ov.value;
      } else if (obj(item.parameters)) copy.parameters = {...item.parameters};
      return copy;
    }
    function copyPart(item, d) {
      if (item.kind !== "part") return item;
      const placed = placement(item, d);
      if (d.kind === "schematic" && instances.has(item.link)) {
        const gates = Object.create(null);
        for (const [link, entry] of instances.get(item.link)) gates[link] = placement(item, d, entry);
        (variantApplied.channels ??= Object.create(null))[item.id] = gates;
      }
      return placed;
    }
    const copy = {...project, documents: project.documents.map(d => ({...d, items: d.items.map(item => copyPart(item, d))}))};
    delete copy.activeVariant;
    copy.variantApplied = variantApplied;
    globalThis.Waffle?.attachProject?.(copy);
    globalThis.WaffleSignals?.attach(copy);
    for (let i = 0; i < project.documents.length; i++) {
      const d = project.documents[i];
      if (d?.kind === "pcb") globalThis.WaffleCopper?.shareCopper?.(copy.documents[i], d, project, copy);
    }
    return copy;
  }
  function forOutput(project, variant) {
    if (!project || project.variantApplied !== undefined) return project;
    const v = current(project, variant);
    if (!v && project.activeVariant == null) return project;
    return apply(project, v ? v.id : null);
  }
  function includer(project, variant, defs = new Map((project.library || []).map(d => [d.id, d]))) {
    const v = outputVariant(project, variant);
    // Merge parameter edits only when no explicit fitted state or alternate wins.
    const excluded = notFittedParts(project, defs, v ? (item, e = partEntry(v, item)) => {
      const fitted = fittedBy(e);
      if (fitted !== undefined) return !fitted;
      if (e?.params) return overrideState(project, defs, item, null, e, null).dnp;
    } : null, v || undefined);
    return item => !excluded(item);
  }
  // (item) => fitted? for the parts of a board under the active variant. project: null for a board on its own.
  const fitter = (project, doc, defs) => includer(project || {documents: [doc], library: [...defs.values()]}, undefined, defs);
  // The ids of the parts of a board that are not fitted.
  function leftOut(project, doc, defs) {
    const fits = fitter(project, doc, defs);
    return doc.items.filter(i => i.kind === "part" && !fits(i)).map(i => i.id);
  }
  function activeOrApplied(project, variant) {
    if (!project) return null;
    if (project.variantApplied !== undefined) {
      return find(project, project.variantApplied);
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
    const e = partEntry(v, item), alt = e && fittedBy(e, true) ? e.alternate : null;
    if (!e || (!alt && !e.params)) return {item, def: fallbackDef};
    const baseDef = fallbackDef !== undefined ? fallbackDef : lookupDef(project, defs, item.def);
    const isPcb = doc?.kind === "pcb", m = metaForVariant(v), cacheMap = isPcb ? m.pairsPcb : m.pairsSch;
    const hit = cacheMap.get(item);
    if (hit && hit.entry === e && hit.alt === alt && hit.params === e.params && hit.itemDef === item.def
      && hit.itemValue === item.value && hit.itemParams === item.parameters && hit.baseDef === baseDef && hit.defs === defs) {
      return hit.pair;
    }
    const ov = overrideState(project, defs, item, baseDef, e, alt);
    const view = Object.create(globalThis.WafflePackedBoard.plain(item));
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
    const e = partEntry(v, item);
    if (!e || e.fitted === false || !e.alternate?.def) return null;
    const ad = lookupDef(project, defs, e.alternate.def);
    return ad && ad.id !== item.def ? ad : null;
  }
  // The definitions the active variant fits in place of the board's own, whether or not the library has them.
  function alternates(project, doc, variant) {
    const v = activeOrApplied(project, variant), ids = new Set();
    if (v) for (const i of doc?.items || []) {
      const e = i.kind === "part" && partEntry(v, i);
      if (e && e.fitted !== false && e.alternate?.def) ids.add(e.alternate.def);
    }
    return ids;
  }
  // Stable key for 3D mesh cache invalidation when active variant swaps alternate 3D models or heights.
  function modelSignature(project, doc, variant) {
    const v = activeOrApplied(project, variant);
    if (!v) return "";
    const parts = [];
    for (const i of doc?.items || []) {
      if (i.kind !== "part") continue;
      const k = keyOf(i), e = partEntry(v, i);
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
  // groups() already joins gates and footprints. A designator can repeat on another board.
  function rows(project) {
    const defs = new Map((project.library || []).map(d => [d.id, d])), byRef = new Map(), out = [];
    const boards = project.documents.filter(d => d.kind === "pcb");
    const scope = boards.length === 1 && Waffle.boardScope(project, boards[0]);
    const sheets = scope && scope !== "*" && globalThis.WaffleHierarchy && Waffle.scopeSheets(project, scope, boards[0]);
    for (const g of groups(project).values()) {
      const board = g.items.find(x => x.doc.kind === "pcb");
      const first = g.items.find(x => x.doc.kind === "schematic") || g.items[0], item = first.item, def = defs.get(item.def);
      const ref = clean(item.ref);
      if (/^#/.test(ref) || def?.power === true || def?.virtual === true || item.virtual === true || item.excludeFromBOM === true || def?.excludeFromBOM === true) continue;
      const pins = def?.symbol?.pins || [];
      const footprint = clean(board ? Waffle.placedFootprint(defs, board.item)?.name : def?.footprintName || Waffle.resolveFootprint(def, item)?.name || item.parameters?.Footprint);
      if (!board && !footprint) continue; // power ports, graphics and symbol-only parts
      if (!board && pins.length && pins.every(p => p.electrical === 7)) continue;
      const row = {id: g.key, keys: [g.key], ref: ref || "?", label: ref || "?", comment: clean(item.value),
        footprint, def: item.def, prefix: def?.prefix || ref.replace(/\d.*$/, "")};
      const key = row.ref.toUpperCase();
      if (!byRef.has(key)) byRef.set(key, []);
      byRef.get(key).push({row, doc: (board || first).doc, item});
    }
    for (const [ref, matches] of byRef) {
      // Legacy single-board projects can have an unlinked symbol and footprint.
      // Only an unambiguous pair can share a row by designator.
      const [a, b] = matches;
      if (matches.length === 2 && !ref.includes("?") &&
          !a.item.link && !b.item.link && a.doc.kind !== b.doc.kind &&
          (scope === "*" || sheets && sheets.has(a.doc.kind === "pcb" ? b.doc.id : a.doc.id))) {
        a.row.keys.push(b.row.id);
        out.push(a.row);
        continue;
      }
      for (const {row, doc} of matches) {
        if (matches.length > 1) row.label += " · " + doc.name;
        out.push(row);
      }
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
  // What a variant chose for the rows of a product (choices, assembly-rows.js) goes with it: to a copy (to), or away (null). touched: as in
  // setParts, for the callers that keep an undo journal.
  function carryChoices(project, from, to, touched) {
    const fields = [];
    for (const [key, row] of Object.entries(project)) if (key.startsWith("assembly.") && obj(row?.choices) && Object.hasOwn(row.choices, from)) {
      const {choices: {[from]: choice, ...rest}, ...bare} = row, choices = to === null ? rest : {...row.choices, [to]: structuredClone(choice)};
      project[key] = Object.keys(choices).length ? {...row, choices} : bare;
      fields.push(key);
    }
    touched?.push(FIELDS, ...(fields.length ? [{fields}] : []));
  }
  function create(project, {name, description, from} = {}, touched) {
    if (list(project).length >= LIMIT.variants) throw Error("At most " + LIMIT.variants + " variants are supported.");
    const src = from != null ? find(project, from) : null;
    const v = {id: newId(), name: uniqueName(project, name || (src ? src.name + " copy" : "Variant " + (list(project).length + 1))), parts: src ? JSON.parse(JSON.stringify(src.parts || {})) : {}};
    const d = description ?? src?.description;
    if (d) v.description = String(d).slice(0, LIMIT.description);
    if (!Array.isArray(project.variants)) project.variants = [];
    project.variants.push(v);
    if (src) carryChoices(project, src.id, v.id, touched); else touched?.push(FIELDS);
    bumpVariant(v);
    return v;
  }
  const duplicate = (project, id, name, touched) => {
    const src = find(project, id) || fail(id);
    return create(project, {name: name || src.name + " copy", from: src.id}, touched);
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
  function remove(project, id, touched) {
    const v = find(project, id);
    if (!v) return false;
    project.variants = project.variants.filter(x => x !== v);
    if (project.activeVariant === v.id) delete project.activeVariant;
    if (!project.variants.length) delete project.variants;
    carryChoices(project, v.id, null, touched);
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
    const targets = new Map();
    for (const key of keys) targets.set(key, null);
    checkTargets(project, k => targets.has(k), targets);
    if (variant == null || variant === "") {
      if (typeof change.fitted !== "boolean" && !change.reset) throw Error("The base design only has fitted and not fitted.");
      let n = 0;
      for (const doc of project.documents) {
        const items = [];
        for (const item of doc.items) {
          if (item.kind !== "part" || !targets.has(keyOf(item))) continue;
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
    let dnp;
    for (const [k, item] of targets) {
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
      if (e.fitted === true && !e.alternate && !e.params) {
        // An explicit fit can override either base DNP or a repeated sheet's variant.
        dnp ??= notFittedParts(project);
        if (!item || (!channelSource(item) && !dnp(item))) delete e.fitted;
      }
      if (Object.keys(e).length) v.parts[k] = e; else delete v.parts[k];
    }
    checkEntryList(v, !!(project.atriumCompat?.newer || project.atriumCompat?.readOnly));
    bumpVariant(v);
    return targets.size;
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
    const A = globalThis.Waffle, defs = new Map((project.library || []).map(d => [d.id, d])), out = [];
    const include = includer(project, variant, defs);
    if (!A) return out;
    for (const item of doc.items || []) {
      if (item.kind !== "part" || include(item)) continue;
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

  // Where every variant edit but one writes: these two fields of the project (the base design's fitted flags are on the parts).
  const FIELDS = Object.freeze({fields: ["variants", "activeVariant"]});
  // No variants: only base do-not-populate parts are drawn not fitted. A part can be one only with a
  // fitted-state field, a parameter whose name could mark it, or a value that could; when no part of
  // the project has any of these, notFittedBoxes() returns nothing, so the overlay skips it.
  const DNP_KEY = /dn|pop|fit|stuff|variant|assembl|assy|status/i, DNP_VALUE = /dn[pif]|pop|fit|stuff|place|mount/i;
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

  const exported = Object.freeze({validate, list, find, current, resolve, apply, forOutput, appliedParameters, appliedDescription, includer, fitter, leftOut,
    signature, displayPair, displayItem, displayDef, modelDef, alternates, modelSignature, compare, rows, keyOf, partEntry, baseDnp,
    create, duplicate, rename, remove, setActive, setParts, parseParams, formatParams, notFittedBoxes, paint, LIMIT,
    // for the dialog and the status bar (variants-ui.js)
    FIELDS, uniqueName, entryOf, natural, mayBeDnp});
  WaffleKernelHost.provide("variants", exported);
  return exported;
})();
