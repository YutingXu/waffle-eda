"use strict";

globalThis.WaffleImport = (() => {
  // Does a request in the background: translator-jobs.js gives it (use), and this is the page's WaffleTranslatorClient from
  // then on, not before: it could not ask for anything. MCP reads old designs with assemble() alone.
  let ask = null;
  function byteView(input) {
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    throw Error("A translator input file must contain bytes.");
  }
  // Exactly these bytes: a message copies the whole buffer of a view.
  function payloadBuffer(input) {
    const view = byteView(input);
    if (view.buffer instanceof ArrayBuffer && !view.byteOffset && view.byteLength === view.buffer.byteLength) return view.buffer;
    return new Uint8Array(view).buffer;
  }
  function workerOptions(options) {
    const {onProgress, signal, preparedAssets, resolveAsset, ...data} = options;
    return data;
  }
  // Text on a board is lettered, and copper round it signed, by the editor's Single "\" negation preference.
  /** @param {string} kind @param {any} payload @param {{signal?: AbortSignal, onProgress?: (detail:any) => void}} [options] @param {(job:any) => any} [input] */
  async function run(kind, payload, {signal, onProgress} = {}, input = job => job) {
    return ask(kind, input({negation: globalThis.WaffleSchAppearance?.singleNegation(), ...payload}), {signal, progress: onProgress});
  }
  function filePayload(files) {
    const limits = globalThis.WaffleTranslatorRegistry?.limits || {files: 500, fileBytes: 256 * 1048576, totalBytes: 1024 * 1048576};
    if (!Array.isArray(files) || !files.length || files.length > limits.files) throw Error("Choose between one and " + limits.files + " files to translate.");
    let total = 0;
    for (const file of files) {
      const size = byteView(file.bytes).byteLength;
      total += size;
      if (size > limits.fileBytes || total > limits.totalBytes) throw Error("The selected files exceed the translator size limit.");
    }
    return files.map(file => ({name: file.name, ...(file.path ? {path: file.path} : {}), buffer: payloadBuffer(file.bytes)}));
  }

  // A file that the user chose, read, for import(): the bytes are the worker's then, and gone here. If that worker is lost,
  // again() reads the same file once more. have: its bytes, if they have been read. One that holds its bytes stays as it is.
  /** @param {any} file @param {Uint8Array | null} [have] */
  async function open(file, have = null) {
    if (ArrayBuffer.isView(file.bytes)) return file;
    const {name, size, lastModified} = file, read = async () => new Uint8Array(await (file.arrayBuffer ? file.arrayBuffer() : file.bytes()));
    const bytes = have || await read(), length = bytes.byteLength;
    return {name, bytes, async again() {
      const now = await read().catch(() => null);   // silent: probe. It is gone, or the browser says that it changed
      if (now?.byteLength !== length || file.size !== size || file.lastModified !== lastModified)
        throw Error("The import stopped: its background worker stopped, and " + name + " has changed or is gone, so it could not be read again. Nothing was changed. Choose the files again.");
      return now;
    }};
  }
  // Files that can be read again are handed over, others are copied. A second ask reads all of them again, or fails:
  // one import never has files of two times.
  function importInput(files, job) {
    if (!files.every?.(file => file.again)) return {...job, files: filePayload(files)};
    let read = files;
    return async () => {
      read ||= await Promise.all(files.map(async file => ({...file, bytes: await file.again()})));
      const members = filePayload(read);
      read = null;
      return {job: {...job, files: members}, transfer: [...new Set(members.map(file => file.buffer))]};
    };
  }

  // Specialized choosers sometimes need the translator ID before requesting import options.
  // Copy only the same bounded header inspected by the real worker detector.
  async function detect(name, input, options) {
    return run("import", {operation: "detect", name, buffer: payloadBuffer(byteView(input).subarray(0, WaffleTranslatorRegistry.limits.sniffBytes))}, options);
  }
  async function translateImport(files, options = {}) {
    return run("import", {operation: "translate-import", options: workerOptions(options)}, options, job => importInput(files, job));
  }
  const manufacturing = new Set(["gerber","excellon","fabrication","ipc2581","ipc356","odb"]);
  const exportSource = source => Array.isArray(source) && !source.length ? undefined : source;
  // The editor, when the model is the project open in it.
  const editorOf = model => { const host = globalThis.WaffleNavHost; return host?.project?.() === model ? host : null; };
  // What a writer needs from the open project besides the model: retained source records, notebook drawings. Only the
  // page can read them.
  async function exportOptions(id, model, options) {
    if (id === "odb") {
      if (options.odbEnabled === false || (options.odbEnabled !== true && (globalThis.WafflePrefs ?? globalThis.WafflePref)?.get("butter.odb") === false))
        throw Object.assign(Error("ODB++ output is disabled."), {code:"butter_disabled"});
      options = {...options, odbEnabled:true};
    }
    const folder = editorOf(model)?.folderProject?.();
    // The notebook projection and retained source records are both keyed by document ID.
    const ref = options.documentId ?? options.document_id;
    if (ref != null && model.documents) {
      const doc = Waffle.findDocument(model, ref, manufacturing.has(id) ? "pcb" : undefined);
      options = {...options, documentId:doc?.id ?? ref};
    }
    const scope = options.scope || (options.documentId ? "document" : "project");
    const isLibExport = (id === "altium" && ["schlib", "pcblib", "libraries"].includes(scope)) ||
      (id === "kicad" && ["kicad-sym", "kicad-mod", "symlib", "modlib", "libraries"].includes(scope));
    const documentIds = scope === "document" && options.documentId ? [options.documentId] : options.documentIds;
    if ((id==="kicad" || id==="altium") && !isLibExport && !options.notebookProjection &&
        model.documents?.some(d=>(!documentIds || documentIds.includes(d.id)) && d.items?.some(i=>
          i.asset && i.kind==="image" || i.ink || i.kind==="imageMarkup" || i.kind==="inkStroke"))) {
      const notes=globalThis.WaffleNotebookForeign || await globalThis.WaffleLazy?.need("WaffleNotebookForeign");
      if(notes){
        const resolveAsset=options.resolveAsset || (request=>folder?.readAsset(request));
        const notebookProjection=await notes.prepare(model,{...options,documentIds,resolveAsset});
        options={...options,notebookProjection};
      }
    }
    const film = id === "gerber" || id === "fabrication" || id === "odb" || id === "ipc356";
    if (film || ["altium","altium-source-copy","kicad","eagle","easyeda"].includes(id)) {
      if(folder && editorOf(model)){
        await folder.ensureImportReports?.();
        options.signal?.throwIfAborted();
        if(folder!==editorOf(model)?.folderProject())throw Error("The project changed during export.");
        options={...options,provenance:globalThis.WaffleImportReports?.provenance() || []};
      }
      const source = exportSource(options.provenance);
      if (film && source) {
        const sidecars = globalThis.WaffleImportSidecars || await globalThis.WaffleLazy.need("WaffleImportSidecars");
        options = {...options,provenance:sidecars.manufacturingProvenance(source,options.panelId ? null : options.documentId)};
      } else if(!film && Array.isArray(options.provenance) && globalThis.WaffleImportReports?.withOriginals){
        options={...options,provenance:await WaffleImportReports.withOriginals(options.provenance,options.signal,options.scope==="project"?null:options.documentId)};
      }
    }
    return options;
  }
  const hasModels = m => (m?.documents || []).some(d => d.model3d || d.bodyModels?.length || (d.items || []).some(i => i.model3d)) ||
    (m?.library || []).some(def => def.model3d || def.bodyModels?.length || def.footprint?.model3d || def.footprint?.bodyModels?.length || def.footprints?.some(f => f?.model3d || f?.bodyModels?.length));
  /** The STEP files of the parts that a writer needs. The open project only refers to them (part-models.js).
   *  @param {Record<string, any>} options */
  async function partModels(id, model, options) {
    const {documentId, panelId, scope, models, signal} = options, folder = editorOf(model)?.folderProject?.();
    if (models === false || manufacturing.has(id) || !hasModels(model)) return [];
    const M = globalThis.WafflePartModels || await globalThis.WaffleLazy.need("WafflePartModels"), doc = !panelId && scope !== "project" && model.documents.find(d => d.id === documentId);
    // KiCad finds the models of its own folders itself; those of the KiCad project the design came from go with the files.
    return M.writers.has(id) ? M.read(model, doc ? [doc] : null, folder, {signal, ...(id === "kicad" && {links: link => M.isProjectLink(link)})}) : [];
  }
  // What this browser keeps for its user and an output reads: how names and special strings are written, and the user's own
  // fab profiles. A worker has no storage, so they go with every export and with a release's design.
  const TEXT = ["singleNegation", "convertSpecialStrings"];
  const userSettings = () => ({text: Object.fromEntries(TEXT.map(name => [name, WaffleSchAppearance[name]()])), profiles: globalThis.WaffleFabProfiles?.storedText()});
  async function translateExport(id, model, options = {}) {
    options = await exportOptions(id, model, options);
    const models = await partModels(id, model, options);
    if (manufacturing.has(id)) await globalThis.WaffleLazy?.need("WaffleFabProfiles");   // no other output reads them
    editorOf(model)?.putMoveBack?.();   // here, not when it is copied: that waits for a move, and this one is still in the hand
    // The model is copied when a worker takes it, which can be a while. An edit meanwhile is a new revision, and the
    // callers compare that.
    return run("export", {operation: "translate-export", translator: id, options: workerOptions(options), settings: userSettings(), ...(models.length && {models})}, options,
      job => () => ({job: {...job, model: manufacturing.has(id) ? WaffleRevisionRecord.withoutSnapshotData(model) : model}}));
  }

  // Source verification and the Altium folder chooser need individual records before a
  // project can be assembled. These compatibility projections also stay inside the worker.
  async function read(name, bytes) {
    const [{buffer}] = filePayload([{name, bytes}]);
    return run("import", {operation: "read", name, buffer});
  }
  async function readSet(files, options) { return run("import", {operation: "foreign-set"}, options, job => importInput(files, job)); }
  async function prepareSource(doc, library, bytes, options = {}) {
    const ids = new Set(doc.items.filter(item => item.kind === "part").map(item => item.def)), [{buffer}] = filePayload([{name: doc.sourceName, bytes}]);
    return run("export", {operation: "source-copy", name: doc.sourceName, doc, library: library.filter(def => ids.has(def.id)),
      ...(options.project ? {project: options.project} : {}), buffer}, {}, job => () => ({job}));
  }
  const folderPaths = new WeakMap();
  const pathOf = file => file.altiumPath || folderPaths.get(file) || file.webkitRelativePath?.split("/").slice(1).join("/") || file.name;
  const stepFile = f => /\.(?:step|stp)$/i.test(f?.name || "");
  async function attachBodyModels(all, designs, files, work) {
    const companions = files.filter(stepFile);
    if (!companions.length) return;
    if (!globalThis.WaffleSourceFile) await globalThis.WaffleLazy.need("WaffleSourceFile");
    const loaded = new Map(), changed = new Map();
    let total = 0;
    for (const {f, asset, parsed} of WaffleAltiumIO.modelLinks(all, designs, companions, pathOf)) {
      if (!loaded.has(f)) {
        work.check();
        let payload = null;
        if (f.size == null || f.size <= 32 * 1048576 && f.size <= 64 * 1048576 - total) {
          const bytes = new Uint8Array(await f.arrayBuffer());
          work.check();
          if (bytes.byteLength <= 64 * 1048576 - total) {
            try { const {file, ...model} = (await read(f.name, bytes)).modelFile; payload = model; total += bytes.byteLength; } catch { /* keep unresolved */ }
          }
        }
        loaded.set(f, payload);
      }
      // The file's exact bytes: its text, or its bytes when they are not UTF-8 (io.js read).
      if (loaded.get(f)) { delete asset.stepText; delete asset.zlib; Object.assign(asset, loaded.get(f)); changed.set(parsed, (changed.get(parsed) || 0) + 1); }
    }
    for (const [parsed, count] of changed) WaffleAltiumIO.modelNotes(parsed, count);
  }
  const pathKey = path => {
    const parts = [];
    for (const part of path.replace(/\\/g, "/").normalize("NFC").toLowerCase().split("/")) {
      if (part === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return parts.join("/");
  };
  function referencedFiles(paths, files) {
    const exact = new Map(), flat = new Map(), counts = new Map(), found = [], missing = [];
    for (const path of paths) {
      const name = pathKey(path).split("/").pop();
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    for (const file of files) {
      const relative = file.altiumPath || folderPaths.get(file);
      if (relative) {
        const key = pathKey(relative);
        exact.set(key, exact.has(key) ? null : file);
      }
      else {
        const key = pathKey(file.name);
        flat.set(key, flat.has(key) ? null : file);
      }
    }
    for (const path of paths) {
      const key = pathKey(path), name = key.split("/").pop();
      const file = exact.has(key) ? exact.get(key) : counts.get(name) === 1 && flat.get(name);
      if (file) found.push(file); else missing.push(path);
    }
    return {found, missing};
  }

  // A browser File carries no right to read its siblings. Request the folder from an explicit
  // click, then import only the entries in this particular manifest, even in a tree of projects.
  function pickProjectFolder(name) {
    return new Promise((resolve, reject) => {
      const note = document.createElement("p"), input = document.createElement("input");
      const native = globalThis.WaffleHost?.open, directory = Reflect.has(input, "webkitdirectory");
      note.textContent = native ? "Choose " + name + " in the system file picker to open its referenced documents." :
        directory ? "Choose the folder containing " + name + " so the browser can read the documents listed in the project." :
        "Choose the schematic, board and library files listed in " + name + ".";
      input.type = "file"; input.multiple = true; input.hidden = true;
      if (directory) input.webkitdirectory = true; else input.accept = [...WaffleTranslatorRegistry.get("altium").extensions, ...WaffleTranslatorRegistry.get("step").extensions].join(",");
      let picked = null;
      const choose = {label: native ? "Choose project…" : directory ? "Choose folder…" : "Choose documents…", role: "primary", focus: true, run: () => {
        if (native) native().then(files => { picked = files; d.close(); }, error => { reject(error); d.close(); });
        else input.click();
        return false;
      }};
      const d = WaffleShell.dialog({scope: "app", title: "Open Altium project", body: [note, input], actions: [{label: "Cancel", role: "dismiss"}, choose], onClose: () => resolve(picked)});
      input.onchange = () => { picked = Array.from(input.files); d.close(); };
      input.oncancel = () => d.close();
    });
  }

  async function inspectMember(file, operation, options) {
    const max = globalThis.WaffleTranslatorRegistry?.limits.fileBytes || 256 * 1048576;
    if (file.size > max) throw Error("The project manifest exceeds the translator size limit.");
    const bytes = byteView(await file.arrayBuffer());
    if (bytes.byteLength > max) throw Error("The project manifest exceeds the translator size limit.");
    return run("import", {operation, name: file.name, buffer: payloadBuffer(bytes)}, options);
  }

  async function projectFiles(selection, pick = pickProjectFolder, options = {}) {
    const manifests = selection.filter(f => /\.prjpcb$/i.test(f.name));
    if (manifests.length > 1) throw Error("Choose one Altium project at a time.");
    const project = manifests[0];
    if (!project || selection.length > 1 || project.altiumPath) return selection;
    const chosen = await pick(project.name);
    if (!chosen?.length) return [];
    const original = await inspectMember(project, "inspect-manifest", options);
    const refs = [...original.manifest.paths, ...(original.manifest.modelPaths || [])];
    if (chosen.some(f => f.webkitRelativePath || f.altiumPath)) {
      const manifest = chosen.find(f => pathKey(f.name) === pathKey(project.name) &&
        (f.altiumPath || f.webkitRelativePath?.split("/").length === 2));
      const candidate = manifest && (manifest.size == null || manifest.size === original.size) && await inspectMember(manifest, "source-digest", options);
      if (!candidate || candidate.sha256 !== original.sha256)
        throw Error("Choose the project folder containing the selected " + project.name + ".");
      for (const file of chosen) if (file.webkitRelativePath) folderPaths.set(file, file.webkitRelativePath.split("/").slice(1).join("/"));
    }
    return [project, ...new Set(referencedFiles(refs, chosen).found)];
  }
  // Builds the project for File › Open / Import of foreign files (editor importFiles; `all` holds
  // the read results in `files` order). Schematic or board documents open as their own project,
  // as Altium and KiCad open a project and as File › Open does with a .waffle file (the editor
  // asks first when the open project has unsaved edits); libraries alone join the open project.
  // into (Projects panel › Add existing to project…): the documents join a copy of the open project.
  // -> {after, newDoc, openLib, libraryTarget}
  function assemble(all, files, project, current, into = false) {
    const A = Waffle, L = WaffleImportLink;
    if (globalThis.WaffleAltiumIds) all = WaffleAltiumIds.distinct(all); // two files of one name: distinct stable ids
    const manifestIndex = all.findIndex(x => x.manifest);
    const manifest = manifestIndex < 0 ? null : L.manifestScope(all[manifestIndex], files[manifestIndex]?.bytes).manifest;
    const docs = all.flatMap(x => x.documents), libs = all.flatMap(x => x.library);
    if (manifest && !docs.length && !libs.length) throw Error("Could not read the project's referenced documents. Check the files in the project folder: " + manifest.paths.join(", "));
    if (manifest) {
      const {missing} = referencedFiles(manifest.paths, files);
      if (missing.length) all.find(x => x.manifest).notes.push("Referenced files that could not be opened: " + missing.join(", ") + ".");
    }
    if (into && manifest) throw Error("Add schematic, board or library documents one at a time. Open an Altium project with File › Open.");
    // The same file twice: an imported document keeps its source file name (sourceName).
    const key = d => d.kind + ":" + (d.sourceName || d.id).toLowerCase();
    const have = into ? new Set(project.documents.map(key)) : null, again = have && docs.find(d => have.has(key(d)));
    if (again) throw Error((again.name || "This document") + " is already in the project.");
    const own = docs.length && !into, after = own ? A.project(manifest?.name || L.namingFile(docs, files).name.replace(/\.[^.]+$/, ""), WaffleParts.catalogue) : A.clone(project);
    if (own) after.documents = [];
    after.documents.push(...docs); after.library.push(...libs);
    if (manifest) for (const d of docs) d.sourceProject = manifest.name;
    if (manifest?.drillPlots?.length) after.sourceDrillPlots = manifest.drillPlots;
    if (manifest?.parameters && !Array.isArray(after.parameters)) after.parameters = {...manifest.parameters, ...(after.parameters || {})}; /* PrjPcb parameters (gerber-parity-2) */
    const links = L.reconcile(after, docs, manifest?.netScope, manifest?.netColors);
    const variantSources = [
      ...(manifest?.variants?.length ? [[manifest, files[manifestIndex]]] : []),
      ...all.map((r, i) => r.variants?.length ? [r, files[i]] : null).filter(Boolean)
    ];
    const variantNotes = [];
    for (const [src, file] of variantSources) {
      const applied = L.applyVariants?.(after, src, undefined, file?.path || file?.name);
      if (applied?.notes?.length) variantNotes.push(...applied.notes);
    }
    // Altium's per-sheet component classes that equal the classes Waffle generates from the linked sheets.
    const settled = (L.settleComponentClasses(after, docs) || []).map(({board, note}) => (board.sourceName || board.name) + " — " + note);
    if (own && !after.documents.some(d => d.kind === "pcb")) after.documents.push(L.placeholder("pcb", "Board layout"));
    if (own && !after.documents.some(d => d.kind === "schematic")) after.documents.push(L.placeholder("schematic", "Schematic"));
    after.importNotes = [...new Set([...(after.importNotes || []), ...links.notes, ...variantNotes, ...all.flatMap((v, i) => v.notes.map(n => files[i].name + " — " + n)), ...settled])];
    if (own) globalThis.WafflePCB?.addProfileJobs?.(after, manifest);
    return {after, newDoc: docs[0]?.id || current, openLib: !docs.length, libraryTarget: libs.some(l => l.symbol) ? "schematic" : "pcb"};
  }
  const client = Object.freeze({open, detect, import: translateImport, export: translateExport, exportOptions, userSettings, read, readSet, prepareSource, projectFiles, pathOf, attachBodyModels, assemble,
    use(way) { ask = way; globalThis.WaffleTranslatorClient = client; }});
  return client;
})();
