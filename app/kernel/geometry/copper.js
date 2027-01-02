"use strict";
// Stored poured copper (doc.pcbDrawing.pours): ownership, evidence, currency and mutation.
globalThis.WaffleCopper = (() => {
  const CACHE_FIELDS = Object.freeze(["pourSignatures", "pourBoardSignatures", "pourSignatureVersion", "importedPourSignature"]);
  const FIELDS = Object.freeze(["pours", ...CACHE_FIELDS, "sourceHatchSignature"]);
  const NONE = Object.freeze([]), NOTHING_LEFT = Object.freeze({regions: NONE, left: NONE}), EMPTY_OWNERS = Object.freeze(Object.create(null));
  const mark = "wafflePourUnverified", markFormat = "waffle.pour-unverified/1";
  const currentCache = new WeakMap(), keptCurrent = new WeakMap(), boards = new WeakMap(), detachedSubs = new WeakSet(), copperBases = new WeakMap(), basePartMaps = new WeakMap(), places = new WeakMap(), absent = new WeakMap(), kept = new WeakMap();
  let engine = null, prior = () => [];
  const provide = p => { engine = p || null; }, provider = () => engine, savedAs = r => { prior = r; };
  const priorBases = (doc, project, shown) => doc?.kind === "pcb" ? prior(doc, project, shown) : [];
  const put = (o, k, v) => { if (v === undefined) delete o[k]; else o[k] = v; };
  const stableList = (cache, key, out, freeze) => { const last = cache.get(key); if (last?.length === out.length && last.every((r, k) => r === out[k])) return last; if (freeze) Object.freeze(out); cache.set(key, out); return out; };
  const emptyReport = (state, reason, list, imported) => Object.freeze({state, reason, regions: list, source: null, stale: NONE, verified: NONE, unpoured: NONE, imported, owners: EMPTY_OWNERS});
  function inspect(doc, defs, options) {
    if (engine?.inspect) return engine.inspect(doc, defs, options);
    const list = regions(doc), active = (doc?.items || NONE).filter(isPour);
    const art = list.filter(r => r.polygon == null).length, imported = art ? Object.freeze({count: art, fresh: false}) : null;
    if (!list.length && !active.length) return emptyReport("none", null, list, null);
    const isArt = isArtwork(doc); return emptyReport(isArt ? "current" : "unknown", isArt ? null : "provider", list, imported);
  }
  const regionCurrent = (rep, r) => !!rep && !!r && (rep.source ? rep.state === "current" : r.polygon == null || rep.owners?.[r.polygon] === "poured");
  function currentRegions(rep) {
    const list = rep?.regions; if (!Array.isArray(list) || !list.length) return NONE;
    if (rep.state === "current") return list;
    let out = currentCache.get(rep);
    if (!out) currentCache.set(rep, out = list.every(r => regionCurrent(rep, r)) ? list : stableList(keptCurrent, list, list.filter(r => regionCurrent(rep, r)), true));
    return out;
  }
  const isMark = k => k === "pourUnverified" || typeof k === "string" && k.startsWith(mark) && /^wafflePourUnverified(?:[1-9][0-9]*)?$/.test(k);
  const isDerived = k => FIELDS.includes(k) || isMark(k), isCacheKey = k => CACHE_FIELDS.includes(k) || isMark(k), isIds = v => Array.isArray(v) && v.every(id => typeof id === "string" && id) && new Set(v).size === v.length;
  const hasStaticArtwork = drawing => !!drawing && typeof drawing === "object" && !Array.isArray(drawing) &&
    drawing.sourceFill !== true && Array.isArray(drawing.pours) && drawing.pours.some(r => r && r.polygon == null);
  const hasLivePours = drawing => !!drawing && typeof drawing === "object" && !Array.isArray(drawing) &&
    Array.isArray(drawing.pours) && drawing.pours.length > 0 &&
    (drawing.sourceFill === true || drawing.pours.some(r => !r || r.polygon != null));
  const isEmptyAnnotations = annotations => !!annotations && typeof annotations === "object" && !Array.isArray(annotations) && Object.keys(annotations).every(k => annotations[k] === undefined);
  function splitDrawing(drawing) {
    if (!drawing || typeof drawing !== "object" || Array.isArray(drawing))
      return {authored: drawing, kept: {}, staticPours: null, livePours: null, hasDerived: false};
    const sourceFill = drawing.sourceFill === true, dropSourceFill = sourceFill && drawing.sourceHatchSignature === undefined;
    const rawPours = Array.isArray(drawing.pours) ? drawing.pours : null;
    const staticPours = rawPours && !sourceFill ? rawPours.filter(r => r && r.polygon == null) : [];
    const livePours = rawPours ? (sourceFill ? rawPours : rawPours.filter(r => !r || r.polygon != null)) : [];
    /** @type {any} */ let authored = {};
    /** @type {any} */ const kept = {};
    let hasDerived = false;
    for (const k of Object.keys(drawing).sort()) {
      const v = drawing[k];
      if (v === undefined) continue;
      if (isCacheKey(k)) { kept[k] = v; hasDerived = true; continue; }
      if (k === "sourceFill" && dropSourceFill) { kept.sourceFill = true; hasDerived = true; continue; }
      if (k === "pours") {
        if (staticPours.length) authored.pours = staticPours;
        if (livePours.length) hasDerived = true;
        continue;
      }
      authored[k] = v;
    }
    const keys = Object.keys(authored);
    if (!keys.length || ((hasDerived || rawPours !== null) && keys.length === 1 && keys[0] === "annotations" && isEmptyAnnotations(authored.annotations)))
      authored = undefined;
    return {authored, kept, staticPours: staticPours.length ? staticPours : null, livePours: livePours.length ? livePours : null, hasDerived};
  }
  const authoredDrawing = drawing => splitDrawing(drawing).authored;
  function mergeDrawing(existing, incoming) {
    const incObj = !!incoming && typeof incoming === "object" && !Array.isArray(incoming);
    if (incObj && incoming.sourceHatchSignature !== undefined) return incoming;
    const prev = splitDrawing(existing);
    if (!prev.hasDerived) return incoming;
    const kept = {...prev.kept};
    if (incoming == null) {
      if (prev.staticPours || existing?.sourceHatchSignature !== undefined) delete kept.importedPourSignature;
      /** @type {any} */ const out = {annotations: {}, ...kept};
      if (prev.livePours) out.pours = prev.livePours;
      return out;
    }
    if (!incObj) return incoming;
    const incStatic = incoming.sourceFill !== true && Array.isArray(incoming.pours) ? incoming.pours.filter(r => r && r.polygon == null) : [];
    const prevStatic = prev.staticPours || [];
    const staticChanged = prevStatic.length !== incStatic.length || (prevStatic.length > 0 && JSON.stringify(prevStatic) !== JSON.stringify(incStatic));
    const prevAuthFill = existing.sourceHatchSignature !== undefined && existing.sourceFill === true;
    const nextAuthFill = incoming.sourceFill === true;
    if (staticChanged || existing.sourceHatchSignature !== incoming.sourceHatchSignature || prevAuthFill !== nextAuthFill)
      delete kept.importedPourSignature;
    let livePours = prev.livePours;
    if (incStatic.length && kept.sourceFill) {
      delete kept.sourceFill;
      livePours = livePours ? livePours.filter(r => r && r.polygon != null) : null;
      if (livePours && !livePours.length) livePours = null;
    }
    /** @type {any} */ const out = {};
    for (const k of Object.keys(incoming)) {
      if (incoming[k] === undefined || isCacheKey(k) || k === "pours") continue;
      if (k === "sourceFill" && incoming.sourceFill === true && incoming.sourceHatchSignature === undefined) continue;
      out[k] = incoming[k];
    }
    if (out.annotations === undefined) out.annotations = {};
    Object.assign(out, kept);
    const pours = [...incStatic, ...(livePours || [])];
    if (pours.length) out.pours = pours;
    return out;
  }
  function markKey(d) {
    if (!d) return;
    if (isIds(d.pourUnverified)) return "pourUnverified";
    if (Object.hasOwn(d, "pourUnverified") || Object.hasOwn(d, mark))
      return Object.keys(d).find(k => k !== "pourUnverified" && isMark(k) && d[k]?.format === markFormat && isIds(d[k].owners));
  }
  const unverified = d => { const k = markKey(d); return k === "pourUnverified" ? d[k] : k ? d[k].owners : undefined; };
  function setUnverified(d, owners) {
    let k = markKey(d); if (!owners.length) { if (k) delete d[k]; return; }
    if (!k && !Object.hasOwn(d, "pourUnverified")) k = "pourUnverified";
    if (!k) { k = mark; for (let n = 1; Object.hasOwn(d, k); n++) k = mark + n; }
    d[k] = k === "pourUnverified" ? owners : {format: markFormat, owners};
  }
  const why = i => i.kind !== "polygon" ? "deleted" : i.cutout ? "cutout" : i.shelved ? "shelved" : null;
  /** Whether an object is a polygon that stands on the board: no cutout, and not shelved. */
  const isPour = i => !!i && why(i) === null;
  const boardOf = doc => boards.get(doc) || doc, part = (doc, items) => { const v = {...doc, items}; boards.set(v, boardOf(doc)); return v; };
  function readJournalVersion(doc, project) {
    const J = globalThis.WaffleJournal;
    return J ? (J.documentVersions?.(doc, project ?? undefined, true) ?? J.verifiedDocumentVersions?.(doc, project ?? undefined) ?? null) : null;
  }
  function snapshotJournalVersion(doc, project) {
    const v = readJournalVersion(doc, project);
    return v ? {
      floor: v.floor, items: v.items, pours: v.pours, outer: v.outer,
      sourceFill: v.sourceFill || 0, others: v.others, parameters: v.parameters,
      library: v.library, project: v.project
    } : null;
  }
  function sameJournalVersion(cur, snap) {
    return cur.floor === snap.floor && cur.items === snap.items && cur.pours === snap.pours &&
      cur.outer === snap.outer && (cur.sourceFill || 0) === snap.sourceFill &&
      cur.others === snap.others && cur.parameters === snap.parameters &&
      cur.library === snap.library && cur.project === snap.project;
  }
  function copperStamp(doc) {
    const d = doc.pcbDrawing;
    return {
      items: doc.items,
      count: doc.items?.length,
      drawing: d,
      pours: d?.pours,
      poursCount: d?.pours?.length,
      pourSignatures: d?.pourSignatures,
      sourceFill: d?.sourceFill,
      hatchStamp: d?.sourceHatchSignature,
      stamp: doc.sourcePourSignature
    };
  }
  function sameCopperStamp(doc, s) {
    const d = doc.pcbDrawing;
    return doc.items === s.items && doc.items?.length === s.count &&
      d === s.drawing && d?.pours === s.pours && d?.pours?.length === s.poursCount &&
      d?.pourSignatures === s.pourSignatures && d?.sourceFill === s.sourceFill &&
      d?.sourceHatchSignature === s.hatchStamp && doc.sourcePourSignature === s.stamp;
  }
  function sameDrawingStamp(doc, s) {
    const d = doc.pcbDrawing;
    return d === s.drawing && d?.pours === s.pours && d?.pours?.length === s.poursCount &&
      d?.pourSignatures === s.pourSignatures && d?.sourceFill === s.sourceFill &&
      d?.sourceHatchSignature === s.hatchStamp && doc.sourcePourSignature === s.stamp;
  }
  // Link a read-only board copy (e.g. an assembly variant view or flattened variant panel) to the
  // bare board and project whose copper it shares: assembly variants never change copper.
  function shareCopper(copy, baseDoc, baseProject, copyProject) {
    if (!copy || !baseDoc || copy === baseDoc) return copy;
    const root = baseOf(baseDoc, baseProject), target = root.doc, targetProject = root.project;
    if (!target || target === copy) return copy;
    detachedSubs.delete(copy);
    copperBases.set(copy, {
      copy,
      doc: target,
      project: targetProject,
      copyProject,
      copyStamp: copperStamp(copy),
      baseStamp: copperStamp(target),
      baseVersion: snapshotJournalVersion(target, targetProject)
    });
    return copy;
  }
  function inheritCopper(copy, fromDoc, fromProject, copyProject) {
    if (!copy || !fromDoc) return copy;
    const b = baseOf(fromDoc, fromProject);
    if (b.doc !== fromDoc) shareCopper(copy, b.doc, b.project, copyProject);
    return copy;
  }
  function detachCopper(doc) {
    if (!doc) return;
    copperBases.delete(doc);
    if (boards.has(doc)) detachedSubs.add(doc);
  }
  function baseOf(doc, project) {
    if (!doc) return {doc, project};
    let entry = copperBases.get(doc);
    const viaPart = !entry && !detachedSubs.has(doc);
    if (viaPart) {
      const parent = boards.get(doc);
      if (parent) entry = copperBases.get(parent);
    }
    if (!entry) return {doc, project};
    const c = entry.copy, t = entry.doc;
    if (viaPart && !sameDrawingStamp(doc, entry.copyStamp)) {
      detachedSubs.add(doc);
      return {doc, project};
    }
    const curVer = entry.baseVersion != null ? readJournalVersion(t, entry.project) : null;
    if (!sameCopperStamp(c, entry.copyStamp) || !sameCopperStamp(t, entry.baseStamp) ||
        (curVer != null && !sameJournalVersion(curVer, entry.baseVersion))) {
      copperBases.delete(c);
      return {doc, project};
    }
    const useBaseProject = project == null || entry.copyProject == null || project === entry.copyProject ||
      (project !== entry.project && project.documents?.includes?.(c) &&
       project.rules === entry.copyProject.rules &&
       project.activeVariant === entry.copyProject.activeVariant &&
       project.library === entry.copyProject.library);
    return {doc: t, project: useBaseProject ? entry.project : project};
  }
  function indexBaseParts(items) {
    const map = new Map();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item?.kind === "part") map.set(item.id, {idx: i, item});
    }
    return {items, count: items.length, map};
  }
  function basePart(baseDoc, id, baseProject) {
    if (!baseDoc || id == null) return null;
    const rec = baseProject ? globalThis.WaffleJournal?.recordedItems?.(baseProject, baseDoc) : null;
    if (rec?.parts) return rec.parts.get(id) || null;
    const items = baseDoc.items;
    if (!Array.isArray(items)) return null;
    let entry = basePartMaps.get(baseDoc);
    if (!entry || entry.items !== items || entry.count !== items.length) {
      entry = indexBaseParts(items);
      basePartMaps.set(baseDoc, entry);
    }
    const hit = entry.map.get(id);
    if (hit) {
      if (items[hit.idx] === hit.item && hit.item.kind === "part" && hit.item.id === id) return hit.item;
      entry = indexBaseParts(items);
      basePartMaps.set(baseDoc, entry);
      return entry.map.get(id)?.item || null;
    }
    return null;
  }
  function textOwner(doc, project, layer, part = null) {
    if (!doc || layer == null || !(globalThis.WaffleLayers?.index?.(layer) >= 0)) return null;
    if (!copperBases.has(doc) && !boards.has(doc)) return null;
    const base = baseOf(doc, project);
    if (base.doc === doc) return null;
    return {
      doc: base.doc,
      project: base.project,
      part: part ? basePart(base.doc, part.id, base.project) || part : null,
      shared: true
    };
  }
  function absentFrom(doc, items) {
    const J = globalThis.WaffleJournal, now = J?.documentVersions?.(doc), version = now ? now.floor + "/" + now.items : J?.verifiedDocumentVersion?.(doc) ?? null;
    let seen = absent.get(doc);
    if (version == null || seen?.version !== version || seen.items !== items || seen.length !== items.length) {
      seen = {version, items, length: items.length, ids: new Set()}; if (version != null) absent.set(doc, seen);
    }
    return seen.ids;
  }
  function gone(doc, ids) {
    const out = new Map(), {items} = doc, lost = []; if (!items) return out;
    let at = places.get(doc); if (!at) places.set(doc, at = new Map());
    for (const id of ids) { const item = items[at.get(id)], r = item?.id === id ? why(item) : "deleted"; if (r) out.set(id, r); if (r === "deleted") lost.push(id); }
    if (!lost.length) return out;
    const none = absentFrom(doc, items); if (lost.every(id => none.has(id))) return out;
    for (let k = 0; k < items.length; k++) { const id = items[k]?.id; if (out.get(id) !== "deleted") continue; at.set(id, k); const r = why(items[k]); if (r) out.set(id, r); else out.delete(id); }
    for (const id of lost) if (out.get(id) === "deleted") none.add(id);
    return out;
  }
  const ownersOf = list => { const ids = new Set(); for (const r of list || NONE) if (r.polygon != null) ids.add(r.polygon); return ids; };
  function read(doc) {
    const stored = doc?.pcbDrawing?.pours; if (!Array.isArray(stored) || !stored.length) return NOTHING_LEFT;
    const out = gone(boardOf(doc), ownersOf(stored));
    return out.size ? {regions: stableList(kept, doc, stored.filter(r => !out.has(r.polygon)), false), left: [...out].map(([id, reason]) => ({id, why: reason}))} : {regions: stored, left: NONE};
  }
  const regions = doc => read(doc).regions;
  function evaluated(doc) {
    const d = doc.pcbDrawing, ids = new Set([...Object.keys(d?.pourSignatures || {}), ...(unverified(d) || NONE), ...ownersOf(regions(doc))]);
    if (d) for (const p of doc.items || NONE) if (p.kind === "polygon" && p.copperBasis) ids.add(p.id);
    return ids;
  }
  const isArtwork = doc => { const {regions: rs} = read(doc); return rs.length > 0 && !doc.pcbDrawing.sourceFill && rs.every(r => r.polygon == null); };
  const planeLayers = doc => new Set(doc.items.filter(i => i.kind === "polygon" && i.powerPlane && why(i) === null).map(i => i.layer));
  function replace(doc, {pours, signatures, boardSignatures, version, imported, unverified: marked, stamp}) {
    detachCopper(doc);
    const d = doc.pcbDrawing ||= {annotations: {}}, signed = signatures && Object.keys(signatures).length > 0;
    delete d.sourceFill; delete d.sourceHatchSignature;
    put(d, "importedPourSignature", imported); put(d, "pours", pours?.length ? pours : undefined);
    put(doc, "sourcePourSignature", pours?.length ? stamp : undefined);
    put(d, "pourSignatures", signed ? signatures : undefined); put(d, "pourSignatureVersion", signed ? version : undefined);
    put(d, "pourBoardSignatures", boardSignatures && Object.keys(boardSignatures).length > 0 ? boardSignatures : undefined);
    if (marked) setUnverified(d, marked);
  }
  function drop(doc, ids) {
    const d = doc?.pcbDrawing, marked = unverified(d) || NONE; if (!d) return;
    ids = new Set(ids || gone(doc, new Set([...ownersOf(d.pours), ...Object.keys(d.pourSignatures || {}), ...Object.keys(d.pourBoardSignatures || {}), ...marked])).keys());
    if (!ids.size) return;
    const items = doc.items.filter(i => ids.has(i.id) && i.copperBasis), left = (d.pours || NONE).filter(r => !ids.has(r.polygon));
    const all = Object.entries(d.pourSignatures || {}), sigs = all.filter(([id]) => !ids.has(id));
    const allB = Object.entries(d.pourBoardSignatures || {}), bSigs = allB.filter(([id]) => !ids.has(id));
    if (!items.length && left.length === (d.pours?.length || 0) && sigs.length === all.length && bSigs.length === allB.length && !marked.some(id => ids.has(id))) return;
    detachCopper(doc);
    for (const i of items) delete i.copperBasis;
    if (left.length) d.pours = left; else { delete d.pours; delete doc.sourcePourSignature; }
    if (!left.some(r => r.polygon == null)) delete d.importedPourSignature;
    if (sigs.length) d.pourSignatures = Object.fromEntries(sigs); else { delete d.pourSignatures; delete d.pourSignatureVersion; }
    put(d, "pourBoardSignatures", bSigs.length ? Object.fromEntries(bSigs) : undefined);
    if (marked.length) setUnverified(d, marked.filter(id => !ids.has(id)));
    globalThis.WaffleJournal?.wrote?.({doc, items, fields: ["pcbDrawing", "sourcePourSignature"]});
  }
  const certified = doc => doc.kind === "pcb" && !!(doc.pcbDrawing?.pourSignatures || doc.sourcePourSignature);
  const savedByEngine = doc => doc.pcbDrawing?.sourceFill === true || certified(doc);
  function asSaved(doc, project) {
    const bases = new Map(priorBases(doc, project)), differs = i => bases.has(i.id) && bases.get(i.id) !== i.copperBasis;
    return doc.items?.some(differs) ? {...doc, items: doc.items.map(i => differs(i) ? {...i, copperBasis: bases.get(i.id)} : i)} : doc;
  }
  function currencyNote(doc, defs, options) {
    const rep = inspect(doc, defs, options), filter = options?.filter, out = (u, s, n) => ({unverified: u, stale: s, note: n, report: rep});
    if (rep.state === "stale") {
      const raw = rep.owners ? rep.stale.filter(id => rep.owners[id] === "stale") : rep.stale, stale = filter ? raw.filter(id => filter(id, null)) : raw;
      if (stale.length) {
        const byId = new Map((doc?.items || NONE).map(i => [i.id, i]));
        const names = stale.slice(0, 6).map(id => { const p = byId.get(id); return p ? (p.name || p.net || p.id) + (p.layer ? " (" + p.layer + ")" : "") : id; });
        return out(true, stale, "Poured copper is out of date (" + names.join(", ") + (stale.length > 6 ? " and " + (stale.length - 6) + " more" : "") + "); repour to verify.");
      }
      return rep.source && (!filter || rep.regions.some(r => filter(r.polygon ?? null, r))) ? out(true, NONE, "Imported poured copper is out of date; repour to verify.") : out(false, NONE, null);
    }
    if (rep.state === "unknown" || rep.state === "pending") {
      const evals = evaluated(doc);
      if (rep.regions.some(r => r.polygon != null || rep.source || rep.reason === "source-fill" || rep.reason === "source-adoption") || (doc?.items || NONE).some(i => isPour(i) && evals.has(i.id)))
        return out(true, NONE, rep.reason === "provider" ? "Poured copper currency could not be verified (the pour engine is not loaded)."
          : rep.state === "pending" ? "Poured copper currency is still being verified." : "Poured copper currency could not be verified; repour to verify.");
    }
    return out(false, NONE, null);
  }
  return Object.freeze({provide, provider, inspect, isPour, regionCurrent, currentRegions, currencyNote, priorBases, asSaved, savedAs,
    CACHE_FIELDS, FIELDS, isDerived, isCacheKey, hasStaticArtwork, hasLivePours, isEmptyAnnotations, splitDrawing, authoredDrawing, mergeDrawing,
    markKey, unverified, setUnverified, part, shareCopper, inheritCopper, detachCopper, baseOf, basePart, textOwner, read, regions, evaluated, isArtwork, planeLayers, replace, drop, certified, savedByEngine});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCopper;
