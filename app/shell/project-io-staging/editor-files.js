"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");

globalThis.WaffleEditorFiles = (() => {
  const t = WaffleI18n.define({
    "import_save.editor.changed_during_open": "The open project changed during import.",
    "import_save.editor.changed_session": "The project changed.",
    "import_save.editor.invalid_draft": "The imported design draft could not be verified.",
    "import_save.editor.draft_cleanup": "Saved. The private draft could not be cleared. {error}",
    "import_save.editor.choose_original": "Select the original EDA files to export to another format.",
    "import_save.editor.downloaded": "Downloaded {name}. The working design still needs a save.",
    "import_save.editor.exported_snapshot": "Exported a saved snapshot. Newer changes remain open.",
    "import_save.editor.exported": "Exported {name}.",
    "import_save.editor.no_changes": "No unsaved changes",
    "import_save.editor.preference_failed": "Exported {name}. Waffle couldn’t remember the destination. {error}",
    "import_save.editor.opening": "Opening {name}…",
    "import_save.editor.opening_count": "Opening {name}… {done} of {total}"
  });
  const nativeMemberSuffixes = Object.freeze([".wpcb",".wsch",".wlib",".wdraw",".wpanel"]);
  const nativeMemberName = name => nativeMemberSuffixes.includes(/\.[^.]+$/.exec(name ?? "")?.[0].toLowerCase());
  const CAM_EXT_FALLBACK = /\.(?:gbr|gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm\d+|gml|gd\d+|gp\d+|g\d+|drl|xln|ncd)$/i;
  const CAM_DOC_IGNORE_FALLBACK = /(?:^|[\s._-])(?:report|readme|notes|summary|manifest|bom|cpl|pos|pick|license|changelog)(?:[\s._-]|\.txt$|$)/i;
  const EXCELLON_M48_RE = /^\s*M48\s*$/m;
  const EXCELLON_UNIT_RE = /^\s*(?:METRIC|INCH)(?:,(?:LZ|TZ))?(?:,\d+\.\d+)?\s*(?:;.*)?$/m;
  const EXCELLON_TOOL_RE = /^\s*T0*\d+(?:[FS]\d+(?:\.\d+)?)*C(?:\d+(?:\.\d+)?|\.\d+)\s*(?:;.*)?$/m;
  const GERBER_HEAD_RE = /^%FS|^%MO(?:MM|IN)\*%|%TF\.FileFunction|%ADD\d+/m;
  function isCamExtName(name) {
    const P = globalThis.WaffleGerberParser;
    if (P?.CAM_EXT_RE) return P.CAM_EXT_RE.test(name || "");
    const D = globalThis.WaffleDrop;
    if (D?.gerberExtensions) {
      const s = String(name || "");
      const dot = s.lastIndexOf(".");
      if (dot > 0 && D.gerberExtensions.has(s.slice(dot + 1).toLowerCase())) return true;
    }
    return CAM_EXT_FALLBACK.test(name || "");
  }
  async function sniffCamText(file) {
    const name = file?.name || "";
    const ignoreRe = globalThis.WaffleGerberParser?.CAM_DOC_IGNORE_RE || CAM_DOC_IGNORE_FALLBACK;
    if (!file || !/\.txt$/i.test(name) || ignoreRe.test(name)) return false;
    try {
      const slice = typeof file.slice === "function" ? await file.slice(0, 4096).arrayBuffer() : await file.arrayBuffer();
      const head = new TextDecoder().decode(new Uint8Array(slice).subarray(0, 4096));
      const P = globalThis.WaffleGerberParser;
      if (P?.isCamContent) return P.isCamContent(name, head);
      return EXCELLON_M48_RE.test(head) || EXCELLON_UNIT_RE.test(head) || EXCELLON_TOOL_RE.test(head) || GERBER_HEAD_RE.test(head);
    } catch { return false; }
  }
  async function isCamSelection(selection) {
    if (!selection?.length) return false;
    const hasCamExt = selection.some(f => isCamExtName(f?.name));
    if (hasCamExt) {
      return selection.every(f => isCamExtName(f?.name) || /\.(?:txt|zip)$/i.test(f?.name || ""));
    }
    if (selection.every(f => /\.txt$/i.test(f?.name || ""))) {
      for (const f of selection) if (await sniffCamText(f)) return true;
    }
    return false;
  }
  async function openInGerberViewer(files, {host, info, title, source}, options) {
    const viewer = await WaffleLazy.need("WaffleGerberViewer");
    const standalone = host.isStarter?.() === true;
    options.current?.();
    options.beforeCommit?.();
    const inst = await viewer.open({files, standalone, title: title || "Gerber viewer", source});
    const count = inst?.lastLoadedCount?.() ?? inst?.layers?.()?.length ?? 0;
    info(count ? `Opened ${count} fabrication layer${count === 1 ? "" : "s"} in Gerber viewer` : "Opened Gerber viewer");
    return true;
  }
  function nativeFiles(rows) {
    if (!Array.isArray(rows) || rows.length !== 1) throw Error("Add one Waffle document or component file at a time.");
    return rows.map(({name,data,nativeCopy}) => {
      if (!nativeMemberName(name) || /[\\/]/.test(name) || typeof data !== "string")
        throw Error("Choose a regular Waffle document or component file.");
      const bytes = Uint8Array.fromBase64?.(data) ?? Uint8Array.from(atob(data),ch => ch.charCodeAt(0));
      const file = new File([bytes],name);
      if (nativeCopy) Object.defineProperty(file,"nativeCopy",{value:nativeCopy});
      return file;
    });
  }
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  // What an open, an import or an export has to say: each message a paragraph, then the caller's own sections.
  function report(messages, heading = "Import details", sections = []) {
    WaffleShell.dialog({title:heading, size:"small", body:[...messages.map(message => element("p", message)), ...sections],
      actions:[{label:"Close", role:"dismiss", focus:true}]});
  }
  // One name or value: the title names the field, its text selected; confirm is the verb that takes it. An empty
  // value keeps the dialog open. The dialog closes before submit runs. The field sits in a form: a numeric field
  // commits its expression on Enter and then submits its form, which presses the verb.
  function promptValue(label, initial, submit, confirm = "Apply", numeric, scope) {
    const input = element("input"), value = element("form"), take = {label:confirm, role:"primary", run() {
      const text = input.value.trim();
      if (!text) return false;
      d.close(); submit(text);
    }};
    input.className = "ui-field"; input.value = initial; input.setAttribute("aria-label",label);
    if(numeric){input.inputMode="decimal";globalThis.WaffleLazy?.numericField?.(input,numeric);}
    value.className = "ui-field-row"; value.append(input);
    value.onsubmit = event => { event.preventDefault(); take.button.click(); };
    const d = WaffleShell.dialog({title:label, size:"small", body:[value], initialFocus:input, scope, actions:[{label:"Cancel", role:"dismiss"}, take]});
    input.select();
  }
  // Leaving the project for another (Open here, import, restore). A changed project asks the one save-changes question
  // (WaffleLeaveProject.confirmSave, as Close project does); a clean one, when the caller asks, whether to replace it.
  // Resolves true when the project may go, after saving it when the answer was Save.
  async function confirmReplace({name, dirty, save, isDirty}) {
    if (dirty) {
      const choice = await globalThis.WaffleLeaveProject.confirmSave(name);
      return choice === "Save" ? await save() !== false && !isDirty() : choice === "discard";
    }
    const detail = element("p", "Opening this file here will close " + name + ". Use File › Open to keep both projects open.");
    return WaffleShell.dialog({title:"Replace current project?", body:[detail], actions:[
      {label:"Cancel", role:"dismiss"}, {label:"Replace project", role:"primary", value:"replace"}]}).done.then(choice => choice === "replace");
  }
  async function newProject({before,units,fab,show,info}) {
    promptValue("New project",globalThis.WaffleProjectSession.untitledName(),async name => {
      const project = globalThis.Waffle.project(name,globalThis.WaffleParts.catalogue);
      if (units() === "mil") project.units = "mil";
      for (const doc of project.documents) globalThis.WafflePrefs?.sheetDefaults?.(doc);
      // The fab preset loads inside the leave, so the old project is left only once the new one is ready to show.
      let rules;
      const done = await before(async () => { rules = await fab(project); }, project);
      if (!done) return;
      if (done !== "shown") show(project,project.documents[0].id);
      info(rules ? "Project created with " + WaffleI18n.plural(rules, "rule") : "Project created");
    },"Create",undefined,"app");
  }
  function validName(host,name,kind,id) {
    const folder = host.folderProject();
    if (!folder) return true;
    if (!folder.canEdit(id)) {host.info("This Waffle document is read-only.");return false;}
    if (name !== name.normalize("NFC") || /[\\/:*?"<>|\u0000-\u001f\u007f]|[. ]$/.test(name) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) {
      host.info("Choose a valid Waffle document name."); return false;
    }
    const parent = ref => ref?.path?.split("/").slice(0,-1).join("/") || "";
    const folderName = parent(folder.getDocumentRef(id)), key = name.toUpperCase().toLowerCase();
    if (folder.documents().some(d => d.id !== id && d.kind === kind && d.name.toUpperCase().toLowerCase() === key &&
        parent(folder.getDocumentRef(d.id)) === folderName)) {
      host.info("A document with that name already exists in this folder."); return false;
    }
    return true;
  }
  // The name dialog waits on the person. An undo, redo or mirror refresh meanwhile keeps the project (the document
  // joins it as it is now); another project or another draft in its place, or the project closed, gets nothing, and
  // the status line says so.
  function addDocument(kind,host,accept) {
    const board = kind === "pcb", base = board ? "PCB layout" : "Schematic", held = WaffleProjectSession.holdDraft(host);
    const here = () => { if (held() === host.session()) return true; host.info(t("import_save.editor.changed_session")); return false; };
    const names = new Set(host.documentRefs().map(d => d.name.trim().toLowerCase()));
    let next = 1;
    while (names.has((base + " " + next).toLowerCase())) next++;
    promptValue(board ? "Add PCB layout" : "Add schematic sheet",base + " " + next,async name => {
      if (!here()) return;
      if (board && !globalThis.WaffleConnectivity) {
        try { await globalThis.WaffleLazy.need("WaffleConnectivity"); }
        catch (error) { if (here()) host.info(error.message); return; }
      }
      if (!here() || !validName(host,name,kind)) return;
      const {sheet,projectSheet} = globalThis.Waffle, offered = board ? sheet(kind,name) : projectSheet(host.project(),name);
      globalThis.WafflePrefs?.sheetDefaults?.(offered);
      accept(offered);
    },"Add");
  }
  function renameDocument(host) {
    const doc = host.doc(), {id} = doc;
    if (host.folderProject()?.standalone) { host.info("Rename this document in the file manager after closing it."); return; }
    const held = globalThis.WaffleProjectSession.capture(host,{object:false}), was = doc.name;
    promptValue("Rename document",was,name => {
      // (A document renamed or removed elsewhere while the dialog was open is not renamed, and it says so.)
      const doc = held() && host.docById(id);
      if (doc?.name !== was) { host.info(was + " was not renamed: the project changed in another window while the dialog was open. Rename it again."); host.canvas().focus(); return; }
      if (doc.name !== name && validName(host,name,doc.kind,doc.id))
        host.edit(() => {doc.name = name;},"Rename document",[{doc,items:[],fields:["name"]}],{documents:[doc.id]});
      host.canvas().focus();
    },"Rename");
  }
  const pending = host => host.fileSession().imported;
  const native = () => globalThis.WaffleHost;
  const retains = file => !!file && native()?.canConvertSibling?.(file) === true;
  let designOpener = null, importExporter = null, formatRegistry = null;
  function registerDesignOpener(api) { designOpener = api || null; }
  function registerImportExporter(api) { importExporter = api || null; }
  function registerTranslatorRegistry(api) { formatRegistry = api || null; }
  async function loadAction(action) {
    const mods = WaffleLazy.forAction(action);
    if (!mods?.length) return null;
    const loaded = await WaffleLazy.need(mods);
    return (Array.isArray(loaded) ? loaded[0] : loaded) || null;
  }
  async function ensureImportReports() {
    const existing = WaffleKernelHost.get("importReports");
    if (existing) return existing;
    const mods = WaffleLazy.forAction("import-report");
    if (mods?.length) await WaffleLazy.need(mods);
    return WaffleKernelHost.get("importReports") || null;
  }
  async function ensureOpener() {
    if (designOpener) return designOpener;
    const loaded = WaffleLazy.peekAction("open-foreign")?.[0];
    if (loaded) return loaded;
    const mod = await loadAction("open-foreign");
    return designOpener || mod;
  }
  async function ensureExporter() {
    if (importExporter) return importExporter;
    return await loadAction("save-import-export");
  }
  const registryNow = () => formatRegistry || WaffleLazy.peekAction("open-translator-registry")?.[0] || null;
  async function ensureRegistry() {
    const current = registryNow();
    if (current) return current;
    return await loadAction("open-translator-registry");
  }
  async function designMemberSuffixes() {
    const registry = await ensureRegistry();
    if (!registry) return [...nativeMemberSuffixes];
    return [...nativeMemberSuffixes, ...registry.list("import").filter(row => row.group === "design")
      .flatMap(row => row.extensions.filter(ext => !row.projectExtensions?.includes(ext)))];
  }
  const isCompanion = file => registryNow()?.isCompanion?.(file?.name) === true;
  function importStatus(state,host) {
    if (!state) return null;
    return {kind:"foreign",id:state.id,sourceKey:state.sourceKey,translator:state.translator,
      formatLabel:state.formatLabel,sourceLabel:state.sourceLabel,name:host.project().name,
      state:state.operation ? "saving" : state.state,canSaveBeside:retains(state.sourceFile),canExport:state.canExport};
  }
  function syncImportHint(host) {
    const status = pending(host);
    if (!status || status.state === "exported" || status.state === "export-preferred") {
      globalThis.WaffleImportSaveView?.clearHint();
      return;
    }
    WaffleLazy.need("WaffleImportSaveView").then(view => {
      if (pending(host) === status && !status.exported)
        view.hint({formatLabel:status.formatLabel,onSave:anchor => host.saveProject({anchor})});
    },error => host.info(error.message));
  }
  function importState(anchor,host,values) {
    return anchor.imported = {...values,state:"unsaved",
      current:() => host.fileSession() === anchor,revision:() => host.revision()};
  }
  async function draftService() {
    const L = globalThis.WaffleLazy;
    return globalThis.WaffleForeignDrafts ||
      (L?.modules?.().includes("WaffleForeignDrafts") ? await L.need("WaffleForeignDrafts") : null);
  }
  async function prepareImported({read,reports,plan,format,names,signal},host) {
    const previous = host.fileSession(), revision = host.revision(), anchor = {};
    const sourceFiles = [...read.files], owned = sourceFiles.filter(retains), candidates = owned.length ? owned : sourceFiles;
    const extension = f => /\.[^./\\]+$/.exec(f.name.toLowerCase())?.[0];
    const sourceFile = candidates.find(file => format.projectExtensions?.includes(extension(file))) ||
      candidates.find(file => !isCompanion(file)) || candidates[0];
    const entry = reports.remember(anchor,read,plan.ids,names);
    const index = await WaffleLazy.need("WaffleImportSidecars");
    const inputs = (entry.provenance?.files || []).map(({name,path,sha256,byteLength,bytes}) =>
      ({name,path,sha256,byteLength:byteLength ?? bytes?.byteLength}));
    const nativeKey = native()?.importSaveKey?.(sourceFile) || null;
    const sourceKey = nativeKey || format.id+":"+await index.sha(new TextEncoder().encode(JSON.stringify(inputs)));
    const state = importState(anchor,host,{id:entry.scopeId,sourceKey,nativeKey,sourceFile,sourceFiles,inputs,
      name:plan.after.name,translator:format.id,formatLabel:format.label,canExport:format.export === true,
      sourceLabel:sourceFile?.name || names[0],entry});
    function current() {
      signal?.throwIfAborted();
      if (host.fileSession() !== previous || host.revision() !== revision) throw Error(t("import_save.editor.changed_during_open"));
    }
    current();
    const drafts = await draftService();
    await drafts?.begin({pending:state,model:plan.after,entries:[entry],signal});
    try {current();}
    catch (error) {await drafts?.retire(state);throw error;}
    return anchor;
  }
  function bindSource(state) {
    const H = native();
    if (!retains(state.sourceFile) || !H?.bindImportSave) return;
    const key = H.bindImportSave({file:state.sourceFile,files:state.sourceFiles});
    if (!key || state.nativeKey && state.nativeKey !== key) state.sourceFile = null;
    else state.nativeKey = key;
  }
  function activateImported(anchor,host) {
    const state = anchor.imported;
    bindSource(state);
    host.importSessionChanged();
    globalThis.WaffleDocTabs?.captureImport?.(host);
  }
  async function restoreImported({pending:stored,model,entries},host) {
    const [reports,registry] = await Promise.all([ensureImportReports(),ensureRegistry()]);
    if (!reports || !registry) throw Error("Foreign design translators are not available in this build.");
    const format = registry.get(stored?.translator), entry = entries?.find(entry => entry.scopeId === stored.id);
    if (format?.group !== "design" || !entry || typeof stored.sourceKey !== "string") throw Error(t("import_save.editor.invalid_draft"));
    const anchor = {};
    reports.installRetained(anchor,entries);
    const sourceFiles = !native() ? (stored.inputs || []).map(({name,path}) => ({name,path})) : [];
    const sourceFile = sourceFiles.find(file => file.name === stored.sourceLabel) || sourceFiles[0] || null;
    const state = importState(anchor,host,{id:stored.id,sourceKey:stored.sourceKey,nativeKey:stored.nativeKey,inputs:stored.inputs,
      name:model.name,translator:format.id,formatLabel:format.label,canExport:format.export === true,
      sourceLabel:stored.sourceLabel,sourceFile,sourceFiles,entry,restored:true});
    const open = host.openProject ? host.openProject : host.replaceProject;
    const opened = await open(model,{dirty:true,importFileSession:anchor});
    if (opened && state.current()) native()?.bindRestoredImportSave?.({id:state.id,sourceKey:state.sourceKey,format:state.translator});
    return opened;
  }
  async function reselectSource(state,signal) {
    const H = native();
    if (!state.restored || !state.nativeKey || !H?.reselectImportSave || retains(state.sourceFile)) return;
    const files = await H.reselectImportSave({sourceKey:state.nativeKey,format:state.translator,signal});
    if (state.current() && files?.length && retains(files[0])) {
      state.sourceFile = files[0];
      state.sourceFiles = files;
      bindSource(state);
    }
  }
  async function retireDraft(state,host,revision) {
    try {await (await draftService())?.retire(state, revision);}
    catch (error) {host.info(t("import_save.editor.draft_cleanup",{error:error.message}));}
  }
  function saveImported(state, options, ctx) {
    if (state.operation) return state.operation.promise;
    const {host,folderUI,folderContext,clean} = ctx;
    if (!options?.as && !options?.nativeOnly && !host.isDirty() && (state.exported || host.revision() === state.savedRevision)) {
      host.info(t("import_save.editor.no_changes"));
      return Promise.resolve(true);
    }
    const controller = new AbortController(), signal = controller.signal;
    function check() {
      signal.throwIfAborted();
      if (!state.current()) throw new DOMException(t("import_save.editor.changed_session"),"AbortError");
    }
    const operation = state.operation = {controller,promise:null};
    operation.promise = (async () => {
      const view = await WaffleLazy.need("WaffleImportSaveView");
      let exporter, choice;
      if (state.canExport && !options.nativeOnly) {
        exporter = await ensureExporter();
        if (exporter && !options.as && await exporter.recall(state)) choice = "remembered";
      }
      check();
      if (!choice) choice = options.nativeOnly ? "waffle" : await view.firstSave({name:host.project().name,
        id:state.id,sourceKey:state.sourceKey,format:state.translator,formatLabel:state.formatLabel,
        canExport:state.canExport && !!exporter,file:state.sourceFile,anchor:options.anchor,signal});
      check();
      if (choice === "cancel" || !choice) return false;
      if (choice === "export" || choice === "remembered") {
        if (!exporter) throw Error("Exporting to this format is not available in this build.");
        if (choice === "export" && state.restored && !state.sourceFile) await reselectSource(state,signal);
        check();
        if (!state.sourceFile) {
          host.info(t("import_save.editor.choose_original"));
          return false;
        }
        const revision = host.revision();
        state.name = host.project().name;
        const result = await exporter.exportImported({session:state,project:host.project(),getProject:()=>host.project(),choice,signal,anchor:options.anchor,isCurrent:state.current,onStatus:text=>host.info(text),pickFile:host.pickFile});
        check();
        if (result.status !== "exported") {
          if (result.status === "downloaded") host.info(t("import_save.editor.downloaded",{name:result.name}));
          else if (result.reason) host.info(result.reason);
          return false;
        }
        if (host.revision() !== (result.revision ?? revision)) {
          host.info(t("import_save.editor.exported_snapshot"));
          return false;
        }
        state.state = result.remembered ? "export-preferred" : "exported";
        state.exported = true;
        state.savedRevision = result.revision ?? revision;
        clean();
        host.info(result.preferenceError ? t("import_save.editor.preference_failed",{name:result.name,error:result.preferenceError}) :
          t("import_save.editor.exported",{name:result.name}));
        await retireDraft(state,host,result.revision ?? revision);
        return true;
      }
      if (choice !== "waffle") return false;
      if (!options.as) await reselectSource(state,signal);
      check();
      const source = !options.as && retains(state.sourceFile) ? state.sourceFile : undefined;
      if (!native()?.chooseProjectFolder && !source && options.download !== false &&
          !await view.confirmPortable({name:host.project().name,anchor:options.anchor,signal})) return false;
      check();
      const entries = WaffleKernelHost.get("importReports")?.retained() || [];
      const entry = entries.find(current => current.scopeId === state.entry.scopeId);
      const ui = await folderUI();
      check();
      const at = state.revision();
      try {
        const saved = await ui.create(folderContext(),{source,entry,entries,signal,download:options.download,firstSave:true});
        if (saved && host.folderProject() && !host.isDirty()) await retireDraft(state,host,at);
        return saved;
      } finally {
        if (state.current() && retains(state.sourceFile)) bindSource(state);
      }
    })().catch(error => {
      if (state.current() && error.name !== "AbortError") host.info(error.message);
      return false;
    }).finally(() => {
      if (state.operation === operation) state.operation = null;
      if (state.current()) host.importSessionChanged();
    });
    host.importSessionChanged();
    return operation.promise;
  }
  // Opening progress in the status bar: a thin accent bar before the status text, which
  // carries the label. Determinate once the reader reports file counts. Display only.
  function openProgress(selection, info) {
    const status = globalThis.document?.getElementById?.("status");
    const named = selection.find(f => /\.(prjpcb|kicad_pro|eprj3|waffle)$/i.test(f?.name || "")) ||
      selection.find(f => !isCompanion(f)) || selection[0];
    const name = String(named?.folderProject?.name || named?.name || "").replace(/\.[^./]+$/,"") || "files";
    let node = null;
    if (status?.parentNode) {
      node = element("span");
      node.className = "ui-progress status-progress";
      node.setAttribute("role","progressbar");
      status.before(node);
    }
    // The bar shows the whole open, not only file reading: reading fills the first part, and the
    // reader's later stages (preparing, pouring each board, activating) call stage() for the rest.
    // It never moves backwards. Without file counts or a stage it stays indeterminate.
    let from = 0, span = .55, shown = -1;
    const show = (fraction, label) => {
      if (!node) return;
      const known = fraction != null;
      node.setAttribute("aria-label",label);
      node.toggleAttribute("data-indeterminate",!known);
      if (known) {
        shown = Math.max(shown, Math.min(1, fraction));
        node.setAttribute("aria-valuemin","0"); node.setAttribute("aria-valuemax","100");
        node.setAttribute("aria-valuenow",String(Math.round(shown * 100)));
        const w = node.clientWidth;
        node.style.setProperty("--ui-progress", String(w ? Math.round(w * shown) / w : shown));
      } else {
        for (const a of ["aria-valuemin","aria-valuemax","aria-valuenow"]) node.removeAttribute(a);
        node.style.removeProperty("--ui-progress");
      }
      info(label);
    };
    const bar = {
      update({done = 0, total = 0} = {}) {
        const known = total > 1;
        show(known ? from + span * Math.min(done,total) / total : shown >= 0 ? shown : null,
          known ? t("import_save.editor.opening_count",{name,done:Math.min(done + 1,total),total}) : t("import_save.editor.opening",{name}));
      },
      // A later stage of the open: the bar runs from `start` towards `end` as `part` goes 0 → 1.
      stage(start, end, part = 0, label) {
        from = start; span = end - start;
        show(start + span * Math.max(0, Math.min(1, part)), label || t("import_save.editor.opening",{name}));
      },
      end() { node?.remove(); node = null; }
    };
    bar.update();
    return bar;
  }
  async function open(selection, options, ctx) {
    const {host,info,folderUI,folderContext} = ctx;
    const openFolder = async folder => {
      const ui = await folderUI();
      options.current?.();
      return ui.open(folder,folderContext(),{expectedProjectId:options.expectedProjectId,signal:options.signal,
        current:options.current && (()=>{options.current();return true;})});
    };
    const first = selection[0];
    let progress;
    try {
      options.current?.();
      if (options.directories?.some(nativeMemberName)) throw Error("A Waffle document must be a regular file, not a folder.");
      if (!first) return false;
      progress = openProgress(selection,info);
      if (!first.folderProject && !options.into && await isCamSelection(selection)) {
        const items = [];
        for (const file of selection) {
          options.current?.();
          if (/\.txt$/i.test(file.name) && !(await sniffCamText(file))) continue;
          const again = async () => new Uint8Array(await file.arrayBuffer());
          items.push({name: file.name, data: await again(), again});
        }
        options.current?.();
        const title = selection.length === 1 ? selection[0].name : "Gerber viewer";
        const source = selection.map(f => f.name).join(", ");
        return await openInGerberViewer(items, {host, info, title, source}, options);
      }
      if (first.folderProject || selection.length === 1 && /\.zip$/i.test(first.name) && !options.into) {
        if (options.into || selection.length !== 1) throw Error("Open one Waffle project folder with File › Open.");
        let opened;
        if (first.folderProject) {
          opened = await openFolder(first.memberPath ? {...first.folderProject,memberPath:first.memberPath} : first.folderProject);
        } else {
          try {
            opened = await (await WaffleLazy.need("WaffleProjectArchiveUI")).open(first,{openFolder,signal:options.signal});
          } catch (zipError) {
            if (zipError?.name === "AbortError" || ["cancelled","stale_target"].includes(zipError?.code)) throw zipError;
            const bytes = new Uint8Array(await first.arrayBuffer());
            options.current?.();
            await WaffleLazy.need(["WaffleImportFormats", "WaffleGerberParser"]);
            let camFiles = [];
            let camError = null;
            try { camFiles = globalThis.WaffleGerberParser.extractArchive(bytes); } catch (e) { camError = e; }
            if (!camFiles.length) throw camError || zipError;
            opened = await openInGerberViewer(camFiles, {host, info, title: first.name, source: first.name}, options);
          }
        }
        const session = first.memberPath && host.folderProject?.();
        if (opened && session?.openedMember?.kind === "library") {
          const UI = await WaffleLazy.need("WaffleNativeMemberUI");
          const component = await session.ensureDocument(session.openedMember.id);
          if (host.folderProject?.() === session) await UI.showLibrary(component,host);
        }
        return opened;
      }
      const manifests = selection.filter(file => /\.waffle$/i.test(file.name));
      if (manifests.length) {
        if (options.into || manifests.length !== 1) throw Error("Open one Waffle project folder with File › Open.");
        return await (await WaffleLazy.need("WaffleProjectArchiveUI")).openManifest(manifests[0],selection,{openFolder,signal:options.signal});
      }
      if (selection.some(file => nativeMemberName(file.name))) {
        if (selection.length !== 1) throw Error("Open or add one Waffle document or component file at a time.");
        const into = options.into || options.drop && !host.isStarter();
        const UI = await WaffleLazy.need("WaffleNativeMemberUI");
        const current = () => {
          options.current?.();
          if (into && options.documentCurrent && !options.documentCurrent()) throw Error(t("import_save.editor.changed_during_open"));
        };
        return await UI.open(first,{host,openFolder,into,current,beforeCommit:options.beforeCommit});
      }
      const reader = await ensureOpener();
      if (!reader?.open) throw Error("Opening this file format is not available in this build.");
      return await reader.open(selection,options,host,{
        context:ctx.context,leave:ctx.leave,adopt:ctx.adopt,report,fitOpened:ctx.fitOpened,progress,
        prepareImported:input => prepareImported(input,host),activateImported
      });
    } catch (error) {
      if (error.name==="AbortError" || ["cancelled","stale_target"].includes(error.code)) return false;
      info(error.message); report([error.message],"Couldn’t open this file");
      return false;
    } finally {
      progress?.end();
    }
  }
  return Object.freeze({report,promptValue,confirmReplace,open,newProject,addDocument,renameDocument,nativeMemberSuffixes,nativeFiles,
    designMemberSuffixes,registerDesignOpener,registerImportExporter,registerTranslatorRegistry,
    importStatus,syncImportHint,bindSource,saveImported,restoreImported,retireDraft});
})();
