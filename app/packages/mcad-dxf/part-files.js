"use strict";

// WafflePartModels on the page, which reads the STEP files of parts (part-models.js): those of the project from its folder
// (folder-project.js), those that a KiCad part only names from the folders that the user chose for them (kicad-models.js).
//   open({ownerId, slot}, project, folder, signal) -> Promise of the bytes of one
//   read(project, docs, folder, {signal})          -> Promise of [{key, bytes}], for a worker
//   changes()                                      -> how often a file of KiCad's folders has become another one
//   meshes(project, doc, folder, SI, J)            -> the shapes for a check on the page: {modelMesh, reading}
(() => {
  const G = globalThis, {files, keyOf, unread, linkOf} = G.WafflePartModels;
  const models = async () => G.WaffleKiCadModels || await G.WaffleLazy.need("WaffleKiCadModels");
  async function open({ownerId, slot}, project, folder, signal) {
    const link = linkOf(slot);
    if (link) return (await models()).read(link, project.id);
    if (!folder?.readModel) throw Error("The project's folder is not open.");
    return folder.readModel({ownerId, modelRef: slot.model, signal});
  }
  // known: key -> stamp of what the asker has, which is left out; a file of KiCad's folders is known only as long as it is the
  // same one (its stamp goes with its bytes). links(link): which files of KiCad's folders are read. The bytes may be the folder's own (a file not
  // saved yet): send them, never transfer them.
  async function read(project, docs, folder, {signal, known, links = () => true} = {}) {
    const rows = [];
    for (const {ownerId, slot} of files(project, docs)) {
      const key = keyOf(slot);
      if (slot.model ? known?.has(key) || !folder?.readModel : !links(key)) continue;
      try {
        const file = !slot.model && await (await models()).find(key, project.id);
        signal?.throwIfAborted();
        if (!file) rows.push({key, bytes: await open({ownerId, slot}, project, folder, signal)});
        else if (known?.get(key) !== file.stamp) rows.push({key, stamp: file.stamp, bytes: await file.bytes()});
      }
      catch { signal?.throwIfAborted(); rows.push({key}); } // silent: probe. It stays a reference, and what needs it says that it was not read.
    }
    return rows;
  }

  let shown = new WeakMap();   // document -> key -> mesh, for as long as the document is open
  /** SI: the STEP reader (WaffleSTEPImport). J: the same in the background (step-jobs.js). modelMesh as WaffleSTEP.mesh
   *  takes it. reading: a promise while files are read that it does not have yet: ask again after it. A file that cannot be
   *  read is without a shape in that answer, and the next check reads it again. */
  function meshes(project, doc, folder, SI, J) {
    if (!shown.has(doc)) shown.set(doc, {held: new Map(), reading: null});
    const own = shown.get(doc), wanted = files(project, [doc]).filter(r => !own.held.has(keyOf(r.slot)));
    if (wanted.length && !own.reading) own.reading = J.readAssets(wanted.map(({ownerId, slot}) => ({...slot, ownerId, link: linkOf(slot)})), {readModel: a => open({ownerId: a.ownerId, slot: a}, project, folder)},
      (asset, mesh) => { own.held.set(keyOf(asset), mesh); }).catch(error => { for (const r of wanted) if (!own.held.has(keyOf(r.slot))) own.held.set(keyOf(r.slot), {parts: [], error: error.message}); }) // silent: probe. The held row says it, as for a file that cannot be read.
      .finally(() => { own.reading = null; });
    const held = new Map(own.held);
    if (!own.reading) for (const [key, mesh] of held) if (mesh.error) own.held.delete(key);
    return {reading: own.reading, modelMesh: (asset, text) => text ? SI.ensure(text) : unread(asset) && held.get(keyOf(asset)) || SI.cachedAsset(asset)};
  }
  G.addEventListener?.("atrium-kicad-models-change", () => { shown = new WeakMap(); });
  // What a check has read of the files is out of date after a change.
  const changes = () => G.WaffleKiCadModels?.changes() || 0;
  Object.assign(globalThis.WafflePartModels, {open, read, meshes, changes});
})();
