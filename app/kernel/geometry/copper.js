"use strict";
// The poured copper a board stores (doc.pcbDrawing.pours): whose each region is, what its owner's evidence is kept
// under, and the writer that replaces or removes it. A region is
//   owned      by the pour on the board that region.polygon names;
//   ownerless  without a polygon: artwork an import brought. It stands until the copper of a pour of its net covers it;
//   left       copper of a pour that is deleted, shelved or a cutout. No reader is given it, and the next edit of the
//              board removes it (board-edit.js settle).
globalThis.WaffleCopper = (() => {
  // The fields of pcbDrawing that a repour writes (isDerived: with the mark of unverified pours).
  const FIELDS = Object.freeze(["pours", "pourSignatures", "pourSignatureVersion", "importedPourSignature", "sourceHatchSignature"]);
  const NONE = Object.freeze([]), NOTHING_LEFT = Object.freeze({regions: NONE, left: NONE});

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
  function replace(doc, {pours, signatures, version, imported, unverified: marked, stamp}) {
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
    if (marked) setUnverified(drawing, marked);
  }
  // Removes the copper of the pours `ids` with its evidence; without ids, of every pour that is deleted, shelved or a
  // cutout, and says so to the undo journal. pcbDrawing stays the object it is: the journal counts a change of the
  // copper and not of the board's settings, after which every check reads the whole board again.
  function drop(doc, ids) {
    const d = doc?.pcbDrawing, marked = unverified(d) || NONE;
    if (!d) return;
    if (!ids) ids = gone(doc, new Set([...ownersOf(d.pours), ...Object.keys(d.pourSignatures || {}), ...marked])).keys();
    ids = new Set(ids);
    if (!ids.size) return;
    const items = doc.items.filter(i => ids.has(i.id) && i.copperBasis), left = (d.pours || NONE).filter(r => !ids.has(r.polygon));
    const all = Object.entries(d.pourSignatures || {}), signatures = all.filter(([id]) => !ids.has(id));
    if (!items.length && left.length === (d.pours?.length || 0) && signatures.length === all.length && !marked.some(id => ids.has(id))) return;
    for (const i of items) delete i.copperBasis;
    if (left.length) d.pours = left; else { delete d.pours; delete doc.sourcePourSignature; }
    if (!left.some(r => r.polygon == null)) delete d.importedPourSignature;
    if (signatures.length) d.pourSignatures = Object.fromEntries(signatures);
    else { delete d.pourSignatures; delete d.pourSignatureVersion; }
    if (marked.length) setUnverified(d, marked.filter(id => !ids.has(id)));
    globalThis.WaffleUndoStore?.wrote?.({doc, items, fields: ["pcbDrawing", "sourcePourSignature"]});
  }
  // ---- evidence of an earlier build: a pour whose copper basis names its inputs in an older signature (polygon-pour.js)
  const SIGNATURE_VERSION = 6;
  const signedBefore = doc => (doc.items || NONE).filter(p => p.kind === "polygon" && /^[45]:/.test(p.copperBasis?.inputs) && why(p) === null).map(p => p.id);
  // The boards that are as their file has them: only there does such evidence count, and once (polygon-pour.js
  // settleSteps). An edit of the board, or of anything the project shares, ends that. A view of a board is not in it.
  const unedited = new WeakSet();
  const reads = doc => { unedited.add(doc); }, edited = doc => { unedited.delete(doc); }, isRead = doc => unedited.has(doc);
  // Whether such evidence can still be answered for: it was, or nothing has changed since.
  const answers = doc => isRead(doc) || !!doc.pcbDrawing?.pourSignatures;
  // Whether a board has such evidence that still counts and that nobody has asked for.
  const toVerify = doc => isRead(doc) && signedBefore(doc).length > 0;
  // Asks for it on these boards. engine: the pour engine, where it is loaded.
  function look(project, engine, boards = project.documents) {
    let defs;
    if (engine) for (const doc of boards) if (toVerify(doc)) engine.inspectCopper(doc, defs ??= new Map(project.library.map(d => [d.id, d])), {project});
  }
  // The pour engine, for who has it not loaded: the page says how to load it, and the engine names itself.
  let loadEngine = () => null;
  const engineFrom = load => { loadEngine = load; };
  // The same wherever boards are about to be copied, sent to a worker, shared or taken into another project, none of which
  // can say that a board is as its file has it. Loads the engine and what it judges with. Boards without such evidence cost
  // this question alone.
  async function lookFirst(project, boards = project.documents) {
    if (!boards.some(toVerify)) return;
    const engine = await loadEngine();
    await engine?.evidenceReady(project, boards);
    look(project, engine, boards);
  }
  // The same for a project that is about to be edited, or taken into another one: it is answered for now, or never.
  function lastLook(project, engine) { look(project, engine); project.documents.forEach(edited); }
  // The signatures a board has now, as the fields of its drawing. null: none.
  const evidence = ({pcbDrawing: d}) => d?.pourSignatures ? {pourSignatures: {...d.pourSignatures}, pourSignatureVersion: d.pourSignatureVersion} : null;
  // The board without them, for who asks whether two designs are one: no edit adds them, and which boards have them depends
  // on what was looked at. The document itself where it has none.
  function unsigned(doc) {
    if (!doc.pcbDrawing?.pourSignatures) return doc;
    const {pourSignatures, pourSignatureVersion, ...pcbDrawing} = doc.pcbDrawing;
    return {...doc, pcbDrawing};
  }
  // The pours whose evidence of an earlier build a file must not keep: their copper is not current on the board now. (A
  // reader could take it for current again.) engine: the pour engine. Where it is not loaded nothing vouches for any.
  function lapsed(doc, defs, project, engine) {
    const before = signedBefore(doc);
    if (!before.length || !engine || !answers(doc)) return before;
    const verified = new Set(engine.inspectCopper(doc, defs, {project}).verified);
    return before.filter(id => !verified.has(id));
  }

  // Whether a save has evidence of this board's copper to write again over the values it rounds.
  const certified = doc => doc.kind === "pcb" && !!(doc.pcbDrawing?.pourSignatures || doc.sourcePourSignature);
  // Whether a save needs the pour engine: for that evidence, or to verify an import's own fill.
  const savedByEngine = doc => doc.pcbDrawing?.sourceFill === true || certified(doc);

  return Object.freeze({isDerived, markKey, unverified, setUnverified, part, read, regions, evaluated, isArtwork, planeLayers, replace, drop, signedBefore, answers, toVerify, look, engineFrom, lookFirst, lastLook, evidence, unsigned, lapsed, SIGNATURE_VERSION, reads, edited, isRead, certified, savedByEngine});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCopper;
