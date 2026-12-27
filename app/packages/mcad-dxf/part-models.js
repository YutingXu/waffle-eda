"use strict";

// The STEP files of parts that a project folder keeps. An opened project holds a reference to each, model: {sha256,
// byteLength}, and not its text (stepText or zlib), which what needs the shape reads first:
//   read(project, docs, folder, {signal}) -> Promise of [{key, bytes}]   on the page, from the folder (folder-project.js)
//   keep(rows), then fill(project)                                       in a worker that writes files, on its own copy of the design
//   learn(rows), then shape(slot)                                        where a design is checked: each file's shape, without its text
//   lacking(project, doc), then on the page shapes(...)                  the same, read in the background when a check asks for it
//   meshes(project, doc, folder, SI, J)  -> the shapes for a check on the page: {modelMesh, reading}
// The open project itself never gets the texts: they are most of the memory of a large board. A file that could not be
// read stays a reference, and the readers of the shape say so (step-export.js components).
globalThis.WafflePartModels = (() => {
  // The translators that write the shape or the height of a part.
  const writers = new Set(["step", "glb", "altium", "altium-source-copy", "idx", "idf", "kicad"]);
  const G = globalThis, keyOf = slot => slot.model.sha256 + "/" + slot.model.byteLength;
  const unread = slot => !!slot?.model?.sha256 && typeof slot.stepText !== "string" && typeof slot.zlib !== "string";
  // What a slot holds of its file itself, in a design that was imported and not saved yet.
  const contentOf = (slot, project = null) => slot?.stepText || project?.blobs?.[slot?.sha256]?.stepText || slot?.zlib || null;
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
  /** The slots of this board and of the library, each by a name that holds in every copy of the design. */
  function* named(project, doc) {
    const all = (kind, owner) => [...slotsOf(owner)].map((slot, k) => ({at: [kind, owner.id, k].join("/"), ownerId: owner.id, slot}));
    yield* all("board", doc);
    for (const i of doc.items) if (i.kind === "part" && i.model3d) yield {at: "part/" + i.id, ownerId: doc.id, slot: i.model3d};
    for (const def of project.library || []) yield* all("library", def);
  }
  /** Whether the checks of this board measure the bodies of parts. */
  const measured = (project, doc) => G.WaffleRules.measuresBodies(G.WaffleRules.stored(doc, project), doc);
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

  // ---------------------------------------------------------------- where a design is checked (drc-worker.js, headless.js)
  // key -> the shape of a file (shapeOf of SI, WaffleSTEPImport), without parts when it could not be read.
  // contents: what a slot holds itself -> its key here. asked: the keys of what a check went without.
  const shapes = new Map(), contents = new Map(), asked = new Set();
  let numbered = 0, changes = 0;
  /** rows: {key, bytes}, {key, text} with the text already read, or {key, shape} that another thread made of it. Each is read
   *  to its shape, and is not kept itself. One without any could not be read, until it comes again. */
  function learn(rows, SI) {
    for (const {key, bytes, shape: made, text = bytes && new TextDecoder().decode(bytes)} of rows) if (!shapes.has(key) || shapes.get(key).error && (made || text != null))
      changes++, shapes.set(key, made || (text == null ? SI.failure("The 3D model file could not be read.") : SI.shapeOf(text)));
  }
  /** Moves whenever a file has been learnt. */
  const learnt = () => changes;
  /** The shape learnt of a slot's file, or null. ask: the caller goes without it for now, and lacking() names it. */
  function shape(slot, ask = false) {
    const own = contentOf(slot);
    if (own && ask && !contents.has(own)) contents.set(own, "#" + ++numbered);
    const key = own ? contents.get(own) : slot?.model?.sha256 && keyOf(slot), known = key && shapes.get(key);
    if (ask && key && !known) asked.add(key);
    return known || null;
  }
  /** The files that a check of this board went without and that have not been learnt since: [{key, at}], for shapes() on the
   *  page. Lets go of the shapes of what the design no longer holds. */
  function lacking(project, doc) {
    for (const key of asked) if (shapes.has(key)) asked.delete(key);
    if (!asked.size) return [];
    const at = new Map(), held = new Set();
    for (const {at: name, slot} of named(project, doc)) {
      const own = contentOf(slot, project), key = own ? contents.get(own) : unread(slot) && keyOf(slot);
      if (own) held.add(own);
      if (key && asked.has(key) && !at.has(key)) at.set(key, name);
    }
    for (const [own, key] of contents) if (!held.has(own)) { contents.delete(own); shapes.delete(key); }
    asked.clear(); for (const key of at.keys()) asked.add(key);
    return [...at].map(([key, name]) => ({key, at: name}));
  }
  /** The files these documents refer to that are not learnt yet: [{sha256, byteLength}]. */
  const wanted = (project, docs) => files(project, docs).filter(r => !shapes.has(keyOf(r.slot))).map(({slot: {model}}) => ({sha256: model.sha256, byteLength: model.byteLength}));
  /** Lets go of the shapes that this design does not refer to. */
  function forget(project) {
    const used = shapes.size && new Set(files(project).map(r => keyOf(r.slot)));
    for (const key of shapes.keys()) if (!used.has(key)) shapes.delete(key);
    contents.clear(); asked.clear();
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
  const shown = new WeakMap();   // document -> key -> mesh, for as long as the document is open
  /** SI: the STEP reader (WaffleSTEPImport). J: the same in the background (step-jobs.js). modelMesh as WaffleSTEP.mesh
   *  takes it. reading: a promise while files are read that it does not have yet: ask again after it. A file that cannot be
   *  read is without a shape in that answer, and the next check reads it again. */
  function meshes(project, doc, folder, SI, J) {
    if (!shown.has(doc)) shown.set(doc, {held: new Map(), reading: null});
    const own = shown.get(doc), wanted = files(project, [doc]).filter(r => !own.held.has(keyOf(r.slot)));
    if (wanted.length && !own.reading) own.reading = J.readAssets(wanted.map(({ownerId, slot}) => ({...slot, ownerId})),
      {readModel: readFrom(folder)},
      (asset, mesh) => { own.held.set(keyOf(asset), mesh); }).catch(error => { for (const r of wanted) if (!own.held.has(keyOf(r.slot))) own.held.set(keyOf(r.slot), {parts: [], error: error.message}); }) // silent: probe. The held row says it, as for a file that cannot be read.
      .finally(() => { own.reading = null; });
    const held = new Map(own.held);
    if (!own.reading) for (const [key, mesh] of held) if (mesh.error) own.held.delete(key);
    return {reading: own.reading, modelMesh: (asset, text) => text ? SI.ensure(text) : asset?.model && held.get(keyOf(asset)) || SI.cachedAsset(asset)};
  }
  // The slots of a design whose bytes are in its folder.
  const readFrom = folder => a => { if (!folder?.readModel) throw Error("The project's folder is not open."); return folder.readModel({ownerId: a.ownerId, modelRef: a.model}); };
  /** Reads what a check of this same design went without (its lacking()) in the background, J: step-jobs.js, and gives each to
   *  receive({key, shape}, its buffers to transfer), for learn() where the design is checked. Nothing of them stays here. */
  function send(project, doc, folder, lacks, J, receive, signal) {
    const keys = new Map(lacks.map(({key, at}) => [at, key])), found = [...named(project, doc)].filter(n => keys.has(n.at));
    const assets = found.map(({at, ownerId, slot}) => ({key: keys.get(at), ...(contentOf(slot, project) ? slot.zlib && !slot.stepText ? {zlib: slot.zlib} : {stepText: contentOf(slot, project)} : {model: slot.model, ownerId})}));
    return J.readAssets(assets, {signal, readModel: readFrom(folder), keep: false}, ({key}, {parts, bbox, stats, notes, error}, own) => {
      const shape = {parts: parts.map(({positions, indices}) => ({positions, indices})), bbox, stats, notes, ...(error && {error})};
      receive({key, shape}, own ? shape.parts.flatMap(p => [p.positions.buffer, p.indices.buffer]) : []);
    });
  }
  return Object.freeze({writers, measured, named, read, learn, learnt, shape, lacking, send, wanted, forget, keep, fill, clear, meshes});
})();
