"use strict";
if (!globalThis.WafflePartBody && typeof require === "function") require("./part-body.js");

// The STEP files of parts that are not in the design itself. An opened project folder keeps the files of its parts, and the design
// holds a reference to each, model: {sha256, byteLength}. A KiCad part can also name a file of KiCad's own model folders (a link,
// part-body.js linkOf), which stay on the device (kicad-models.js). What needs the shape of either reads it first:
//   part-files.js                              on the page: read(...) gives [{key, bytes}] of the files, meshes(...) their shapes
//   keep(rows), then fill(project)             in a worker that writes files, on its own copy of the design
//   learn(rows), then shape(slot)              where a design is checked: each file's shape, without its text
// The open project itself never gets the texts: they are most of the memory of a large board. A file that could not be
// read stays a reference, and the readers of the shape say so (step-export.js components).
globalThis.WafflePartModels = (() => {
  // The translators that write the shape or the height of a part.
  const writers = new Set(["step", "glb", "altium", "altium-source-copy", "idx", "idf", "kicad"]);
  const G = globalThis, linkOf = slot => G.WafflePartBody.linkOf(slot);
  const keyOf = slot => slot.model ? slot.model.sha256 + "/" + slot.model.byteLength : linkOf(slot);
  const unread = slot => !!slot?.model?.sha256 && typeof slot.stepText !== "string" && typeof slot.zlib !== "string" || !!linkOf(slot);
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

  // ---------------------------------------------------------------- where a design is checked (drc-worker.js, headless.js)
  // key -> {shape, stamp, missing}. shape: of the file (shapeOf of SI, WaffleSTEPImport), without parts when it could not be read.
  // A key of the project's own files names the content. A link is only a path: another file can come to be there.
  const shapes = new Map();
  /** rows: {key, bytes}, or {key, text} with the text already read. Each is read to its shape, and is not kept itself. One
   *  without either could not be read, until it comes again. Gives whether a shape is new. */
  function learn(rows, SI) {
    let news = false;
    for (const {key, stamp, bytes, text = bytes && new TextDecoder().decode(bytes)} of rows) {
      const had = shapes.get(key), missing = text == null;
      if (had && (missing ? had.missing || !key.startsWith("${") : !had.missing && !key.startsWith("${"))) continue;
      shapes.set(key, {stamp, missing, shape: missing ? SI.failure("The 3D model file could not be read.") : SI.shapeOf(text)}); news = true;
    }
    return news;
  }
  /** The shape of an unread reference, or null when no file has been learnt for it. */
  const shape = slot => unread(slot) && shapes.get(keyOf(slot))?.shape || null;
  /** The files these documents refer to that are not learnt yet: [{sha256, byteLength}], or {link, stamp} for one of KiCad's
   *  folders. asked: the keys asked for in this operation. Of the others, a link and a file that was missing are asked for again. */
  const wanted = (project, docs, asked = null) => files(project, docs).filter(({slot}) => { const key = keyOf(slot), had = shapes.get(key); return !had || !asked?.has(key) && (had.missing || !slot.model); })
    .map(({slot}) => slot.model ? {sha256: slot.model.sha256, byteLength: slot.model.byteLength} : {link: linkOf(slot), stamp: shapes.get(linkOf(slot))?.stamp});
  /** Lets go of the shapes that this design does not refer to, and every link (a path can lead to another file in another design). */
  function forget(project) {
    const used = shapes.size && new Set(files(project).map(r => keyOf(r.slot)));
    for (const key of shapes.keys()) if (key.startsWith("${") || !used.has(key)) shapes.delete(key);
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
    // A file from KiCad's folders keeps its path, which tells it apart in an exchange.
    if (kept.size) for (const {slot} of references(project)) { const own = kept.get(keyOf(slot)), link = linkOf(slot); if (own) Object.assign(slot, own, link && {link}); }
  }
  const clear = () => kept.clear();
  // On the page part-files.js adds open, read and meshes.
  return {writers, measured, files, keyOf, unread, linkOf, learn, shape, wanted, forget, keep, fill, clear};
})();
