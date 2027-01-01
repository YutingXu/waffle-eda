"use strict";
// Generic definitions (generic-parts.js makes them): what a definition marked def.generic is, whether
// it was edited by hand, and the rule that a generic definition no placed part uses leaves the library
// with the edit that took its last part away, in the same undo step (so undo brings both back).
//
//   WaffleGenericDefinitions.isGeneric(def) / digestOf(def) / customised(def)
//   WaffleGenericDefinitions.removable(project, def)       -> a generic definition the rule may remove
//   WaffleGenericDefinitions.before(project, journal)      -> before an edit: what settle() needs of the design as it was
//   WaffleGenericDefinitions.settle(project, touched, doc, journal, was)
//                                                          -> the definitions an edit left unused, removed
//
// A definition edited by hand (customised: its geometry no longer matches generic.digest) is the
// person's own work and stays when its last part goes, as it stays when a part is regenerated (the
// generator never regenerates over it); so does a definition a component family names. A definition and
// the one its parts have on the other side of a board (mirrorOf, board-edit.js) are one: both stay while
// either has a part, and leave together. A project as it is opened keeps every definition: only an edit
// removes one.
//
// Loaded with the app and follows every edit (WaffleCommit); generic-parts.js reads its helpers.
globalThis.WaffleGenericDefinitions = (() => {
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  // ------------------------------------------------------------------ hashing (stable ids and digests)
  function fnv(text, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, "0");
  }
  const hash = text => fnv(text) + fnv(text, 0x9e3779b9);
  // JSON with sorted object keys, so equal values always hash alike.
  function canonical(v) {
    if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
    if (obj(v)) return "{" + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
    return JSON.stringify(v);
  }
  // (Layers by the names the file has, so a digest made before they were read as keys still matches. In keys: what two
  // definitions are compared by.)
  const digestOf = def => digestInKeys(WaffleLayers.definitionAsWritten(def));
  function digestInKeys(def) {
    const {symbol, schDrawing, footprint} = globalThis.Waffle.definitionGeometry(def);
    return hash(canonical({symbol: symbol || null, schDrawing: schDrawing || null, footprint: footprint || null}));
  }
  const isGeneric = d => !!d && obj(d.generic) && typeof d.generic.family === "string";
  const customised = d => isGeneric(d) && d.generic.digest !== digestOf(d);
  const familyMember = (project, id) => Array.isArray(project.componentFamilies) &&
    project.componentFamilies.some(f => Array.isArray(f?.members) && f.members.some(m => m?.defId === id));
  const removable = (project, def) => isGeneric(def) && !customised(def) && !familyMember(project, def.id);

  // The objects an edit's hint names, per document: Map document -> [object or id, …], or null when the
  // hint names no objects one by one (nothing declared, or a whole document). doc: the edited document.
  function named(project, touched, doc) {
    if (touched == null) return null;
    const list = Array.isArray(touched) ? touched : [touched], out = new Map();
    const docOf = d => typeof d === "string" ? project.documents?.find(x => x.id === d) : d;
    const add = (d, items) => { if (!d) return; let l = out.get(d); if (!l) out.set(d, l = []); for (const i of items) l.push(i); };
    const scopes = list.some(h => h && !h.kind && (h.doc?.items || h.library === true || Array.isArray(h.library) || h.fields));
    for (const h of list) {
      if (!h) continue;
      if (!scopes) { add(doc, [h]); continue; }
      if (h.kind || typeof h === "string") { add(doc, [h]); continue; }
      if (!h.items) continue;
      const d = docOf(h.doc) || doc;
      if (h.fields === true || d && h.items === d.items) return null;
      add(d, h.items);
    }
    return out;
  }
  // Before an edit: the journal's reading of each document brought up to date with what it recorded, so
  // that inside the edit it answers as the documents were before it (it costs the objects changed since
  // the last reading). A host without a journal is told which generic definitions had parts.
  function before(project, journal) {
    if (!Array.isArray(project?.documents)) return;
    if (!journal?.recordedItems) return project.library?.some(isGeneric) ? placed(project) : new Set();
    for (const d of project.documents) if (Array.isArray(d?.items)) journal.recordedItems(project, d);
  }
  const placed = project => {
    const out = new Set();
    for (const d of project.documents || []) for (const i of d?.items || []) if (i?.kind === "part") out.add(i.def);
    return out;
  };
  // Inside an edit (the journal still holds the project as it was before it): the generic definitions
  // the edit took the last part from, removed from the library and returned. touched is the edit's
  // hint (journal.js); the definitions the named objects were placed with before the edit are the
  // only ones that can have lost their last part, and the journal's parts-by-definition index tells
  // whether any part still uses one. An edit whose hint does not name its objects one by one takes the
  // definitions that had parts before it (the same index) and reads every placed part (what such an edit
  // costs the journal anyway). A definition no part used before the edit stays.
  function settle(project, touched, doc, journal, was) {
    if (!Array.isArray(project?.library) || !Array.isArray(project.documents)) return [];
    if (!journal?.recordedItems || !journal.partsOf) {
      const now = was?.size ? placed(project) : null;
      return now ? leave(project, new Set([...was].filter(id => !now.has(id)))) : [];
    }
    const byDoc = named(project, touched, doc);
    if (byDoc && !byDoc.size) return [];
    let unused = null;
    if (byDoc) {
      const left = new Set(), fresh = new Set();
      let read = false;
      for (const [d, items] of byDoc) {
        const entry = journal.recordedItems(project, d);
        for (const i of items) {
          // (a document whose list the journal cannot read as it was, one the edit replaced: the
          // definitions the named parts hold, and every placed part read)
          if (!entry) { if (obj(i) && i.kind === "part") left.add(i.def); read = true; continue; }
          const id = typeof i === "string" ? i : i?.id, was = entry.defs.get(id);
          if (was !== undefined) left.add(was);
          // (a part the edit placed or put in place of another: it uses its definition now)
          if (obj(i) && i.kind === "part" && entry.byId.get(id) !== i) fresh.add(i.def);
        }
      }
      unused = new Set();
      let usedNow = null;
      for (const id of left) {
        if (fresh.has(id)) continue;
        const parts = read ? null : journal.partsOf(project, [id], left, true);
        if (parts ? !parts.length : !(usedNow ??= placed(project)).has(id)) unused.add(id);
      }
    } else {
      const had = new Set();
      for (const d of project.documents) {
        if (!d || !Array.isArray(d.items)) continue;
        const entry = journal.recordedItems(project, d);
        if (!entry) return [];
        for (const id of entry.uses.keys()) had.add(id);
      }
      for (const d of project.documents) for (const i of d?.items || []) if (i?.kind === "part") had.delete(i.def);
      unused = had;
    }
    return leave(project, unused);
  }
  function leave(project, unused) {
    if (!unused.size) return [];
    const L = project.library, gone = new Set(), byId = new Map(), mirrorsByOwn = new Map();
    for (const d of L) {
      if (!d) continue;
      if (d.id != null && !byId.has(d.id)) byId.set(d.id, d);
      if (d.mirrorOf != null) {
        let list = mirrorsByOwn.get(d.mirrorOf);
        if (!list) mirrorsByOwn.set(d.mirrorOf, list = []);
        list.push(d);
      }
    }
    const familyDefs = new Set();
    if (Array.isArray(project.componentFamilies)) for (const f of project.componentFamilies) {
      if (Array.isArray(f?.members)) for (const m of f.members) if (m?.defId != null) familyDefs.add(m.defId);
    }
    let usedDefs = null;
    const isUsed = id => (usedDefs ??= placed(project)).has(id);
    const seenOwn = new Set();
    for (const id of unused) {
      const def = byId.get(id), own = def?.mirrorOf ? byId.get(def.mirrorOf) : def;
      if (!own || seenOwn.has(own)) continue;
      seenOwn.add(own);
      if (!isGeneric(own) || familyDefs.has(own.id) || customised(own)) continue;
      const mirrors = mirrorsByOwn.get(own.id);
      const both = mirrors ? [own, ...mirrors] : [own];
      if (both.every(d => unused.has(d.id) || !isUsed(d.id))) for (const d of both) gone.add(d);
    }
    if (!gone.size) return [];
    let w = 0;
    for (let r = 0; r < L.length; r++) if (!gone.has(L[r])) L[w++] = L[r];
    L.length = w;
    return [...gone];
  }
  globalThis.WaffleCommit?.follower({id: "generic-definitions", title: "Generic parts", stage: "library", needs: ["WaffleGenericDefinitions"],
    reads: (project, docs) => docs.some(d => d.items?.some(i => i.kind === "part")) && project.library.some(isGeneric),
    before(work) { work.generics = before(work.project, work.journal); },
    settle({project, touched, doc, journal, generics}) {
      const did = settle(project, touched, doc, journal, generics);
      return {did, ...(did.length ? {touched: [{library: did}]} : {})};
    }});
  return Object.freeze({fnv, hash, canonical, digestOf, digestInKeys, isGeneric, customised, removable, before, settle});
})();
