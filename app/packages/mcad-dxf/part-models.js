"use strict";

// The STEP files of parts that a project folder keeps. An opened project holds a reference to each, model: {sha256,
// byteLength}, and not its text (stepText or zlib), which what needs the shape reads first:
//   read(project, docs, folder, {signal}) -> Promise of [{key, bytes}]   on the page, from the folder (folder-project.js)
//   keep(rows), then fill(project)                                       in a worker, on its own copy of the design
//   meshes(project, doc, folder, SI, J)  -> the shapes for a check on the page: {modelMesh, reading}
// The open project itself never gets the texts: they are most of the memory of a large board. A file that could not be
// read stays a reference, and the readers of the shape say so (step-export.js components).
globalThis.WafflePartModels = (() => {
  // The translators that write the shape or the height of a part.
  const writers = new Set(["step", "glb", "altium", "altium-source-copy", "idx", "idf", "kicad"]);
  const G = globalThis, keyOf = slot => slot.model.sha256 + "/" + slot.model.byteLength;
  const unread = slot => !!slot?.model?.sha256 && typeof slot.stepText !== "string" && typeof slot.zlib !== "string";
  function* slotsOf(owner) {
    for (const o of [owner, owner?.footprint, ...(Array.isArray(owner?.footprints) ? owner.footprints : [])]) if (o) yield* [o.model3d, ...(o.bodyModels || [])];
  }
  /** Every unread reference of these documents (default all) and of the library parts they place or a variant fits. */
  function* references(project, docs = null) {
    const parts = (docs || project.documents || []).flatMap(d => (d.items || []).filter(i => i.kind === "part").map(part => ({doc: d, part})));
    const used = docs && new Set([...parts.map(p => p.part.def), ...(project.variants || []).flatMap(v => Object.values(v.parts || {}).map(e => e?.alternate?.def))]);
    if (used) for (const def of project.library || []) if (def.mirrorOf && used.has(def.id)) used.add(def.mirrorOf);
    for (const d of docs || project.documents || []) for (const slot of slotsOf(d)) if (unread(slot)) yield {ownerId: d.id, slot};
    for (const {doc, part} of parts) if (unread(part.model3d)) yield {ownerId: doc.id, slot: part.model3d};
    for (const def of project.library || []) if (!used || used.has(def.id)) for (const slot of slotsOf(def)) if (unread(slot)) yield {ownerId: def.id, slot};
  }
  /** Whether the checks of this board measure the bodies of parts. */
  const measured = (project, doc) => !!doc.mcad?.enclosure || !!G.WaffleMCADStep?.current(doc) ||
    !!G.WaffleRules?.stored(doc, project)?.list?.some(r => ["componentClearance", "componentHeight"].includes(r.type) && r.enabled !== false);
  // One of each file.
  const files = (project, docs) => [...new Map([...references(project, docs)].map(r => [keyOf(r.slot), r])).values()];
  // known: keys to leave out. The bytes may be the folder's own (a file not saved yet): send them, never transfer them.
  async function read(project, docs, folder, {signal, known} = {}) {
    const rows = [];
    for (const {ownerId, slot} of folder?.readModel ? files(project, docs) : []) {
      const key = keyOf(slot);
      if (known?.has(key)) continue;
      try { rows.push({key, bytes: await folder.readModel({ownerId, modelRef: slot.model, signal})}); }
      catch { signal?.throwIfAborted(); rows.push({key}); } // silent: probe. It stays a reference, and what needs it says that it was not read.
    }
    return rows;
  }

  // ---------------------------------------------------------------- in a worker
  const kept = new Map();
  function keep(rows) {
    for (const {key, bytes} of rows) if (bytes && !kept.has(key)) {
      let own;
      try { own = {stepText: new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes)}; }
      catch { own = {zlib: G.WaffleImportFormats.stepZlib(bytes)}; } // silent: probe. The text is not UTF-8, so its bytes are kept as they are.
      kept.set(key, own);
    }
  }
  function fill(project) {
    if (kept.size) for (const {slot} of references(project)) Object.assign(slot, kept.get(keyOf(slot)));
  }
  const clear = () => kept.clear();

  // ---------------------------------------------------------------- on the page
  const shapes = new WeakMap();   // document -> key -> mesh, for as long as the document is open
  /** SI: the STEP reader (WaffleSTEPImport). J: the same in the background (WaffleSTEPJobs). modelMesh as WaffleSTEP.mesh takes it. reading: a promise while files are read that it does not have yet. A file
   *  that cannot be read is held without a shape, and not read again. */
  function meshes(project, doc, folder, SI, J) {
    if (!shapes.has(doc)) shapes.set(doc, {held: new Map(), reading: null});
    const own = shapes.get(doc), wanted = files(project, [doc]).filter(r => !own.held.has(keyOf(r.slot)));
    if (wanted.length && !own.reading) own.reading = J.readAssets(wanted.map(({ownerId, slot}) => ({...slot, ownerId})),
      {readModel: a => { if (!folder?.readModel) throw Error("The project's folder is not open."); return folder.readModel({ownerId: a.ownerId, modelRef: a.model}); }},
      (asset, mesh) => { own.held.set(keyOf(asset), mesh); }).catch(error => { for (const r of wanted) if (!own.held.has(keyOf(r.slot))) own.held.set(keyOf(r.slot), {parts: [], error: error.message}); }) // silent: probe. The held row says it, as for a file that cannot be read.
      .finally(() => { own.reading = null; });
    return {reading: own.reading, modelMesh: (asset, text) => text ? SI.ensure(text) : asset?.model && own.held.get(keyOf(asset)) || SI.cachedAsset(asset)};
  }
  return Object.freeze({writers, measured, read, keep, fill, clear, meshes});
})();
