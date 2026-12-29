"use strict";

// WafflePartModels on the page, which reads the STEP files of parts (part-models.js): those of the project from its folder
// (folder-project.js), those that a KiCad part only names from the folders that the user chose for them (kicad-models.js).
//   open({ownerId, slot}, project, folder, signal) -> Promise of the bytes of one
//   read(project, docs, folder, {signal})          -> Promise of [{key, bytes}], for a worker
//   send(project, doc, folder, lacks, J, receive, signal) -> streams tessellated shapes to a check worker
//   changes()                                      -> how often a file of KiCad's folders has become another one
//   meshes(project, doc, folder, SI, J)            -> the shapes for a check on the page: {modelMesh, reading}
(() => {
  const G = globalThis, {files, named, keyOf, unread, linkOf, contentOf} = G.WafflePartModels;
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

  /** Reads what a check of this same design went without (its lacking()) in the background, J: step-jobs.js, and gives each to
   *  receive({key, stamp?, shape}, its buffers to transfer), for learn() where the design is checked. Nothing of them stays here. */
  async function send(project, doc, folder, lacks, J, receive, signal) {
    const keys = new Map(lacks.map(({key, at}) => [at, key])), found = [...named(project, doc)].filter(n => keys.has(n.at));
    const stamps = new Map(), K = found.some(({slot}) => !contentOf(slot, project) && linkOf(slot)) ? await models() : null;
    const assets = [];
    for (const {at, ownerId, slot} of found) {
      const key = keys.get(at), own = contentOf(slot, project), link = !own && linkOf(slot);
      if (own) { assets.push({key, ...(slot.zlib && !slot.stepText ? {zlib: slot.zlib} : {stepText: own})}); continue; }
      if (link) {
        try {
          const file = await K.find(link, project.id);
          signal?.throwIfAborted();
          stamps.set(key, file.stamp);
          assets.push({key, link, ownerId, file});
        } catch (error) { // silent: probe. The error is sent in the shape for the check to report.
          signal?.throwIfAborted();
          receive({key, shape: {parts: [], error: error.message}});
        }
        continue;
      }
      assets.push({key, model: slot.model, ownerId});
    }
    if (!assets.length) return;
    return J.readAssets(assets, {signal, readModel: a => a.file ? a.file.bytes() : open({ownerId: a.ownerId, slot: a}, project, folder, signal), keep: false}, ({key}, {parts, bbox, stats, notes, error}, own) => {
      const shape = {parts: parts.map(({positions, indices}) => ({positions, indices})), bbox, stats, notes, ...(error && {error})};
      receive({key, ...(stamps.has(key) && {stamp: stamps.get(key)}), shape}, own ? shape.parts.flatMap(p => [p.positions.buffer, p.indices.buffer]) : []);
    });
  }

  let shown = new WeakMap();   // document -> byte-bounded cache of key -> {mesh, bytes}, plus over-budget leftOut
  const MESH_LIMIT = 128 * 1048576;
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
  const linkRefresh = new Map();
  let refreshSeq = 0;
  /** SI: the STEP reader (WaffleSTEPImport). J: the same in the background (step-jobs.js). modelMesh as WaffleSTEP.mesh
   *  takes it. reading: a promise while files are read that it does not have yet: ask again after it. A file that cannot be
   *  read is without a shape in that answer, and the next check reads it again. Models that exceed MESH_LIMIT are recorded in
   *  leftOut until there is room for them, so callers do not re-queue them in a loop. */
  function meshes(project, doc, folder, SI, J) {
    if (!shown.has(doc)) shown.set(doc, {held: new Map(), leftOut: new Map(), at: new Map(), bytes: 0, reading: null});
    const own = shown.get(doc), needed = files(project, [doc]);
    if (!own.reading) {
      const keep = new Set(needed.map(r => keyOf(r.slot)));
      for (const [key, entry] of own.held) if (!keep.has(key) || (linkRefresh.get(key) || 0) > (own.at.get(key) || 0)) { own.bytes -= entry.bytes; own.held.delete(key); own.at.delete(key); }
      for (const [key, bytes] of own.leftOut) if (!keep.has(key) || (linkRefresh.get(key) || 0) > (own.at.get(key) || 0) || own.bytes + bytes <= MESH_LIMIT) own.leftOut.delete(key);
    }
    const wanted = needed.filter(r => !own.held.has(keyOf(r.slot)) && !own.leftOut.has(keyOf(r.slot)));
    if (wanted.length && !own.reading) {
      const gen = refreshSeq;
      own.reading = J.readAssets(wanted.map(({ownerId, slot}) => ({...slot, ownerId, link: linkOf(slot)})), {readModel: a => open({ownerId: a.ownerId, slot: a}, project, folder)},
        (asset, mesh) => { const k = keyOf(asset); own.at.set(k, gen); putShown(own, k, mesh); }).catch(error => { for (const r of wanted) if (!own.held.has(keyOf(r.slot)) && !own.leftOut.has(keyOf(r.slot))) putShown(own, keyOf(r.slot), {parts: [], error: error.message}); }) // silent: probe. The held row says it, as for a file that cannot be read.
        .finally(() => { own.reading = null; });
    }
    const snap = new Map([...own.held].map(([k, v]) => [k, v.mesh]));
    if (!own.reading) for (const [key, mesh] of snap) if (mesh.error) { own.bytes -= own.held.get(key)?.bytes || 0; own.held.delete(key); }
    return {reading: own.reading, modelMesh: (asset, text) => text ? SI.ensure(text) : unread(asset) && (getShown(own, keyOf(asset)) || snap.get(keyOf(asset))) || SI.cachedAsset(asset)};
  }
  G.addEventListener?.("atrium-kicad-models-change", () => { linkRefresh.clear(); shown = new WeakMap(); });
  G.addEventListener?.("atrium-kicad-models-refresh", e => {
    const links = e?.detail?.links;
    if (!links?.length) { linkRefresh.clear(); shown = new WeakMap(); return; }
    refreshSeq++;
    for (const k of links) linkRefresh.set(k, refreshSeq);
  });
  // What a check has read of the files is out of date after a change.
  const changes = () => G.WaffleKiCadModels?.changes() || 0;
  Object.assign(globalThis.WafflePartModels, {open, read, send, meshes, changes});
})();
