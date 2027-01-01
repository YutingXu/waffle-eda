"use strict";
// WaffleFixedJournal(members): the journal of a host that edits nothing in place (a worker's mirror of a design, an export, a
// headless command). It answers what `members` answers and has nothing else, so a reader can see what it may ask. It stands
// as WaffleJournal there, unless the journals of open projects do (journal.js; one process may hold both). Such a host
// loads this file and not journal.js, which makes the journal that stands before a project is open with it.
globalThis.WaffleFixedJournal = (() => {
  // What a journal answers. (A name that is not here cannot be given, and journal.js does not load with one that is not.)
  const NAMES = new Set(["stats", "touch", "record", "recordLater", "settleLater", "sync", "wrote", "dragging", "unrecorded", "uncompared", "duringEdit",
    "root", "outer", "outerOf", "find", "hash", "boardHash", "elementText", "isCleanFolder", "reconciledVersion", "recordedVersion", "settledVersion",
    "changed", "recordedChanges", "recordedSides", "recordedItems", "documentItems", "placedItems", "declaredItems", "itemEdits",
    "onlyRecordedItemUpdates", "orderedItemChanges", "placeOf", "partsOf", "trackOverview", "lockedChanges", "changedIds", "peerPatch", "tableCellEdit", "tableItemSnapshot",
    "documentVersions", "projectDocumentVersions", "documentKeyVersions", "verifiedDocumentVersion", "verifiedDocumentVersions", "sheetEntry",
    "hierarchyVersion", "definitionVersion", "definitionsChanged", "familyVersion", "libraryVersion", "libraryChanges",
    "documentIndex", "itemPositions"]);   // (these two: where a mirror has a document and its objects)
  // Board fields outside the items, less the counts of records a caller ignores: stored
  // length-tuning meanders (read by length tuning alone), and optionally the imported-copper
  // flag (pcbDrawing.sourceFill, when a caller counts it with copper).
  const outerOf = (v, {sourceFill = true} = {}) =>
    v ? v.outer - (v.meanders || 0) - (sourceFill ? 0 : v.sourceFill || 0) : null;
  const make = members => {
    for (const k of Object.keys(members)) if (!NAMES.has(k)) throw Error("A journal has no " + k);
    const journal = Object.freeze({outerOf, ...members});
    if (!globalThis.WaffleJournal?.use) globalThis.WaffleJournal = journal;
    return journal;
  };
  const DERIVED_PCB_DRAWING = new Set(["pours", "pourSignatures", "pourBoardSignatures", "pourSignatureVersion", "importedPourSignature", "sourceHatchSignature", "pourUnverified"]);
  function shadowIdOf(v, ref, isSnap, snapField) {
    if (isSnap(v)) { const id = snapField(v, "id"); return typeof id === "string" ? id : ""; }
    if (v?.table) return typeof v.id === "string" ? v.id : "";
    if (typeof v !== "string") return typeof ref?.id === "string" ? ref.id : "";
    const hint = typeof ref?.id === "string" && ref.id ? ref.id : "";
    if (hint) { const prefix = '{"id":' + JSON.stringify(hint); if (v.startsWith(prefix) && (v[prefix.length] === "," || v[prefix.length] === "}")) return hint; }
    const at = v.indexOf('"id":');
    if (at < 0) return "";
    if (at === 1 && v[6] === '"') {
      let j = 7; while (j < v.length && v[j] !== '"') { if (v[j] === "\\") j++; j++; }
      if (j < v.length) { const raw = v.slice(6, j + 1); return raw.includes("\\") ? JSON.parse(raw) : v.slice(7, j); }
    }
    const id = JSON.parse(v)?.id;
    return typeof id === "string" ? id : "";
  }
  function addSid(map, id, i) {
    if (!id) return;
    const cur = map.get(id);
    if (cur === undefined) map.set(id, i);
    else if (typeof cur === "number") map.set(id, [cur, i]);
    else cur.push(i);
  }
  function dropSid(map, id, i) {
    if (!id) return;
    const cur = map.get(id);
    if (cur === i) map.delete(id);
    else if (Array.isArray(cur)) {
      const at = cur.indexOf(i); if (at >= 0) cur.splice(at, 1);
      if (!cur.length) map.delete(id); else if (cur.length === 1) map.set(id, cur[0]);
    }
  }
  function _leafSid(n, i, isSnap, snapField) {
    const prev = n.sids[i], next = shadowIdOf(n.vals[i], n.refs[i], isSnap, snapField);
    if (prev !== next) { dropSid(n.sid, prev, i); addSid(n.sid, next, i); n.sids[i] = next; }
  }
  function shadowIndex(n, isSnap, snapField) {
    if (!n.sid) {
      const sid = n.sid = new Map(), sids = n.sids = new Array(n.vals.length);
      for (let i = 0; i < n.vals.length; i++) { const id = shadowIdOf(n.vals[i], n.refs[i], isSnap, snapField); sids[i] = id; addSid(sid, id, i); }
    }
    return n.sid;
  }
  function sameItemVal(now, was, ops) {
    if (ops.isSnap(was)) return now != null && ops.sameSnap(now, was);
    if (was?.table) return now != null && ops.sameTable(now, was);
    return ops.js(now) === was;
  }
  function sameItemsArray(n, liveList, ops) {
    if (n?.t !== "a") return !Array.isArray(liveList) || !liveList.length;
    if (!Array.isArray(liveList) || liveList.length !== n.vals.length) return false;
    for (let i = 0; i < liveList.length; i++) if (!sameItemVal(liveList[i], n.vals[i], ops)) return false;
    return true;
  }
  function sameShadowVal(j, kid, val, ops) {
    if (typeof kid === "string") return ops.js(val) === kid;
    if (!kid?.t || val == null || typeof val !== "object") return false;
    if (kid.t === "o") {
      if (!ops.plain(val)) return false;
      let count = 0;
      for (const k of Object.keys(val)) {
        const x = val[k]; if (ops.skip(x) || kid.depth === 0 && ops.UNTRACKED.has(k)) continue;
        count++; if (!kid.kids.has(k) || !sameShadowVal(j, kid.kids.get(k), x, ops)) return false;
      }
      return count === kid.kids.size;
    }
    if (kid.t === "a") {
      if (!Array.isArray(val) || val.length !== kid.vals.length) return false;
      for (let i = 0; i < val.length; i++) {
        const w = kid.vals[i];
        if (kid.sh && w?.sh) { if (!ops.plain(val[i]) || !j.sameShallow(val[i], w)) return false; continue; }
        if (!sameItemVal(val[i], w, ops)) return false;
      }
      return true;
    }
    return false;
  }
  function samePcbDraw(j, kid, val, isDerivedKey, ops) {
    if (kid !== undefined && kid.t !== "o") return val !== undefined && !ops.plain(val) && sameShadowVal(j, kid, val, ops);
    if (kid === undefined) return !ops.plain(val) ? val === undefined : !Object.keys(val).some(k => !ops.skip(val[k]) && !isDerivedKey(k));
    if (!ops.plain(val)) { if (val !== undefined) return false; for (const k of kid.kids.keys()) if (!isDerivedKey(k)) return false; return true; }
    let count = 0, kidCount = 0;
    for (const k of Object.keys(val)) { const x = val[k]; if (ops.skip(x) || isDerivedKey(k)) continue; count++; if (!kid.kids.has(k) || !sameShadowVal(j, kid.kids.get(k), x, ops)) return false; }
    for (const k of kid.kids.keys()) if (!isDerivedKey(k)) kidCount++;
    return count === kidCount;
  }
  function sameDocMetaVal(j, d, doc, isDerivedKey, ops) {
    const pcb = doc.kind === "pcb"; let count = 0, kidCount = 0;
    for (const k of Object.keys(doc)) {
      if (k === "items" || ops.skip(doc[k]) || (pcb && k === "sourcePourSignature")) continue;
      if (pcb && k === "pcbDrawing") { if (!samePcbDraw(j, d.kids.get(k), doc[k], isDerivedKey, ops)) return false; continue; }
      count++; if (!d.kids.has(k) || !sameShadowVal(j, d.kids.get(k), doc[k], ops)) return false;
    }
    if (pcb && ops.skip(doc.pcbDrawing) && d.kids.has("pcbDrawing") && !samePcbDraw(j, d.kids.get("pcbDrawing"), undefined, isDerivedKey, ops)) return false;
    for (const k of d.kids.keys()) if (!(k === "items" || (pcb && (k === "sourcePourSignature" || k === "pcbDrawing")))) kidCount++;
    return count === kidCount;
  }
  function _changedIds(j, sincePos, hintOrIds, onlyIds, ops) {
    const {root, log, base, host} = j;
    if (!root) return null;
    const {isSnap, snapField, valuesOf, opsOf} = ops;
    const isDerivedKey = k => host.isDerived ? !!host.isDerived(k) : DERIVED_PCB_DRAWING.has(k) || /^wafflePourUnverified(?:[1-9][0-9]*)?$/.test(k);
    const isDerivedRec = r => r.t !== "r" && (r.node.sh || (r.t === "k" && ((r.node.path === "pcbDrawing" && isDerivedKey(r.key)) || (r.node.path === "" && r.node.doc && r.key === "sourcePourSignature"))));
    const docFilter = onlyIds === undefined && hintOrIds && typeof hintOrIds === "object" && !Array.isArray(hintOrIds) && !(hintOrIds instanceof Set) && "documents" in hintOrIds ? hintOrIds.documents : undefined;
    const docMode = docFilter !== undefined;
    const docSet = docMode && docFilter !== true && typeof docFilter !== "function" ? new Set(docFilter) : null;
    if (docSet && !docSet.size) return [];
    const keepDoc = id => typeof id === "string" && id && (!docMode || docFilter === true || (typeof docFilter === "function" ? !!docFilter(id) : docSet.has(id)));
    const filter = docMode ? null : onlyIds !== undefined ? onlyIds : (hintOrIds instanceof Set || (Array.isArray(hintOrIds) && hintOrIds.every(x => typeof x === "string"))) ? hintOrIds : null;
    const out = new Set(), wanted = filter ? new Set(filter) : null;
    if (wanted && !wanted.size) return [];
    const keep = id => typeof id === "string" && id && (!wanted || wanted.has(id));
    const hasAuthDrawing = v => v !== undefined && (v?.t !== "o" || [...v.kids.keys()].some(k => !isDerivedKey(k)));
    if (sincePos != null) {
      if (sincePos < base || sincePos > j.end()) return null;
      for (let i = sincePos - base; i < log.length; i++) {
        const r = log[i]; if (r.t === "r") return null;
        if (isDerivedRec(r)) continue;
        if (docMode) {
          if (r.t === "e" || r.t === "s") {
            if (r.node.doc) { if (keepDoc(r.node.doc.ref?.id)) out.add(r.node.doc.ref.id); continue; }
            if (r.t === "s" && r.node.t === "l") {
              const {removed, inserted} = opsOf(r);
              for (const list of [removed, inserted]) for (const op of list) {
                if (keepDoc(op[1]?.id)) out.add(op[1].id);
                const raw = op[2]?.kids?.get("id"), oldId = typeof raw === "string" ? JSON.parse(raw) : ""; if (keepDoc(oldId)) out.add(oldId);
              }
            }
          } else if (r.t === "k" && r.node.doc) {
            if (r.node.path === "" && r.key === "pcbDrawing" && r.node.doc.ref?.kind === "pcb" && !hasAuthDrawing(r.before) && !hasAuthDrawing(r.after)) continue;
            if (keepDoc(r.node.doc.ref?.id)) out.add(r.node.doc.ref.id);
            if (r.node.path === "" && r.key === "id" && typeof r.before === "string") { const oldId = JSON.parse(r.before); if (keepDoc(oldId)) out.add(oldId); }
          }
          continue;
        }
        if (r.t === "e") {
          if (r.node.doc && r.node.path !== "items") { if (keep(r.node.doc.ref?.id)) out.add(r.node.doc.ref.id); continue; }
          if (keep(r.ref?.id)) out.add(r.ref.id);
          const oldId = shadowIdOf(valuesOf(r).before, r.ref, isSnap, snapField); if (keep(oldId)) out.add(oldId);
        } else if (r.t === "s") {
          if (r.node.doc && r.node.path !== "items") { if (keep(r.node.doc.ref?.id)) out.add(r.node.doc.ref.id); continue; }
          const {removed, inserted} = opsOf(r);
          for (const list of [removed, inserted]) for (const op of list) {
            const ref = op[1]; if (keep(ref?.id)) out.add(ref.id);
            if (r.node.t === "a") { const oldId = shadowIdOf(op[2], ref, isSnap, snapField); if (keep(oldId)) out.add(oldId); }
            else if (r.node.t === "l") for (const it of ref?.items || []) if (keep(it?.id)) out.add(it.id);
          }
        } else if (r.t === "k" && r.node.doc) {
          if (r.node.path === "" && r.key === "pcbDrawing" && r.node.doc.ref?.kind === "pcb" && !hasAuthDrawing(r.before) && !hasAuthDrawing(r.after)) continue;
          if (keep(r.node.doc.ref?.id)) out.add(r.node.doc.ref.id);
        }
      }
    }
    const checkArray = (n, liveList) => {
      if (n?.t !== "a") return;
      const list = Array.isArray(liveList) ? liveList : [];
      if (wanted) {
        const sid = shadowIndex(n, isSnap, snapField); let byId = null;
        const findLive = id => { if (!byId) { byId = new Map(); for (const it of list) if (typeof it?.id === "string" && it.id) byId.set(it.id, it); } return byId.get(id); };
        for (const id of wanted) {
          if (out.has(id)) continue;
          const at = sid.get(id);
          if (at !== undefined) {
            for (const i of typeof at === "number" ? [at] : at) {
              const e = n.refs[i], was = n.vals[i], now = list[i] === e ? e : findLive(id);
              if (!now || !sameItemVal(now, was, ops)) { out.add(id); break; }
            }
          } else if (findLive(id)) out.add(id);
        }
        return;
      }
      const liveByRef = new Map(), liveById = new Map(), seen = new Set();
      for (const it of list) if (it) { liveByRef.set(it, it); if (typeof it.id === "string" && it.id) liveById.set(it.id, it); }
      for (let i = 0; i < n.refs.length; i++) {
        const e = n.refs[i], was = n.vals[i];
        if (liveByRef.has(e) && sameItemVal(e, was, ops)) { if (typeof e?.id === "string" && e.id) seen.add(e.id); continue; }
        const oldId = shadowIdOf(was, e, isSnap, snapField);
        if (oldId) { seen.add(oldId); const now = liveByRef.has(e) && e?.id === oldId ? e : liveById.get(oldId); if (!now || !sameItemVal(now, was, ops)) out.add(oldId); }
        if (liveByRef.has(e) && typeof e?.id === "string" && e.id && e.id !== oldId) out.add(e.id);
      }
      for (const id of liveById.keys()) if (!seen.has(id)) out.add(id);
    };
    if (!docMode) checkArray(root.kids.get("library"), root.ref.library);
    const L = root.kids.get("documents");
    if (L?.t === "l") {
      const liveDocs = Array.isArray(root.ref.documents) ? root.ref.documents : [], liveDocSet = new Set(liveDocs), oldDocSet = new Set(L.refs);
      for (let k = 0; k < L.vals.length; k++) {
        const d = L.vals[k], doc = L.refs[k]; if (!doc) continue;
        const rawDocId = d?.kids?.get("id"), oldDocId = typeof rawDocId === "string" ? JSON.parse(rawDocId) : doc.id;
        if (!liveDocSet.has(doc)) {
          if (docMode) { if (keepDoc(doc.id)) out.add(doc.id); if (keepDoc(oldDocId)) out.add(oldDocId); continue; }
          if (keep(doc.id)) out.add(doc.id); if (keep(oldDocId)) out.add(oldDocId);
          const n = d?.kids?.get("items");
          if (n?.t === "a") for (let i = 0; i < n.refs.length; i++) { const e = n.refs[i], oldId = shadowIdOf(n.vals[i], e, isSnap, snapField); if (keep(e?.id)) out.add(e.id); if (keep(oldId)) out.add(oldId); }
          continue;
        }
        if (docMode) {
          if ((keepDoc(doc.id) || keepDoc(oldDocId)) && (!sameDocMetaVal(j, d, doc, isDerivedKey, ops) || !sameItemsArray(d?.kids?.get("items"), doc.items, ops))) {
            if (keepDoc(doc.id)) out.add(doc.id); if (keepDoc(oldDocId)) out.add(oldDocId);
          }
          continue;
        }
        if ((keep(doc.id) || keep(oldDocId)) && !sameDocMetaVal(j, d, doc, isDerivedKey, ops)) { if (keep(doc.id)) out.add(doc.id); if (keep(oldDocId)) out.add(oldDocId); }
        checkArray(d?.kids?.get("items"), doc.items);
      }
      for (const doc of liveDocs) if (doc && !oldDocSet.has(doc)) {
        if (docMode) { if (keepDoc(doc.id)) out.add(doc.id); continue; }
        if (keep(doc.id)) out.add(doc.id); for (const it of doc.items || []) if (keep(it?.id)) out.add(it.id);
      }
    }
    return [...out];
  }
  make.outerOf = outerOf;
  make._leafSid = _leafSid;
  make._changedIds = _changedIds;
  return make;
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleFixedJournal;
