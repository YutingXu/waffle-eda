"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// The 3D body of a placed part and how high it stands: for the scene (step-export.js), the Height rule and the exchanges.
//
//   WafflePartBody.heights(project, doc, defs, {variant, live}) -> part => {height, reason, sides}
//
// The height is that of the top of the part's 3D body above the board face it stands on, as Altium measures it: a STEP model
// by its shape as placed, an extruded body by its stored height. A part without a body has its component height (its own, its
// symbol's or footprint's, or a Height parameter). An estimate from the package name is not a height here.
globalThis.WafflePartBody = (() => {
  function parseLength(v) {
    const mm = typeof v === "number" ? v : globalThis.Waffle?.units?.parse?.(v, "mm");
    return mm > 0 && mm < 1000 ? mm : null;
  }
  const HEIGHT_KEYS = ["HEIGHT", "COMPONENT HEIGHT", "BODY HEIGHT", "MAX HEIGHT", "3D HEIGHT", "PACKAGE HEIGHT"];
  // The placed model (including its height) belongs to the original package.
  // Keep variant values and parameters when switching to an alternate body, which lies as the part's own would.
  function modelPart(project, doc, item, defs, variant) {
    const variants = globalThis.WaffleVariants;
    const altDef = globalThis.Waffle.pcbMirror.inPlaceOf(variants?.modelDef(project, item, defs, variant), defs.get(item.def), defs, item.layer === "Bottom");
    const display = variants?.displayItem(project, doc, item, defs, variant) || item;
    return {altDef, item: altDef && item.model3d ? Object.create(globalThis.WafflePackedBoard.plain(display), {model3d: {value: null}}) : display};
  }
  // The 3D body a placed part shows: its own body records before its footprint's, and only without any the model it names.
  // A variant's alternate brings all of its own. {def, fp, item (as shown), altDef, altFp, mDef (the definition shown),
  // records, owners: whose bodyModels hold the records' STEP files, first to last, m3: that model, as placed, defM3}; null
  // without a footprint.
  function bodySource(project, doc, i, defs, variant) {
    const W = globalThis.Waffle, footprint = def => W?.resolveFootprint ? W.resolveFootprint(def, i) : def?.footprint;
    const def = globalThis.WafflePCBAppearance?.readDefinition(defs, i.def, doc, i) ?? defs.get(i.def), fp = footprint(def);
    if (!fp) return null;
    const {altDef, item} = modelPart(project, doc, i, defs, variant), altFp = altDef ? footprint(altDef) : null, own = !altDef && !!i.bodies3d?.length;
    const ownM3 = (d, f) => (!d?.footprint || f === d.footprint ? d?.model3d : null) || f?.model3d || null;
    const records = altDef ? altFp?.bodies3d : own ? i.bodies3d : fp.bodies3d, defM3 = altDef ? ownM3(altDef, altFp) : ownM3(def, fp);
    const mDef = altDef || def;
    const fpOwned = own && i.bodies3d.some(b => b.type === "step") && i.bodies3d.every(b => b.type !== "step" || b.footprintModel === true);
    return {def, fp, item, altDef, altFp, mDef, records: records?.length ? records : null, own,
      owners: altDef ? [altFp] : own ? (fpOwned ? [fp] : [doc, fp]) : [fp], defM3, m3: records?.length ? null : W.pcbMirror.modelOn(item, mDef, defM3, defs)};
  }
  // Normalized iterable list of resolved 3D model entries for a bodySource (0 or 1 today; multi-model ready for PR #941).
  function resolvedModels(source) {
    if (!source) return [];
    if (Array.isArray(source.models3d) && source.models3d.length) return source.models3d.filter(Boolean);
    return source.m3 ? [source.m3] : [];
  }
  // The STEP file a body record names, in its owners' catalogues ([Map id -> asset]): {asset, at: which of them}, or null.
  // An entry that shares a file (assetId) which is not there gives {named}, the entry.
  // idOrBody may be a modelId string or a body record ({modelId, footprintModel}); footprintModel resolves against the
  // footprint catalogue only (last owner when [doc, fp]) so doc.bodyModels cannot shadow Format-2 native footprint assets.
  function bodyAsset(files, idOrBody) {
    const id = typeof idOrBody === "string" ? idOrBody : idOrBody?.modelId;
    const fpOnly = typeof idOrBody === "object" && idOrBody?.footprintModel === true && files.length > 1;
    let named = null;
    for (let at = fpOnly ? files.length - 1 : 0; at < files.length; at++) {
      const assets = files[at], a = assets.get(id), asset = a?.assetId ? assets.get(a.assetId) : a;
      if (asset) return {asset, at};
      named = a || named;
    }
    return named && {named};
  }
  // owner -> its catalogue, made once for each owner.
  function catalogues() {
    const made = new Map();
    return owner => { if (!made.has(owner)) made.set(owner, new Map((owner?.bodyModels || []).map(a => [a.id, a]))); return made.get(owner); };
  }
  // The STEP text of a part's model: inline, in project.blobs (format 1.4), or via WaffleLibraryStore.
  const modelText = (project, m3) => [m3?.stepText, project?.blobs?.[m3?.sha256]?.stepText, globalThis.WaffleLibraryStore?.stepTextOf?.(project, m3)].find(t => typeof t === "string") ?? null;
  // A STEP model is read at its own size, whatever scale the footprint gives it.
  const isScaled = m3 => m3.scale != null && [].concat(m3.scale).some(s => Math.abs(+s - 1) > 1e-9);
  // The stored object that holds a part's model as the scene reads it: its text, or the packed bytes of a file that is not UTF-8.
  function fileHolder(project, {m3, item, defM3}) {
    const text = modelText(project, m3), holds = m => m && (text != null ? m.stepText === text : m.zlib && m.zlib === m3.zlib);
    return [project?.blobs?.[m3.sha256], item.model3d, defM3, m3].find(holds);
  }
  function paramHeight(item, def) {
    const fp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, item) : def?.footprint;
    for (const v of [item.height, item.model3d?.height, def?.height, fp?.height]) { const h = parseLength(v); if (h) return h; }
    for (const table of [item.parameters, def?.parameters, fp?.parameters]) {
      if (!table || typeof table !== "object") continue;
      for (const [k, v] of Object.entries(table)) if (HEIGHT_KEYS.includes(String(k).toUpperCase().replace(/[_\s]+/g, " ").trim())) { const h = parseLength(v); if (h) return h; }
    }
    return null;
  }

  // Whether nothing stands where a part is: it is left out of the bill of materials, or a net tie, and has no body, no model and
  // no height (a fiducial, a test point). shown: its bodySource.
  function isEmpty(part, shown) {
    const def = shown.mDef, item = shown.item || part, kind = String(item.componentKind ?? def?.componentKind ?? "");
    if (!shown.fp || shown.records || shown.m3 || paramHeight(item, def)) return false;
    return globalThis.Waffle.partParameters.notInBOM(item, def) || /^(3|net ?tie)$/i.test(kind) || globalThis.WaffleNetTies.isTieDef(def);
  }

  // ---------------------------------------------------------------- height
  const UNREAD = "3D model missing or not readable", PARTLY = "STEP model only partly read", LATER = "3D model not measured yet", NONE = "no 3D body or height";
  // Why the scene lacks a body (its `missing`), beside UNREAD: a record of another kind or without an outline, or no body at all.
  const UNDRAWN = "a 3D body that Waffle cannot draw", NO_BODY = "no 3D body", SCALED = "3D model with a scale, measured at its own size";
  // Whether a reading of a STEP file lacks something: every note but the one on approximated faces tells of a face that is
  // missing or drawn flat, an edge drawn straight, or a solid that is not there.
  const partlyRead = r => (r?.notes?.length || 0) > (r?.stats?.approximated ? 1 : 0);
  // The extents of STEP files, read once: digest of the content -> {box, partly}, box null when it cannot be read. The digest
  // is kept with the object that holds the content, so that neither outlives its project here.
  const extents = new Map(), digests = new WeakMap();
  function digestOf(content, holder) {
    let d = digests.get(holder);
    if (d?.content !== content) digests.set(holder, d = {content, key: globalThis.WaffleGeometry.textDigest(content) + ":" + content.length});
    return d.key;
  }
  const measured = r => ({box: r?.parts?.length && r.bbox ? [...r.bbox] : null, partly: partlyRead(r)});
  // holder: a catalogue's asset or a part's model, {zlib or stepText} or a reference to a file ({model}, part-models.js).
  function extent(holder, live) {
    if (!holder.zlib && !holder.stepText) {
      const shape = globalThis.WafflePartModels?.shape(holder);
      return shape || !live ? measured(shape) : null;
    }
    const key = digestOf(holder.zlib || holder.stepText, holder);
    if (!extents.has(key)) {
      if (live) return null;
      let r = null;
      try { const t = holder.stepText || globalThis.WaffleImportFormats?.stepText(holder); r = t ? globalThis.WaffleSTEP.reading(t) : null; } catch { r = null; } // silent: probe. The height tells of a model without an extent.
      if (extents.size >= 512) extents.delete(extents.keys().next().value);
      extents.set(key, measured(r));
    }
    return extents.get(key);
  }
  // part => {height, reason, sides}. sides: the top of what stands on each face, {Top, Bottom}; height: the greatest, or null.
  // reason: why it may be lower than the part is, or is not known; null for a full answer. live: a STEP file that no full check
  // has read yet is not read now, and the body's stored height stands in for it.
  function heights(project, doc, defs, {variant = undefined, live = false} = {}) {
    const A = globalThis.WaffleGeometry.affine3D, files = catalogues();
    const top = ({box}, offset, rotation) => A.bounds(globalThis.WaffleSTEP.eulerPlacement(offset, rotation).matrix, box)[5];
    return part => {
      const s = Object.assign({item: part, records: part.bodies3d, owners: [doc]}, bodySource(project, doc, part, defs, variant)), sides = {};
      let reason = null;
      const stands = (side, z) => { if (Number.isFinite(z)) sides[side] = Math.max(sides[side] ?? 0, z); else reason ??= UNREAD; };
      const read = holder => {
        const e = holder?.zlib || holder?.stepText || holder?.model ? extent(holder, live) : {box: null};
        if (!e?.box) reason = e ? UNREAD : LATER; else if (e.partly) reason ??= PARTLY;
        return e?.box ? e : null;
      };
      const own = part.layer === "Bottom" ? "Bottom" : "Top";
      for (const raw of s.records || []) {
        const b = globalThis.Waffle.pcbMirror.bodyOn(part, raw);
        const e = b.type === "step" ? read(bodyAsset(s.owners.map(files), b)?.asset) : null;
        stands(b.side === "Bottom" ? "Bottom" : "Top", e ? top(e, [0, 0, b.dz], b.rotation) : b.maxZ);
      }
      if (s.m3) {
        const e = read(fileHolder(project, s) || s.m3);
        if (e) stands(own, top(e, s.m3.offset, s.m3.rotation));
        if (isScaled(s.m3)) reason ??= SCALED;
      }
      if (!Object.keys(sides).length) {
        const said = [paramHeight(s.item, s.mDef), s.item.height, s.mDef?.height, (s.altFp || s.fp)?.height].find(Number.isFinite);
        if (said != null) sides[own] = said; else if (!isEmpty(part, s)) reason ??= NONE;
      }
      const all = Object.values(sides);
      return {height: all.length ? Math.max(...all) : null, reason, sides};
    };
  }

  // The Height rule (rules.js) for every placed part: ruleOf(part) -> its rule, least(v) and most(v): the limits with their
  // tolerance. A part whose rule sets no limit it can break is not measured.
  function drc(doc, defs, {ruleOf, least, most, flag, skip, project, live}) {
    const height = heights(project, doc, defs, {live}), missed = new Map();
    for (const part of doc.items) if (part.kind === "part") {
      const r = ruleOf(part), floor = r && least(r.min);
      if (!r || r.max == null && !(floor > 0)) continue;
      const {height: h, reason} = height(part);
      if (reason) missed.set(reason, [...missed.get(reason) || [], part]);
      if (h == null) continue;
      const low = h + 1e-5 < floor;
      if (low || r.max != null && h - 1e-5 > most(r.max)) flag(r, {id: part.id, title: part.ref || "Component", what: "Component height", at: [part.x, part.y], actual: h, required: low ? r.min : r.max, limit: low ? "min" : "max"});
    }
    for (const [reason, parts] of missed) skip("Height is not checked in full", parts, reason);
  }

  return Object.freeze({parseLength, paramHeight, bodySource, resolvedModels, bodyAsset, catalogues, modelText, fileHolder, isEmpty, isScaled, extent, heights, drc, partlyRead, UNREAD, PARTLY, UNDRAWN, NO_BODY, SCALED});
})();
