"use strict";
// The poured copper a board stores (doc.pcbDrawing.pours): whose each region is, what its owner's evidence is kept
// under, and the writer that replaces or removes it. A region is
//   owned      by the pour on the board that region.polygon names;
//   ownerless  without a polygon: artwork an import brought. It stands until the copper of a pour of its net covers it;
//   left       copper of a pour that is deleted, shelved or a cutout. No reader is given it, and the next edit of the
//              board removes it (board-edit.js settle).
globalThis.WaffleCopper = (() => {
  // The fields of pcbDrawing that a repour writes (isDerived: with the mark of unverified pours).
  const FIELDS = Object.freeze(["pours", "pourSignatures", "pourBoardSignatures", "pourSignatureVersion", "importedPourSignature", "sourceHatchSignature"]);
  const NONE = Object.freeze([]), NOTHING_LEFT = Object.freeze({regions: NONE, left: NONE});
  const EMPTY_OWNERS = Object.freeze(Object.create(null));

  // ---- provider slot (filled by polygon-pour.js when loaded)
  let engine = null;
  const provide = p => { engine = p || null; };
  const provider = () => engine;

  // Per-pour currency report. Without the pour provider, owned pours are never reported as current ("unknown").
  function inspect(doc, defs, options) {
    if (engine?.inspect) return engine.inspect(doc, defs, options);
    const list = regions(doc);
    const active = (doc?.items || NONE).filter(i => i.kind === "polygon" && !i.cutout && !i.shelved);
    const artwork = list.filter(r => r.polygon == null).length;
    const imported = artwork ? Object.freeze({count: artwork, fresh: false}) : null;
    if (!list.length && !active.length)
      return Object.freeze({state: "none", reason: null, regions: list, source: null, stale: NONE, verified: NONE, unpoured: NONE, imported: null, owners: EMPTY_OWNERS});
    if (isArtwork(doc))
      return Object.freeze({state: "current", reason: null, regions: list, source: null, stale: NONE, verified: NONE, unpoured: NONE, imported, owners: EMPTY_OWNERS});
    return Object.freeze({state: "unknown", reason: "provider", regions: list, source: null, stale: NONE, verified: NONE, unpoured: NONE, imported, owners: EMPTY_OWNERS});
  }
  // Whether one stored region is current according to a report from inspect().
  // An unadopted import is judged as a whole until adopted; otherwise ownerless artwork is static and never stale.
  function regionCurrent(report, r) {
    if (!report || !r) return false;
    if (report.source) return report.state === "current";
    if (r.polygon == null) return true;
    return report.owners?.[r.polygon] === "poured";
  }
  const currentCache = new WeakMap(), keptCurrent = new WeakMap();
  // The regions of a report that are current (returns report.regions itself when none are left out,
  // and keeps the same filtered list while the same regions stay current so retained frames keep identity).
  function currentRegions(report) {
    const list = report?.regions;
    if (!Array.isArray(list) || !list.length) return NONE;
    if (report.state === "current") return list;
    const cached = currentCache.get(report);
    if (cached) return cached;
    let all = true;
    for (let i = 0; i < list.length; i++) if (!regionCurrent(report, list[i])) { all = false; break; }
    let out = all ? list : list.filter(r => regionCurrent(report, r));
    if (!all) {
      const last = keptCurrent.get(list);
      if (last && last.length === out.length && last.every((r, k) => r === out[k])) out = last;
      else { Object.freeze(out); keptCurrent.set(list, out); }
    }
    currentCache.set(report, out);
    return out;
  }

  // ---- the pours whose copper is not verified
  // Native 2.0 could retain arbitrary optional drawing metadata under these names.
  // Keep an older owner's value and use a versioned free slot only after a real failure.
  const mark = "wafflePourUnverified", markFormat = "waffle.pour-unverified/1";
  const isMark = key => key === "pourUnverified" || typeof key === "string" && key.startsWith(mark) && /^wafflePourUnverified(?:[1-9][0-9]*)?$/.test(key);
  const isDerived = key => FIELDS.includes(key) || isMark(key);
  const isIds = value => Array.isArray(value) && value.every(id => typeof id === "string" && id) && new Set(value).size === value.length;
  function markKey(drawing) {
    if (!drawing) return;
    if (isIds(drawing.pourUnverified)) return "pourUnverified";
    if (!Object.hasOwn(drawing, "pourUnverified") && !Object.hasOwn(drawing, mark)) return;
    return Object.keys(drawing).find(key => key !== "pourUnverified" && isMark(key) &&
      drawing[key]?.format === markFormat && isIds(drawing[key].owners));
  }
  function unverified(drawing) {
    const key = markKey(drawing);
    return key === "pourUnverified" ? drawing[key] : key ? drawing[key].owners : undefined;
  }
  function setUnverified(drawing, owners) {
    let key = markKey(drawing);
    if (!owners.length) { if (key) delete drawing[key]; return; }
    if (!key && !Object.hasOwn(drawing, "pourUnverified")) key = "pourUnverified";
    if (!key) {
      key = mark;
      for (let n = 1; Object.hasOwn(drawing, key); n++) key = mark + n;
    }
    drawing[key] = key === "pourUnverified" ? owners : {format: markFormat, owners};
  }

  // ---- whose copper it is
  const why = item => item.kind !== "polygon" ? "deleted" : item.cutout ? "cutout" : item.shelved ? "shelved" : null;
  // A part of a board: the board with only `items` of its objects, as a check near an edit reads it. Its copper is the
  // whole board's, whose pours say which of it is left. (A board sent without its objects holds none that is left.)
  const boards = new WeakMap(), boardOf = doc => boards.get(doc) || doc;
  function part(doc, items) {
    const view = {...doc, items};
    boards.set(view, boardOf(doc));
    return view;
  }
  // Where each board's pours were last found in its list, and the ids no object had while the list and the undo
  // journal's count of its changes stand: neither is searched for again.
  const places = new WeakMap(), absent = new WeakMap(), kept = new WeakMap();
  function absentFrom(doc, items) {
    const J = globalThis.WaffleUndoStore, now = J?.documentVersions?.(doc), version = now ? now.floor + "/" + now.items : J?.verifiedDocumentVersion?.(doc) ?? null;
    let seen = absent.get(doc);
    if (version == null || seen?.version !== version || seen.items !== items || seen.length !== items.length) {
      seen = {version, items, length: items.length, ids: new Set()};
      if (version != null) absent.set(doc, seen);
    }
    return seen.ids;
  }
  // id -> why no pour of the board owns copper under it ("deleted", "shelved", "cutout"), for the ids that have none.
  function gone(doc, ids) {
    const out = new Map(), {items} = doc, lost = [];
    if (!items) return out;
    let at = places.get(doc);
    if (!at) places.set(doc, at = new Map());
    for (const id of ids) {
      const item = items[at.get(id)], reason = item?.id === id ? why(item) : "deleted";
      if (reason) out.set(id, reason);
      if (reason === "deleted") lost.push(id);
    }
    if (!lost.length) return out;
    const none = absentFrom(doc, items);
    if (lost.every(id => none.has(id))) return out;
    for (let k = 0; k < items.length; k++) {
      const id = items[k]?.id;
      if (out.get(id) !== "deleted") continue;
      at.set(id, k);
      const reason = why(items[k]);
      if (reason) out.set(id, reason); else out.delete(id);
    }
    for (const id of lost) if (out.get(id) === "deleted") none.add(id);
    return out;
  }
  function ownersOf(regions) {
    const ids = new Set();
    for (const r of regions || NONE) if (r.polygon != null) ids.add(r.polygon);
    return ids;
  }
  // {regions, left: [{id, why}]}. regions holds the stored objects, and is the stored list itself when nothing is left
  // out. While the same regions are left out it is the same list again.
  function read(doc) {
    const stored = doc?.pcbDrawing?.pours;
    if (!Array.isArray(stored) || !stored.length) return NOTHING_LEFT;
    const out = gone(boardOf(doc), ownersOf(stored));
    if (!out.size) return {regions: stored, left: NONE};
    let regions = stored.filter(r => !out.has(r.polygon));
    const last = kept.get(doc);
    if (last?.length === regions.length && last.every((r, k) => r === regions[k])) regions = last;
    else kept.set(doc, regions);
    return {regions, left: [...out].map(([id, reason]) => ({id, why: reason}))};
  }
  const regions = doc => read(doc).regions;
  // The ids of the pours that were poured, also one whose copper is all gone: every other pour is only an outline.
  function evaluated(doc) {
    const d = doc.pcbDrawing, ids = new Set([...Object.keys(d?.pourSignatures || {}), ...(unverified(d) || NONE), ...ownersOf(regions(doc))]);
    if (d) for (const p of doc.items || NONE) if (p.kind === "polygon" && p.copperBasis) ids.add(p.id);
    return ids;
  }
  // Whether all the copper a board has is artwork without a pour, which no edit makes stale.
  const isArtwork = doc => { const {regions} = read(doc); return regions.length > 0 && !doc.pcbDrawing.sourceFill && regions.every(r => r.polygon == null); };

  // The layers whose copper is an internal plane's artwork, which holds the lands that join it: a hole has no other
  // land there. A shelved plane or a plane cutout is no copper, so its layer keeps its lands.
  const planeLayers = doc => new Set(doc.items.filter(i => i.kind === "polygon" && i.powerPlane && why(i) === null).map(i => i.layer));

  // ---- the writer
  // The stored copper with what its owners' evidence and the board stamp say of it, all of it replaced.
  function replace(doc, {pours, signatures, boardSignatures, version, imported, unverified: marked, stamp}) {
    const drawing = doc.pcbDrawing ||= {annotations: {}};
    const put = (into, key, value) => { if (value === undefined) delete into[key]; else into[key] = value; };
    delete drawing.sourceFill;
    delete drawing.sourceHatchSignature;
    put(drawing, "importedPourSignature", imported);
    put(drawing, "pours", pours?.length ? pours : undefined);
    put(doc, "sourcePourSignature", pours?.length ? stamp : undefined);
    const signed = signatures && Object.keys(signatures).length > 0;
    put(drawing, "pourSignatures", signed ? signatures : undefined);
    put(drawing, "pourSignatureVersion", signed ? version : undefined);
    const boardSigned = boardSignatures && Object.keys(boardSignatures).length > 0;
    put(drawing, "pourBoardSignatures", boardSigned ? boardSignatures : undefined);
    if (marked) setUnverified(drawing, marked);
  }
  // Removes the copper of the pours `ids` with its evidence; without ids, of every pour that is deleted, shelved or a
  // cutout, and says so to the undo journal. pcbDrawing stays the object it is: the journal counts a change of the
  // copper and not of the board's settings, after which every check reads the whole board again.
  function drop(doc, ids) {
    const d = doc?.pcbDrawing, marked = unverified(d) || NONE;
    if (!d) return;
    if (!ids) ids = gone(doc, new Set([...ownersOf(d.pours), ...Object.keys(d.pourSignatures || {}), ...Object.keys(d.pourBoardSignatures || {}), ...marked])).keys();
    ids = new Set(ids);
    if (!ids.size) return;
    const items = doc.items.filter(i => ids.has(i.id) && i.copperBasis), left = (d.pours || NONE).filter(r => !ids.has(r.polygon));
    const all = Object.entries(d.pourSignatures || {}), signatures = all.filter(([id]) => !ids.has(id));
    const allBoard = Object.entries(d.pourBoardSignatures || {}), boardSignatures = allBoard.filter(([id]) => !ids.has(id));
    if (!items.length && left.length === (d.pours?.length || 0) && signatures.length === all.length && boardSignatures.length === allBoard.length && !marked.some(id => ids.has(id))) return;
    for (const i of items) delete i.copperBasis;
    if (left.length) d.pours = left; else { delete d.pours; delete doc.sourcePourSignature; }
    if (!left.some(r => r.polygon == null)) delete d.importedPourSignature;
    if (signatures.length) d.pourSignatures = Object.fromEntries(signatures);
    else { delete d.pourSignatures; delete d.pourSignatureVersion; }
    if (boardSignatures.length) d.pourBoardSignatures = Object.fromEntries(boardSignatures);
    else delete d.pourBoardSignatures;
    if (marked.length) setUnverified(d, marked.filter(id => !ids.has(id)));
    globalThis.WaffleUndoStore?.wrote?.({doc, items, fields: ["pcbDrawing", "sourcePourSignature"]});
  }
  // Whether a save has evidence of this board's copper to write again over the values it rounds.
  const certified = doc => doc.kind === "pcb" && !!(doc.pcbDrawing?.pourSignatures || doc.sourcePourSignature);
  // Whether a save needs the pour engine: for that evidence, or to verify an import's own fill.
  const savedByEngine = doc => doc.pcbDrawing?.sourceFill === true || certified(doc);

  // What a file or a draft is to say of the pours that an earlier build signed, as [[polygon id, copperBasis]]. The pour
  // engine knows (polygon-pour.js priorBases), where it is loaded: without it nobody has found out anything about them.
  let prior = () => [];
  const savedAs = rule => { prior = rule; }, priorBases = (doc, project, shown) => doc?.kind === "pcb" ? prior(doc, project, shown) : [];
  // The board with these, for a host that writes it whole: the board itself where they are what it has.
  function asSaved(doc, project) {
    const bases = new Map(priorBases(doc, project)), differs = item => bases.has(item.id) && bases.get(item.id) !== item.copperBasis;
    return doc.items?.some(differs) ? {...doc, items: doc.items.map(item => differs(item) ? {...item, copperBasis: bases.get(item.id)} : item)} : doc;
  }

  // Summary of copper currency for analyses and DFM checks: flags stale pours (named) or unverified state.
  function currencyNote(doc, defs, options) {
    const rep = inspect(doc, defs, options);
    const filter = options?.filter;
    if (rep.state === "stale") {
      const rawStale = rep.owners ? rep.stale.filter(id => rep.owners[id] === "stale") : rep.stale;
      const stale = filter ? rawStale.filter(id => filter(id, null)) : rawStale;
      if (stale.length) {
        const byId = new Map((doc?.items || NONE).map(i => [i.id, i]));
        const names = stale.slice(0, 6).map(id => { const p = byId.get(id); return p ? (p.name || p.net || p.id) + (p.layer ? " (" + p.layer + ")" : "") : id; });
        const more = stale.length > 6 ? " and " + (stale.length - 6) + " more" : "";
        return {unverified: true, stale, note: "Poured copper is out of date (" + names.join(", ") + more + "); repour to verify.", report: rep};
      }
      if (rep.source && (!filter || rep.regions.some(r => filter(r.polygon ?? null, r)))) {
        return {unverified: true, stale: NONE, note: "Imported poured copper is out of date; repour to verify.", report: rep};
      }
      return {unverified: false, stale: NONE, note: null, report: rep};
    }
    if (rep.state === "unknown" || rep.state === "pending") {
      const evals = evaluated(doc);
      const hasCopper = rep.regions.some(r => r.polygon != null || rep.source || rep.reason === "source-fill" || rep.reason === "source-adoption")
        || (doc?.items || NONE).some(i => i.kind === "polygon" && !i.cutout && !i.shelved && evals.has(i.id));
      if (hasCopper) {
        const note = rep.reason === "provider"
          ? "Poured copper currency could not be verified (the pour engine is not loaded)."
          : rep.state === "pending"
            ? "Poured copper currency is still being verified."
            : "Poured copper currency could not be verified; repour to verify.";
        return {unverified: true, stale: NONE, note, report: rep};
      }
    }
    return {unverified: false, stale: NONE, note: null, report: rep};
  }
  return Object.freeze({provide, provider, inspect, regionCurrent, currentRegions, currencyNote, priorBases, asSaved, savedAs, isDerived, markKey, unverified, setUnverified, part, read, regions, evaluated, isArtwork, planeLayers, replace, drop, certified, savedByEngine});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCopper;
