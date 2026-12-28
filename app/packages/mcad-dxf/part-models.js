"use strict";
if (!globalThis.WafflePartBody && typeof require === "function") require("./part-body.js");

// The STEP files of parts that are not in the design itself. An opened project folder keeps the files of its parts, and the design
// holds a reference to each, model: {sha256, byteLength}. A KiCad part can also name a file of KiCad's own model folders (a link,
// part-body.js linkOf), which stay on the device (kicad-models.js). What needs the shape of either reads it first:
//   part-files.js                              on the page: read(...) gives [{key, bytes}], send(...) streams shapes, meshes(...) their shapes
//   keep(rows), then fill(project)             in a worker that writes files, on its own copy of the design
//   learn(rows), then shape(slot)              where a design is checked: each file's shape, without its text
//   lacking(project, doc), then send(...)      the same, read in the background when an online check asks for it
// The open project itself never gets the texts: they are most of the memory of a large board. A file that could not be
// read stays a reference, and the readers of the shape say so (step-export.js components).
globalThis.WafflePartModels = (() => {
  // The translators that write the shape or the height of a part.
  const writers = new Set(["step", "glb", "altium", "altium-source-copy", "idx", "idf", "kicad"]);
  const G = globalThis, linkOf = slot => G.WafflePartBody.linkOf(slot);
  const keyOf = slot => slot.model ? slot.model.sha256 + "/" + slot.model.byteLength : linkOf(slot);
  const unread = slot => !!slot?.model?.sha256 && typeof slot.stepText !== "string" && typeof slot.zlib !== "string" || !!linkOf(slot);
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
  /** One slot for each file that these documents refer to: [{ownerId, slot}]. */
  const files = (project, docs) => [...new Map([...references(project, docs)].map(r => [keyOf(r.slot), r])).values()];

  // ---------------------------------------------------------------- where a design is checked (drc-worker.js, headless.js)
  // key -> {shape, stamp, missing}. shape: of the file (shapeOf of SI, WaffleSTEPImport), without parts when it could not be read.
  // A key of the project's own files names the content. A link is only a path: another file can come to be there.
  // contents: what a slot holds itself -> its key here. needed: the keys of what a check went without.
  const shapes = new Map(), contents = new Map(), needed = new Set();
  let numbered = 0, learntCount = 0, linkCount = 0;
  /** rows: {key, stamp?, bytes?, shape?, text?, drop?}. Each is read to its shape, and is not kept itself. One without
   *  any could not be read, until it comes again. drop: drops a link (or all links for key "${") when KiCad folders change.
   *  Gives whether any shape changed. */
  function learn(rows, SI) {
    let news = false;
    for (const {key, stamp, bytes, shape: made, text = bytes && new TextDecoder().decode(bytes), drop} of rows) {
      if (drop) {
        if (key === "${") {
          for (const k of [...shapes.keys()]) if (k.startsWith("${")) { shapes.delete(k); learntCount++; linkCount++; news = true; }
        } else if (shapes.delete(key)) { learntCount++; if (key.startsWith("${")) linkCount++; news = true; }
        continue;
      }
      const had = shapes.get(key), missing = !made && text == null || !!made?.error;
      if (had && (missing ? had.missing || !key.startsWith("${") : !had.missing && (!key.startsWith("${") || stamp != null && had.stamp === stamp))) continue;
      shapes.set(key, {stamp, missing, shape: made || (text == null ? SI.failure("The 3D model file could not be read.") : SI.shapeOf(text))});
      learntCount++;
      if (key.startsWith("${")) linkCount++;
      news = true;
    }
    return news;
  }
  /** Moves whenever a file has been learnt or a linked model dropped. */
  const learnt = () => learntCount;
  /** Moves whenever a KiCad linked model has been learnt, replaced or dropped. */
  const linkChanges = () => linkCount;
  /** The shape learnt of a slot's file, or null. ask: the caller goes without it for now, and lacking() names it. */
  function shape(slot, ask = false) {
    const own = contentOf(slot);
    if (own && ask && !contents.has(own)) contents.set(own, "#" + ++numbered);
    const key = own ? contents.get(own) : unread(slot) && keyOf(slot), known = key && shapes.get(key)?.shape;
    if (ask && key && !known) needed.add(key);
    return known || null;
  }
  /** The files that a check of this board went without and that have not been learnt since: [{key, at}], for send() on the
   *  page. Lets go of the shapes of what the design no longer holds. */
  function lacking(project, doc) {
    for (const key of needed) if (shapes.has(key)) needed.delete(key);
    if (!needed.size) return [];
    const at = new Map(), held = new Set();
    for (const {at: name, slot} of named(project, doc)) {
      const own = contentOf(slot, project), key = own ? contents.get(own) : unread(slot) && keyOf(slot);
      if (own) held.add(own);
      if (key && needed.has(key) && !at.has(key)) at.set(key, name);
    }
    for (const [own, key] of contents) if (!held.has(own)) { contents.delete(own); shapes.delete(key); }
    needed.clear(); for (const key of at.keys()) needed.add(key);
    return [...at].map(([key, name]) => ({key, at: name}));
  }
  /** The files these documents refer to that are not learnt yet: [{sha256, byteLength}], or {link, stamp} for one of KiCad's
   *  folders. asked: the keys asked for in this operation. Of the others, a link and a file that was missing are asked for again. */
  const wanted = (project, docs, asked = null) => files(project, docs).filter(({slot}) => { const key = keyOf(slot), had = shapes.get(key); return !had || !asked?.has(key) && (had.missing || !slot.model); })
    .map(({slot}) => slot.model ? {sha256: slot.model.sha256, byteLength: slot.model.byteLength} : {link: linkOf(slot), stamp: shapes.get(linkOf(slot))?.stamp});
  /** Lets go of the shapes that this design does not refer to, and every link (a path can lead to another file in another design). */
  function forget(project) {
    const used = shapes.size && new Set(files(project).map(r => keyOf(r.slot)));
    for (const key of shapes.keys()) if (key.startsWith("${") || !used.has(key)) shapes.delete(key);
    contents.clear(); needed.clear();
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
  function keptOf(slot) {
    if (!kept.size || !slot) return null;
    const key = keyOf(slot);
    return key ? kept.get(key) || null : null;
  }
  function fill(project) {
    // A file from KiCad's folders keeps its path, which tells it apart in an exchange.
    // Returns a restore function so callers holding cached designs can revert any temporary payload properties.
    const added = [];
    if (kept.size) for (const {slot} of references(project)) {
      const own = kept.get(keyOf(slot)), link = linkOf(slot);
      if (!own) continue;
      const keys = [];
      for (const [k, v] of Object.entries(own)) if (!(k in slot)) { slot[k] = v; keys.push(k); }
      if (link && !("link" in slot)) { slot.link = link; keys.push("link"); }
      if (keys.length) added.push([slot, keys]);
    }
    return () => { for (const [slot, keys] of added) for (const k of keys) delete slot[k]; };
  }
  const clear = () => kept.clear();
  const isProjectLink = link => G.WafflePartBody.isProjectLink(link);
  // On the page part-files.js adds open, read, send, meshes and changes.
  return /** @type {any} */ ({writers, measured, files, named, keyOf, unread, linkOf, isProjectLink, contentOf, learn, learnt, linkChanges, shape, lacking, wanted, forget, keep, keptOf, fill, clear});
})();
