"use strict";

// The STEP files of parts that a project folder keeps. An opened project holds a reference to each, model: {sha256,
// byteLength}, and not its text (stepText or zlib), which what needs the shape reads first:
//   read(project, docs, folder, {signal}) -> Promise of [{key, bytes}]   on the page, from the folder (folder-project.js)
//   keep(rows), then fill(project)                                       in a worker that writes files, on its own copy of the design
//   learn(rows), then shape(slot)                                        where a design is checked: each file's shape, without its text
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
  const measured = (project, doc) => G.WaffleRules.measuresBodies(G.WaffleRules.stored(doc, project), doc);
  // One of each file.
  const files = (project, docs) => [...new Map([...references(project, docs)].map(r => [keyOf(r.slot), r])).values()];
  // known: keys to leave out. The bytes may be the folder's own (a file not saved yet): send them, never transfer them.
  async function read(project, docs, folder, {signal, known} = /** @type {{signal?: AbortSignal, known?: Set<string>}} */ ({})) {
    const rows = [];
    for (const {ownerId, slot} of folder?.readModel ? files(project, docs) : []) {
      const key = keyOf(slot);
      if (known?.has(key)) continue;
      try { rows.push({key, bytes: await folder.readModel({ownerId, modelRef: slot.model, signal})}); }
      catch { signal?.throwIfAborted(); rows.push({key}); } // silent: probe. It stays a reference, and what needs it says that it was not read.
    }
    return rows;
  }

  // ---------------------------------------------------------------- where a design is checked (drc-worker.js, headless.js)
  // key -> the shape of a file (shapeOf of SI, WaffleSTEPImport), without parts when it could not be read.
  const shapes = new Map();
  /** rows: {key, bytes}, or {key, text} with the text already read. Each is read to its shape, and is not kept itself. One
   *  without either could not be read, until it comes again. */
  function learn(rows, SI) {
    for (const {key, bytes, text = bytes && new TextDecoder().decode(bytes)} of rows) if (!shapes.has(key) || shapes.get(key).error && text != null)
      shapes.set(key, text == null ? SI.failure("The 3D model file could not be read.") : SI.shapeOf(text));
  }
  /** The shape of an unread reference, or null when no file has been learnt for it. */
  const shape = slot => slot?.model?.sha256 && shapes.get(keyOf(slot)) || null;
  /** The files these documents refer to that are not learnt yet: [{sha256, byteLength}]. */
  const wanted = (project, docs) => files(project, docs).filter(r => !shapes.has(keyOf(r.slot))).map(({slot: {model}}) => ({sha256: model.sha256, byteLength: model.byteLength}));
  /** Lets go of the shapes that this design does not refer to. */
  function forget(project) {
    const used = shapes.size && new Set(files(project).map(r => keyOf(r.slot)));
    for (const key of shapes.keys()) if (!used.has(key)) shapes.delete(key);
  }

  // ---------------------------------------------------------------- in a worker that writes files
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
  const shown = new WeakMap(), MESH_LIMIT = 128 * 1048576;   // document -> byte-bounded cache of key -> {mesh, bytes}, plus over-budget leftOut
  const meshBytes = r => (r?.parts || []).reduce((n, p) => n + (p.positions?.byteLength || 0) + (p.normals?.byteLength || 0) + (p.indices?.byteLength || 0), 0);
  function putShown(own, key, mesh) {
    if (own.held.has(key)) { own.bytes -= own.held.get(key).bytes; own.held.delete(key); }
    own.leftOut.delete(key);
    const bytes = meshBytes(mesh);
    if (bytes && own.bytes + bytes > MESH_LIMIT) { own.leftOut.set(key, bytes); return; }
    own.held.set(key, {mesh, bytes}); own.bytes += bytes;
  }
  function getShown(own, key) {
    const entry = own.held.get(key);
    if (!entry) return null;
    own.held.delete(key); own.held.set(key, entry);
    return entry.mesh;
  }
  /** SI: the STEP reader (WaffleSTEPImport). J: the same in the background (step-jobs.js). modelMesh as WaffleSTEP.mesh
   *  takes it. reading: a promise while files are read that it does not have yet: ask again after it. A file that cannot be
   *  read is without a shape in that answer, and the next check reads it again. Models that exceed MESH_LIMIT are recorded in
   *  leftOut until there is room for them, so callers do not re-queue them in a loop. */
  function meshes(project, doc, folder, SI, J) {
    if (!shown.has(doc)) shown.set(doc, {held: new Map(), leftOut: new Map(), bytes: 0, reading: null});
    const own = shown.get(doc), needed = files(project, [doc]);
    if (!own.reading) {
      const keep = new Set(needed.map(r => keyOf(r.slot)));
      for (const [key, entry] of own.held) if (!keep.has(key)) { own.bytes -= entry.bytes; own.held.delete(key); }
      for (const [key, bytes] of own.leftOut) if (!keep.has(key) || own.bytes + bytes <= MESH_LIMIT) own.leftOut.delete(key);
    }
    const wanted = needed.filter(r => !own.held.has(keyOf(r.slot)) && !own.leftOut.has(keyOf(r.slot)));
    if (wanted.length && !own.reading) own.reading = J.readAssets(wanted.map(({ownerId, slot}) => ({...slot, ownerId})),
      {readModel: a => { if (!folder?.readModel) throw Error("The project's folder is not open."); return folder.readModel({ownerId: a.ownerId, modelRef: a.model}); }},
      (asset, mesh) => { putShown(own, keyOf(asset), mesh); }).catch(error => { for (const r of wanted) if (!own.held.has(keyOf(r.slot)) && !own.leftOut.has(keyOf(r.slot))) putShown(own, keyOf(r.slot), {parts: [], error: error.message}); }) // silent: probe. The held row says it, as for a file that cannot be read.
      .finally(() => { own.reading = null; });
    const snap = new Map([...own.held].map(([k, v]) => [k, v.mesh]));
    if (!own.reading) for (const [key, mesh] of snap) if (mesh.error) { own.bytes -= own.held.get(key)?.bytes || 0; own.held.delete(key); }
    return {reading: own.reading, modelMesh: (asset, text) => text ? SI.ensure(text) : asset?.model && (getShown(own, keyOf(asset)) || snap.get(keyOf(asset))) || SI.cachedAsset(asset)};
  }
  return Object.freeze({writers, measured, read, learn, shape, wanted, forget, keep, fill, clear, meshes});
})();
