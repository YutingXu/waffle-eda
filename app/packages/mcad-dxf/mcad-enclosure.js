"use strict";
// A board's saved enclosure, read again from the project after it was opened (docs/mcad.md). The board keeps where the
// enclosure stands and the digest of its STEP file; the file is with the project's imports.
//
//   WaffleMCADEnclosure.restore(doc) -> Promise: the placed enclosure (WaffleMCADStep.current), or null without its file
//   WaffleMCADEnclosure.once(doc)    -> Promise: the same for the 3D view and the panel, which ask at each edit: null when it could not be read before
//   WaffleMCADEnclosure.ready(docs)  -> Promise: before a check of these boards
globalThis.WaffleMCADEnclosure = (() => {
  const G = globalThis, ST = G.WaffleMCADStep, MC = G.WaffleMCAD;
  // Its STEP file, {name, bytes}: kept on the board, else with the imports (known by its digest, so a copy of the board
  // finds it too). Null when neither has it.
  async function stored(e) {
    if (typeof e.text === "string") return {name: e.name, bytes: new TextEncoder().encode(e.text)};
    await G.WaffleNavHost.folderProject()?.ensureImportReports?.();
    const R = G.WaffleImportReports, of = p => p.files?.find(f => (f.path || f.name) === p.enclosure.file), group = R?.provenance().findLast(p => p.enclosure?.digest === e.digest && of(p));
    if (!group) return null;
    const [read] = of(group).bytes ? [group] : await R.withOriginals([group], undefined, group.enclosure.documentId);
    return of(read).bytes ? of(read) : null;
  }
  const reading = new WeakMap();
  function restore(doc) {
    const e = MC.peek(doc)?.enclosure, loaded = e ? ST.current(doc) : null, asked = reading.get(doc);
    if (!e || loaded) return Promise.resolve(loaded);
    if (asked?.digest === e.digest) return asked.done;
    const done = (async () => {
      const file = await stored(e);
      if (!file || ST.digest(new TextDecoder().decode(file.bytes)) !== e.digest) return null;
      const client = await G.WaffleLazy.need("WaffleTranslatorClient"), result = await client.import([{name: file.name, bytes: file.bytes}], {translator: "step"});
      const enc = ST.enclosure(result.provenance.mechanical.mesh, {name: e.name, digest: e.digest});
      enc.bytes = file.bytes.byteLength;
      if (!ST.current(doc) && MC.peek(doc)?.enclosure?.digest === e.digest) ST.attach(doc, enc);
      return ST.current(doc);
    })().finally(() => { reading.delete(doc); });
    reading.set(doc, {digest: e.digest, done});
    return done;
  }
  const tried = new WeakMap();
  function once(doc) {
    const digest = MC.peek(doc)?.enclosure?.digest;
    if (tried.get(doc) === digest) return reading.get(doc)?.done ?? Promise.resolve(null);
    tried.set(doc, digest);
    // One that was read is read again when it comes back, by undoing the import of another.
    return restore(doc).then(enc => { if (enc) tried.delete(doc); return enc; });
  }
  // The check says of an enclosure that is not there that it is not loaded; a file that cannot be read says why here. One
  // kept on the board as text needs nothing: the check reads it itself (collision-3d.js).
  const ready = docs => Promise.all(docs.filter(doc => !MC.peek(doc)?.enclosure?.text).map(doc => restore(doc).catch(error => G.WaffleNavHost.info(error.message))));
  return Object.freeze({restore, once, ready});
})();
