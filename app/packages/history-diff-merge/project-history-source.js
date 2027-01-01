"use strict";
// Import immutable Git blobs using the same readers and assembly path as File › Open.
// Only the document and library data present in the revision belongs in the comparison.
globalThis.WaffleHistorySource = (() => {
  // Adjacent first-parent comparisons commonly share a complete immutable side.
  // Retain at most two small inputs in this cancellable worker; idle retirement drops both.
  const recent = new Map();
  function project(snapshot) {
    if (!snapshot?.blob) return null;
    if (recent.has(snapshot.blob)) return recent.get(snapshot.blob);
    const valid = Waffle.withRevisionIds(snapshot.blob, () => importSnapshot(snapshot));
    if (snapshot.files.reduce((n, f) => n + f.data.length, 0) <= 4 * 1024 * 1024) {
      recent.set(snapshot.blob, valid);
      if (recent.size > 2) recent.delete(recent.keys().next().value);
    }
    return valid;
  }
  function importSnapshot(snapshot) {
    const missing = snapshot.missing || [];
    const drawings = missing.filter(name => !/\.(schlib|pcblib)$/i.test(name));
    if (drawings.length) throw Error("Incomplete historical project · " + drawings.length + (drawings.length === 1 ? " referenced drawing" : " referenced drawings") + " unavailable.");
    const files = snapshot.files.map(f => ({name: f.name, altiumPath: f.altiumPath,
      bytes: WaffleImportFormats.base64(f.data)}));
    const first = files[0];
    if (files.length === 1 && !missing.length && /\.prjpcb$/i.test(first.name)) {
      const {manifest} = WaffleAltiumIO.read(first.name, first.bytes, {allowEmptyManifest: true});
      if (!manifest.paths.length) return WaffleHistorySummary.empty();
    }
    let results = WaffleImportFormats.readSet(files);
    if (files.some(f => /\.(schlib|pcblib)$/i.test(f.name))) {
      results = WaffleLibraryImportAltium.apply(results, files, {sha256: files.map(f =>
        /\.(schlib|pcblib)$/i.test(f.name) ? WaffleSourceFile.sha256(f.bytes) : null)});
    }
    const starter = Waffle.project(WaffleImportFormats.stem(first.name));
    const hasDrawings = results.some(result => result.documents.length);
    const design = Waffle.validate(WaffleImport.assemble(results, files, starter, null).after);
    const standard = new Set(WaffleParts.catalogue.map(d => d.id));
    design.documents = design.documents.filter(d => !d.importPlaceholder);
    design.library = design.library.filter(d => !standard.has(d.id));
    const project = hasDrawings ? design : {...WaffleHistorySummary.empty(), library: design.library};
    if (missing.length) Object.defineProperty(project, "historyMissingLibraries", {value: missing.length});
    return project;
  }
  return Object.freeze({project});
})();
