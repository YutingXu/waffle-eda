"use strict";

// File › Export › Altium Project. The worker returns the actual ASCII design files;
// the editor only presents the review and packages their original encoded bytes.
globalThis.WaffleAltiumProjectExport = (() => {
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  // A file's counts read as words: "1 arc", "3 classes", "2 sheet symbols" (the worker's keys are plural nouns).
  const words = key => key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const one = many => many.replace(/(ss|sh|ch|x)es$/, "$1").replace(/ies$/, "y").replace(/s$/, "");
  const counted = (n, key) => { const many = words(key); return WaffleI18n.plural(n, one(many), many); };
  async function open(host = globalThis.WaffleNavHost) {
    const PS = globalThis.WaffleProjectSession, held = PS.capture(host, {object: false});
    let unchanged = PS.holdRevision(host), pageMode;
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    const files = K.list([], {role: "list", label: "Files"}), guidance = el("p"), notes = K.section("Export details", {collapsible: true, open: false});
    guidance.hidden = true;
    const changed = "The project changed. Open Export Altium Project again.";
    const check = () => { if (!held()) throw Error(changed); };
    const say = text => d.update({status: text});
    let result;
    const go = {label: "Export…", role: "primary", disabled: true, run: async () => {
      try {
        check();
        if (!unchanged()) { await review(pageMode); if (result?.files.length) say("The project changed. Review the files again."); return false; }
        const prefix = result.details.archivePrefix?.replace(/\/$/, "") || "";
        const bytes = WaffleZip.create(result.files.map(f => ({name: prefix ? prefix + "/" + f.name : f.name, data: f.bytes ?? f.text})));
        if (await (host.exportFile || WaffleIO.exportFile)(result.details.name, bytes)) { host.info?.("Exported " + result.details.name + " (preview)"); return; }
      } catch (error) { say(error.message); }
      return false;
    }};
    const native = {label: "Export Altium source copy…", role: "utility", run: () => {
      const originals = host.project().documents.filter(doc => {
        const source = globalThis.WaffleImportReports?.sourceDocument(doc) || doc;
        return doc.kind === "pcb" && source.sourceEncoding !== "ascii" && /\.pcbdoc$/i.test(source.sourceName || "");
      });
      const chosen = originals.find(b => b.id === host.currentId()) || originals[0];
      if (!chosen || !held()) { say(changed); return false; }
      host.selectDocument(chosen.id); host.act("export");
    }};
    const split = {label: "One sheet per frame", role: "utility", run: async () => {
      await review("frames");
      if (result?.files.length) split.button.hidden = true;
      return false;
    }};
    // The focus starts on Cancel, as it did before the builder: Enter at the start writes nothing.
    const cancel = {label: "Cancel", role: "dismiss", focus: true}, request = new AbortController(), session = host.folderProject?.();
    const d = globalThis.WaffleShell.dialog({title: "Export Altium project (ASCII)", badges: [["Preview"]], status: "Preparing project files…",
      body: [el("p", "Extract the ZIP into one folder, then open the .PrjPcb in Altium Designer. It includes an ASCII SchDoc for each sheet and PcbDoc for each board."), files, guidance, notes],
      actions: [native, split, cancel, go], onClose() { request.abort(); }});
    native.button.hidden = split.button.hidden = true;
    async function review(mode) {
      try {
        pageMode = mode; result = null; unchanged = PS.holdRevision(host);
        result = await WaffleTranslatorClient.export("altium", host.project(), {scope: "project", pageMode, provenance: globalThis.WaffleImportReports?.provenance() || []});
        if (!d.open) return;
        const outputs = result.details.outputs || result.files;
        let models = 0;
        const rows = [];
        for (const file of outputs) {
          if (WaffleTranslatorRegistry.forName(file.name)?.id === "step") { models++; continue; }
          const counts = Object.entries(file.counts || {}).filter(([, value]) => value).map(([k, v]) => counted(v, k));
          rows.push(K.row({title: file.name, detail: counts.join(", ") || null, role: "listitem"}));
        }
        if (models) rows.push(K.row({title: models + " STEP companion " + (models === 1 ? "file" : "files"), role: "listitem"}));
        files.replaceChildren(...rows);
        const step = result.report.notes.find(note => /choose Embed Model/i.test(note));
        const source = result.report.notes.find(note => /export design.*Altium source copy/i.test(note));
        if (step || source) {
          guidance.textContent = [step, source].filter(Boolean).join(" ");
          guidance.hidden = false; native.button.hidden = !source;
        }
        const head = notes.querySelector(".ui-section-title");
        notes.replaceChildren(notes.firstChild, ...result.report.notes.map(note => el("p", note, "ui-section-note")));
        head.replaceChildren("Export details ", K.count(result.report.notes.length));
        go.button.disabled = !result.files.length; say("");
      } catch (error) { if (d.open) say(error.message); }
    }
    try {
      if (session?.completeFor("export") === false) {
        await session.requireClosure({purpose: "export", signal: request.signal});
      }
      await session?.ensureImportReports?.();
      if (!d.open) return d;
      check();
      const large = globalThis.WaffleSchematicOutput?.oversized(host.project(), "altium") || [];
      if (large.length) {
        split.button.hidden = large.some(doc => !doc.items.some(i => i.kind === "textframe" && i.role === "frame"));
        say(large.map(doc => doc.name).join(", ") + " exceeds Altium’s 1651 mm page limit. " + (split.button.hidden ? "Add named frames to divide the drawing." : "Export a parent sheet and one child per frame."));
      } else await review();
    } catch (error) { if (d.open) say(error.message); }
    return d;
  }
  async function exportLibrary(host = globalThis.WaffleNavHost, scope = "schlib") {
    const project = host.project(), rev = host.revision?.(), session = host.folderProject?.();
    if (session?.completeFor("export") === false) await session.requireClosure({purpose: "export"});
    await session?.ensureImportReports?.();
    if (host.project() !== project || host.revision?.() !== rev) throw Error("The project changed. Try exporting the library again.");
    const result = await WaffleTranslatorClient.export("altium", project, {scope, provenance: globalThis.WaffleImportReports?.provenance() || []});
    if (host.project() !== project || host.revision?.() !== rev) throw Error("The project changed. Try exporting the library again.");
    const file = result.files?.[0];
    if (!file) throw Error("No library file was generated.");
    if (await (host.exportFile || WaffleIO.exportFile)(file.name, file.bytes)) {
      host.info?.("Exported " + file.name);
    }
    return result;
  }
  const runLibraryAction = (h, scope) => exportLibrary(h, scope).catch(error => {
    if (error?.name !== "AbortError") (h.error || h.info)?.(error?.message || "Library export failed.");
  });
  globalThis.WaffleNavCommon?.ready?.(h => {
    h.registerAction("export-altium", () => open(h));
    h.registerAction("export-schlib", () => runLibraryAction(h, "schlib"));
    h.registerAction("export-pcblib", () => runLibraryAction(h, "pcblib"));
  });
  return Object.freeze({open, exportLibrary});
})();
