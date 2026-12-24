"use strict";
// File › Export › KiCad Symbol Library (.kicad_sym) / KiCad Footprint Library (.kicad_mod).
// Mirrors altium-project-export.js's library export actions: the translator worker produces
// the detached S-expression files and this UI module hands them to the host save bridge.
globalThis.WaffleKiCadLibraryUI = (() => {
  async function exportLibrary(host = globalThis.WaffleNavHost, scope = "kicad-sym") {
    const project = host.project(), rev = host.revision?.(), session = host.folderProject?.();
    if (session?.completeFor("export") === false) await session.requireClosure({purpose: "export"});
    await session?.ensureImportReports?.();
    if (host.project() !== project || host.revision?.() !== rev) throw Error("The project changed. Try exporting the library again.");
    const result = await WaffleTranslatorClient.export("kicad", project, {scope, provenance: globalThis.WaffleImportReports?.provenance() || []});
    if (host.project() !== project || host.revision?.() !== rev) throw Error("The project changed. Try exporting the library again.");
    const files = result.files || [];
    if (!files.length) throw Error("No KiCad library file was generated.");
    let outName, outData;
    if (files.length === 1) {
      outName = files[0].name.split("/").pop();
      outData = files[0].bytes ?? files[0].text;
    } else {
      outName = result.details?.name || "Library.pretty.zip";
      outData = WaffleZip.create(files.map(f => ({name: f.name, data: f.bytes ?? f.text})));
    }
    if (await (host.exportFile || WaffleIO.exportFile)(outName, outData)) {
      host.info?.("Exported " + outName);
      const notes = result.details?.diagnostics || [];
      if (notes.length) showNotes(outName, notes);
    }
    return result;
  }
  // What the format could not carry, as Export design lists it for a board.
  function showNotes(name, notes) {
    WaffleShell.dialog({title: "Export notes", body: [WaffleUIKit.section(name, {}, ...notes.map(note => {
      const line = document.createElement("p");
      line.className = "ui-section-note"; line.textContent = note;
      return line;
    }))], actions: [{label: "Close", role: "primary"}]});
  }
  const runLibraryAction = (h, scope) => exportLibrary(h, scope).catch(error => {
    if (error?.name !== "AbortError") (h.error || h.info)?.(error?.message || "KiCad library export failed.");
  });
  globalThis.WaffleNavCommon?.ready?.(h => {
    h.registerAction("export-kicad-sym", () => runLibraryAction(h, "kicad-sym"));
    h.registerAction("export-kicad-mod", () => runLibraryAction(h, "kicad-mod"));
  });
  return Object.freeze({exportLibrary});
})();
