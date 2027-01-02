"use strict";

// Opening a design is explicit. Its parser, project-file resolver and progress control
// load on that request, before the editor checkpoints or adopts the result.
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
globalThis.WaffleDesignReader = (() => {
  function progress(options = {}, bar) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false;
    const button = globalThis.document?.createElement?.("button");
    const abort = () => {cancelled=true;controller?.abort();};
    options.signal?.addEventListener("abort",abort,{once:true});
    if (options.signal?.aborted) abort();
    if (button) {
      button.type = "button";
      button.textContent = "Cancel import";
      button.className = "import-cancel";
      globalThis.WaffleUI?.button(button, "secondary");
      button.onclick = abort;
      document.body.append(button);
    }
    return {
      bar,
      signal: controller?.signal,
      get cancelled() {return cancelled;},
      check() {
        options.current?.();
        if (!cancelled) return;
        const error = new Error("Import cancelled.");
        error.name = "AbortError";
        throw error;
      },
      close() {options.signal?.removeEventListener("abort",abort);button?.remove();}
    };
  }

  const registry = () => globalThis.WaffleTranslatorRegistry;
  function opensDesign(files) {
    const R = registry();
    return files.some(f => {
      const row = R.forName(f.name);
      return row?.group === "design" && !R.isLibrary(f.name) && !R.isCompanion?.(f.name);
    });
  }

  async function verifySelection(files, work, inspected) {
    const R = registry(), limits = R.limits;
    if (files.length > limits.files || files.some(f => f.size > limits.fileBytes) || files.reduce((sum, f) => sum + (f.size || 0), 0) > limits.totalBytes)
      throw Error("The selected files exceed the translator size or file count limit.");
    const altiumSheet = files.some(file => /\.schdoc$/i.test(file.name));
    const dbLib = files.some(file => /\.(?:dblib|svndblib)$/i.test(file.name)), beside = files.some(file => !R.isUnread(file.name));
    for (const file of files) {
      work.check();
      if (!file.slice || inspected.has(file) || beside && R.isUnread(file.name)) continue;
      const bytes = new Uint8Array(await file.slice(0,limits.sniffBytes).arrayBuffer());
      work.check();
      if (!R.detect(file.name,bytes) && !(altiumSheet && /^notebook-[0-9a-f]{64}\.png$/.test(file.name)) && !(dbLib && /\.(?:csv|tsv|txt|xlsx)$/i.test(file.name))) {
        const named = R.forName(file.name,null);
        if (named && !named.import) throw Error(named.label + " has no import translator.");
        throw R.unrecognised(file.name);
      }
      inspected.add(file);
    }
  }

  async function read(files, work, info, options = {}, inspected) {
    const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
    if (!inspected) {
      inspected = new Set();
      await verifySelection(files,work,inspected);
    }
    if (files.some(f => registry().get("altium").projectExtensions?.includes("." + f.name.split(".").pop().toLowerCase()))) {
      const selected = await client.projectFiles(files, undefined, {signal: work.signal});
      if (!selected.length) return null;
      if (selected !== files) await verifySelection(selected,work,inspected);
      files = selected;
    }
    const limits = registry().limits;
    const input = [];
    let totalBytes = 0;
    for (const file of files) {
      work.check();
      const opened = await client.open(file), {bytes} = opened;
      work.check();
      totalBytes += bytes.byteLength;
      if (bytes.byteLength > limits.fileBytes || totalBytes > limits.totalBytes) throw Error("The selected files exceed the translator size limit.");
      const path = client.pathOf(file);
      input.push({...opened, ...(path !== file.name || file.altiumPath ? {path} : {})});
    }
    const first = input[0], hint = registry().forName(first.name);
    const hasDbLib = input.some(f => /\.(?:dblib|svndblib)$/i.test(f.name));
    // Netlists and portable components open their own review workflows. Only those or
    // ambiguous/renamed files need a separate worker look at their header before import.
    const alternate = !hasDbLib && (!hint || hint.id.startsWith("netlist-") || hint.id === "waffle-library" || /\.(json|xml)$/i.test(first.name));
    const primary = alternate ? (await client.detect(first.name, first.bytes, {signal:work.signal}))?.id : hint.id;
    if (!hasDbLib && (primary === "waffle-library" || primary?.startsWith("netlist-"))) return {files, input, specialized: primary};
    // The report tells of a board's own rules as they are once it has opened (prepare, WaffleImportRules).
    const rules = files.some(f => /\.pcbdoc$/i.test(f.name)) && (globalThis.WaffleImportRules || await WaffleLazy.need("WaffleImportRules"));
    const source_rules = rules && await rules.mode() === "use" ? "after" : "keep";
    work.check();
    const result = await client.import(input, {source_rules, ...options, signal: work.signal, onProgress(p) {
      if (work.cancelled) return;
      if (work.bar) work.bar.update(p);
      else info(p.total > 1 ? "Opening files… " + Math.min(p.done + 1, p.total) + " of " + p.total : "Opening " + (p.name || "files") + "…");
    }});
    work.check();
    return {files, ...result};
  }

  async function readLibrary(file,{signal,check}) {
    if (/\.wlib$/i.test(file.name)) {
      const native = await WaffleLazy.need("WaffleNativeMemberUI");
      check();
      return native.readComponent(file);
    }
    const translator = registry().forName(file.name);
    if (!translator?.import || !registry().isLibrary(file.name)) throw Error("Choose a supported library file.");
    const opened = await globalThis.WaffleTranslatorClient.open(file);
    check();
    if (opened.bytes.byteLength !== file.size) throw Error("The library changed while opening. Select it again.");
    if (translator.id === "waffle-library") {
      const library = await WaffleLazy.need("WaffleLibraryPanelUI");
      check();
      return (await library.readPortable(opened,{signal})).read;
    }
    const result = await globalThis.WaffleTranslatorClient.import([opened],
      {translator:translator.id,signal});
    return {id:"import-"+result.provenance.files[0].sha256, name:file.name,defs:result.model.library};
  }

  // Placeholders are editor conveniences, never counted as translated documents. Libraries
  // join the open project. Add Existing adopts the translated document as a single edit.
  async function assemble(read, project, current, {into, identityBindings} = {}) {
    const {model, report, files} = read;
    const docs = model.documents, ids = docs.map(d => d.id), openLib = !ids.length;
    const newDoc = ids[0] || current;
    const libraryTarget = model.library.some(l => l.symbol) ? "schematic" : "pcb";
    if (into && files.some(f => registry().isProject(f.name))) throw Error("Use File › Open for a complete project.");
    const link = globalThis.WaffleImportLink || await WaffleLazy.need("WaffleImportLink");
    let after = model;
    if (into || openLib) {
      const existingIds = new Set(project.documents.map(d => d.id)), names = new Set();
      for (const d of project.documents) {
        const source = globalThis.WaffleImportReports?.sourceDocument(d) || d;
        if (source.sourceName) names.add(d.kind + "/" + source.sourceName.toLowerCase());
      }
      const selected = new Map((read.provenance?.fields || []).filter(f => f.type === "document").map(f => [f.id, f.values.sourceName]));
      const duplicate = docs.find(d => existingIds.has(d.id) || names.has(d.kind + "/" + selected.get(d.id)?.toLowerCase()));
      if (duplicate) throw Error(duplicate.name + " is already in the project.");
      after = Waffle.clone(project);
      const existing = new Map(after.library.map(d => [d.id, d]));
      for (const def of model.library) {
        const old = existing.get(def.id);
        if (old && JSON.stringify(Waffle.definitionGeometry(old)) !== JSON.stringify(Waffle.definitionGeometry(def))) throw Error("The project already has a different library component with ID " + def.id + ".");
        if (!old) after.library.push(def);
      }
      after.documents.push(...docs);
      if (model.rules) for (const d of docs) if (d.kind === "pcb") d.rules = WaffleProjectRules.forBoard(model, d);
      const links = link.reconcileStored(after, docs, [...globalThis.WaffleImportReports?.provenance() || [], read.provenance]);
      if (links.notes.length) report.notes.push(...links.notes);
    } else {
      const occupied = new Set([after.id, ...docs.map(d => d.id), ...docs.flatMap(d => d.items.map(i => i.id)),
        ...model.library.map(d => d.id), ...read.provenance.identityBindings.map(([, id]) => id)]);
      const retained = new Map(identityBindings || []);
      for (const template of WaffleParts.catalogue) {
        const key = JSON.stringify(["catalogue", template.id]), prior = retained.get(key);
        const id = WaffleUUID.isV7(prior) && !occupied.has(prior) ? prior : WaffleUUID.next();
        occupied.add(id);
        after.library.push({...Waffle.clone(template), catalogueId:template.id, id});
        read.provenance.identityBindings.push([key, id]);
      }
      for (const [kind, name] of [["pcb", "Board layout"], ["schematic", "Schematic"]]) {
        if (!docs.some(d => d.kind === kind)) after.documents.push(link.placeholder(kind, name));
      }
    }
    return {after, newDoc, ids, openLib, libraryTarget};
  }

  async function planOpen(files, options, work, host, context) {
    const current = host.project(), designOpen = opensDesign(files);
    const unchanged = WaffleProjectSession.capture(host, {revision:true});
    // The file type (and whether it targets a board) may only be known after translation.
    const documentCurrent = options.documentCurrent || WaffleProjectSession.capture(host, {document:true, revision:true});
    const inspected = new Set();
    await verifySelection(files,work,inspected);
    if (!host.isStarter() && designOpen && !globalThis.WaffleHost && !options.into) {
      const windows = await WaffleLazy.need("WaffleProjectWindows");
      const choice = await windows.choose(files, current.name, host.isDirty());
      if (choice !== "here") {host.info(choice === "opened" ? "Opening project in a separate window." : "Open cancelled."); return null;}
    }
    const input = await read(files, work, host.info,{identityBindings:options.identityBindings},inspected);
    if (!input) {host.info("Open cancelled."); return null;}
    if (input.specialized) {
      const portable = input.specialized === "waffle-library";
      const service = await WaffleLazy.need(portable ? "WaffleLibraryPanelUI" : "WaffleNetlist");
      work.check();
      if (portable ? !unchanged() : !documentCurrent()) throw Error("The project changed. Open the file again.");
      return {handled: !!(await (portable ? service.openPortableFiles : service.importFiles)(input.input, {signal: work.signal}))};
    }
    const id = input.report.translator;
    if (input.provenance.mechanical || id === "dxf") {
      const service = await WaffleLazy.need(id === "dxf" ? ["WaffleBoardShapeUI","WaffleDXF","WaffleMessages"] : "WaffleMCADPanel");
      work.check();
      if (!documentCurrent()) throw Error("The project or document changed. Open the mechanical file again.");
      if (id === "dxf") {
        const board = Waffle.currentBoard(current, host.currentId());
        if (!board) throw Error("Open a PCB document to import the board outline.");
        if (host.currentId() !== board.id) host.selectDocument(board.id);
        return {handled: !!(await WaffleBoardShapeUI.open(context("import-dxf", true), {tab:"import", dxfTranslation:input}))};
      }
      return {handled: !!(await service.adoptTranslation(input, input.files))};
    }
    const additive = options.into || !input.model.documents.length;
    if (additive && !documentCurrent()) throw Error("The project changed. Open the files again.");
    const folder = host.folderProject?.();
    if (folder && additive) {
      await host.requireProjectClosure({purpose:options.into ? "import" : "library-import",signal:work.signal});
      if (options.into && input.model.documents.length) await folder.ensureImportReports?.();
      work.check();
      if (!unchanged()) throw Error("The project changed. Open the files again.");
    }
    const plan = await assemble(input, current, host.currentId(), options);
    // A replaced project opens on its report alone (import-reports.js showImport): Close Document's list
    // and WaffleDocTabs load first, so tabs close and the import baseline is captured in the adoption task.
    const replacing = !plan.openLib && !options.into;
    const prepared = await prepare(plan.after, input.files, work, host.info, {read: input, replacing});
    const [reports, keys] = await WaffleLazy.need(replacing ? ["WaffleImportReports", "WaffleVSKeys", "WaffleDocTabs"] : ["WaffleImportReports"]);
    work.check();
    if ((options.into || plan.openLib) && !unchanged()) throw Error("The project changed. Open the files again.");
    return {read:input, reports, keys, designOpen, unchanged, preRules: prepared?.preRules || null, preRulesError: prepared?.preRulesError || null, ...plan};
  }

  // Replacing the project is one leave-project transaction (shell/project-io-staging/leave-project.js): asked before the design
  // is prepared, asked again just before it is adopted, committed with the adoption, cancelled on any other exit.
  async function open(files, options, host, {context, leave, adopt, report, fitOpened, prepareImported, activateImported, progress: bar}) {
    const work = progress(options, bar);
    let t = null;
    try {
      const plan = await planOpen(files, options, work, host, context);
      if (!plan) return false;
      if ("handled" in plan) return plan.handled;
      const {read, ids, openLib, reports, keys} = plan, H = globalThis.WaffleHost;
      const replacing = !openLib && !options.into;
      const adding = replacing && !host.isStarter?.() && typeof host.openProject === "function";
      t = replacing ? leave(adding ? {reason: "activate", settled: true} : {confirmClean: !host.isStarter() && !!H && plan.designOpen}) : null;
      if (t && !await t.ask()) return false;
      work.check();
      const current = replacing ? () => t.current() : plan.unchanged;
      bar?.stage?.(.92, .97, 0, "Preparing the project…");
      const names = read.files.map(f => f.name), format = registry().get(read.report.translator);
      globalThis.WaffleEditorFiles?.registerTranslatorRegistry?.(registry());
      await host.prepareWorkbench?.(plan.after,{starterView:false});
      work.check();
      if (!current()) throw Error("The project changed. Open the files again.");
      const imported = replacing && format?.group === "design"
        ? await prepareImported({read,reports,plan,format,names,signal:work.signal}) : null;
      work.check();
      // Work changed while the files loaded (an editor tab, a note, the project) asks again now.
      if (t && (!await t.ready() || !t.current())) return false;
      work.check();
      options.beforeCommit?.();
      bar?.stage?.(.97, 1, 0, "Opening the project…");
      if (replacing && !adding && !host.hasOtherNativeBindings?.()) H?.clearProjectPath?.();
      if (adopt(plan,imported) === false) return false; // (the editor has said why)
      t?.commit();
      let entry;
      try {
        if (replacing && !host.hasNativeFolder?.() && !host.hasOtherNativeBindings?.()) H?.acceptHistorySource?.(read.files);
        if (imported) activateImported(imported,host);
        entry = imported?.imported.entry || reports.remember(host.fileSession(), read, ids.length ? ids : [host.currentId()], names);
        if (!replacing) host.folderProject?.()?.markSidecarsDirty();
        // File › Open, Import, a drop, the Start Page, Open Recent and a file from the system all end here:
        // a new project shows only its report; Add Existing shows the report over the added document.
        if (replacing) reports.showImport(entry, keys); else reports.show(entry);
      } finally { if (replacing) fitOpened(); bar?.end(); }
      host.info((replacing ? "Imported " : "Added ") + names.join(", "));
      const boards = read.model.documents.filter(d => d.kind === "pcb" && reports.sourceDocument(d).sourceRules?.length);
      if (plan.preRules?.done?.length) try {
        const rules = await WaffleLazy.need("WaffleImportRules");
        if (reports.recent(plan.preRules.done[0].doc.id) === entry) await rules.notifyUsed?.(host, plan.preRules);
      } catch (error) { host.info("Imported design. Source rules could not be opened. " + error.message); }
      else if (plan.preRules?.failed?.length) {
        host.info("Imported design. Source rules could not be opened. " + plan.preRules.failed.map(f => f.error.message).join("; "));
      } else if (plan.preRulesError) {
        host.info("Imported design. Source rules could not be opened. " + plan.preRulesError.message);
      } else if (!plan.preRules && boards.length) try {
        const rules = await WaffleLazy.need("WaffleImportRules");
        if (reports.recent(boards[0].id) === entry) await rules.offer(host, boards.map(d => d.id));
      } catch (error) { host.info("Imported design. Source rules could not be opened. " + error.message); }
      return true;
    } catch (error) {
      if (work.cancelled || error.name === "AbortError" || ["cancelled","stale_target"].includes(error.code)) host.info("Import cancelled.");
      else {host.info(error.message); report([error.message], "Couldn’t open this file");}
      return false;
    } finally {t?.cancel(); work.close();}
  }

  async function prepare(project, files, work, info, {read, replacing} = {}) {
    const L = globalThis.WaffleLazy, modules = L?.validatorsFor(project);
    work.bar?.stage?.(.55, .65, 0, "Preparing the design…");
    if (L) await L.forProject(project);
    work.check();
    (globalThis.WaffleSymbols || (L && await L.need("WaffleSymbols")))?.applyPreferences(project);
    try {globalThis.Waffle.validate(project);}
    catch (error) {
      const reason = globalThis.WaffleImportFormats?.explain?.(project);
      throw new Error(reason ? files.map(f => f.name).join(", ") + " — " + reason : error.message);
    }
    if (modules?.includes("WaffleMath")) await globalThis.WaffleMath?.prepareSheet(project.documents[0], work.check);
    let preRules = null, preRulesError = null;
    if (replacing && read) {
      const provFields = new Map();
      for (const f of read.provenance?.fields || []) if (f.type === "document") provFields.set(f.id, {...provFields.get(f.id), ...f.values});
      const preSource = d => {
        const raw = provFields.get(d.id);
        return raw ? Object.assign(Object.create(d), raw, d.sourceRuleLayers ? {sourceRuleLayers: d.sourceRuleLayers} : null) : d;
      };
      const ruleBoards = project.documents.filter(d => d.kind === "pcb" && preSource(d).sourceRules?.length);
      if (ruleBoards.length && L?.need) {
        try {
          const rules = await L.need("WaffleImportRules");
          preRules = await rules.applyPreAdopt?.(project, ruleBoards.map(d => d.id), preSource, {deferRepour: true, check: work.check});
        } catch (error) {
          if (work.cancelled || error?.name === "AbortError") throw error;
          preRulesError = error;
        }
        work.check();
      }
    }
    if (!globalThis.WafflePolygonPour?.adoptAsync) return {preRules, preRulesError};
    const P = globalThis.WafflePolygonPour;
    const boards = project.documents.filter(d => d.kind === "pcb" && (d.pcbDrawing?.sourceFill || P.pendingPlanes?.(d)?.length));
    if (!boards.length) return {preRules, preRulesError};
    info("Pouring polygons…");
    const defs = new Map(project.library.map(d => [d.id, d]));
    for (const [i, board] of boards.entries()) {
      work.check();
      work.bar?.stage?.(.65, .92, i / boards.length, boards.length > 1 ? "Pouring polygons… " + (i + 1) + " of " + boards.length : "Pouring polygons…");
      if(board.pcbDrawing?.sourceFill===true&&!P.pendingPlanes(board).length){
        await P.queryReady(board,{project});
        work.check();
        P.adopt(board,defs,{project},false);
      }else await P.adoptAsync(board, defs, {project, signal: work.signal});
    }
    work.bar?.stage?.(.92, .92);
    return {preRules, preRulesError};
  }
  const exported = {open, read, readLibrary, assemble, prepare, progress};
  globalThis.WaffleEditorFiles?.registerDesignOpener?.(exported);
  globalThis.WaffleEditorFiles?.registerTranslatorRegistry?.(registry());
  return exported;
})();
