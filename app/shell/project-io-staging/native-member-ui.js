"use strict";

// A loose native member uses the same owner projection and edit/save cursor as a
// folder member. The synthetic index lives in memory and has no filesystem grant.
globalThis.WaffleNativeMemberUI = (() => {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model;
  const kinds = new Map(Object.entries({...F.documentSuffix,library:".wlib"}).map(([kind, suffix]) => [suffix,kind]));
  const utf8 = new TextEncoder();
  const limit = 256 * 1024 * 1024;
  const suffix = name => /\.[^.]+$/.exec(name ?? "")?.[0]?.toLowerCase();
  const stem = name => name.slice(0,name.lastIndexOf("."));
  const copyName = (name, ext) => name + " copy" + ext;
  function safeName(name, kind) {
    let value = name.slice(0,240).normalize("NFC").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g,"-").trim().replace(/[. ]+$/,"");
    if (!value || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) value = "_" + (value || kind);
    while (utf8.encode(value).length > 200) value = Array.from(value).slice(0,-1).join("");
    return value;
  }
  async function read(file) {
    const ext = suffix(file.name), kind = kinds.get(ext);
    if (!kind || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limit || typeof file.arrayBuffer !== "function")
      throw Error("Choose one regular Waffle document or component file.");
    let bytes;
    try { bytes = new Uint8Array(await file.arrayBuffer()); }
    catch { throw Error("Waffle cannot read the selected item as a regular file."); }
    if (bytes.byteLength !== file.size) throw Error("The document changed while opening. Select the file again.");
    const record = M.parse(bytes,{kind});
    if (record.header.requires?.includes(F.tableFeature)) await globalThis.WaffleLazy.need("WaffleTableFormat");
    const id = record.header.id, name = safeName(stem(file.name),kind);
    return {record,kind,id,name,ext,bytes,proof:file.nativeCopy};
  }
  function notice(member) {
    const unsupported = F.unsupportedMessage(member.record);
    return unsupported ? "This file is read-only. " + unsupported :
      "This Waffle document is read-only.";
  }
  function reference(member,path) {
    return member.kind === "library" ? {kind:"library",id:member.id,path} :
      {kind:"document",id:member.id,docKind:member.kind,name:member.name,path};
  }
  async function saveBrowser(file, before, next, host) {
    const handle = file.fileHandle;
    if (!handle?.createWritable) {
      if (await host.exportFile(file.name,next.bytes) === false) throw Error("Save cancelled.");
      return {transaction:"download"};
    }
    const current = await handle.getFile();
    if (F.sha256(new Uint8Array(await current.arrayBuffer())) !== before.sha256)
      throw Error("This document changed on disk. Reopen the file before saving.");
    const writer = await handle.createWritable();
    try { await writer.write(next.bytes); await writer.close(); }
    catch (error) { await writer.abort().catch(() => {}); throw error; }
    const written = await handle.getFile();
    if (F.sha256(new Uint8Array(await written.arrayBuffer())) !== next.sha256)
      throw Error("The saved file could not be verified.");
    return {transaction:"browser-document"};
  }
  async function standalone(file, member, ctx) {
    const native = globalThis.WaffleHost, grant = file.standaloneMember;
    if (grant && grant.sha256 !== F.sha256(member.bytes))
      throw Error("The selected file differs from the approved document.");
    const readOnly = !!(grant?.readOnly || member.record.readOnly || member.kind === "library" && member.record.newer || native && !grant);
    const Browser = await WaffleLazy.need("WaffleBrowserProject");
    const {kind,id,name,ext,record,bytes} = member;
    const path = (kind === "library" ? "libraries/" : "") + name + ext;
    const mask = "Project.waffle", originals = new Map([[path,bytes]]);
    const projectId = "loose-" + F.sha256(utf8.encode(id)), refs = [reference(member,path)];
    let entryDocument = id;
    if (kind === "library") {
      const blank = {...Waffle.sheet("schematic","Component"),id:projectId + "/component"};
      entryDocument = blank.id;
      const canvas = "Component.wsch";
      originals.set(canvas,F.serialize(M.createDocument(blank)));
      refs.push(reference({kind:blank.kind,id:blank.id,name:blank.name},canvas));
    }
    const {formatVersion,compatibleWith} = record.header;
    const header = {kind:"project",id:projectId,formatVersion,name,entryDocument};
    if (compatibleWith) header.compatibleWith = compatibleWith;
    originals.set(mask,F.serialize(F.create(header,refs,M.readOptions("project",projectId))));
    const folder = Browser.create(mask,originals,{
      temporary:false, draftScope:grant?.draftScope || null,
      close:grant && (() => native?.nativeMemberClose?.({grant:grant.grant})),
      async commit(previous,next,plan) {
        // A loose file has no grant for its synthetic index, another document or external media.
        if (plan.length !== 1 || plan[0].path !== path || !previous.has(path) || !next.has(path))
          throw Error("This change needs a Waffle project folder.");
        const before = previous.get(path), after = next.get(path);
        if (!grant) return saveBrowser(file,before,after,ctx.host);
        const change = plan[0], update = change.splice && grant.splices ? {splice:change.splice} :
          {data:change.data ?? WaffleFolderDrafts.base64(after.bytes)};
        const reply = await native.nativeMemberCommit({grant:grant.grant,expected:before.sha256,...update});
        if (!reply?.saved || reply.hash !== after.sha256) throw Error(reply?.error || "The saved document could not be verified.");
        return reply;
      }
    });
    folder.readOnly = readOnly;
    folder.standalone = {id,path,kind,name:file.name,nativeGrant:grant?.grant,readOnly,notice:readOnly ? notice(member) : "",
      beforeSave: !grant && typeof file.fileHandle?.requestPermission === "function" ? async () => {
        if (await file.fileHandle.requestPermission({mode:"readwrite"}) !== "granted") throw Error("Write access was not granted.");
      } : null,
      async copyOriginal() {
        const session = ctx.host.folderProject();
        if (session?.standalone !== this) return false;
        try {
          const output = await session.copyStandalone(), outputName = copyName(stem(file.name),ext);
          if (ctx.host.folderProject() !== session) return false;
          if (grant && native?.nativeMemberExportCopy)
            return await native.nativeMemberExportCopy({grant:grant.grant,name:outputName,data:WaffleFolderDrafts.base64(output)});
          if (native && grant) {
            const url = URL.createObjectURL(new Blob([output],{type:"application/octet-stream"}));
            const link = Object.assign(document.createElement("a"),{href:url,download:outputName});
            link.click(); setTimeout(() => URL.revokeObjectURL(url),1000);
            return true;
          }
          return await ctx.host.exportFile(outputName,output);
        } catch (error) { ctx.host.info(error.message); return false; }
      }
    };
    if (!await ctx.openFolder(folder)) return false;
    const session = ctx.host.folderProject();
    if (session?.standalone !== folder.standalone) return false;
    if (kind === "library") {
      const component = await session.ensureDocument(id);
      if (ctx.host.folderProject() !== session) return false;
      await showLibrary(component,ctx.host,folder.standalone);
    }
    if (readOnly && ctx.host.folderProject() === session) ctx.host.info(folder.standalone.notice);
    return true;
  }
  // A component file on its own: its symbol and footprint, each under its head with its editor, then its facts as
  // rows (WaffleCatalogue reads them) and its sourcing. Editable: Close · Save; read-only: Save original copy… · Close.
  async function showLibrary(definition,host,standalone) {
    const session = host.fileSession(), currentProject = WaffleProjectSession.capture(host, {revision:true});
    const active = () => host.fileSession() === session && currentProject();
    const [catalogue,K] = await WaffleLazy.need(["WaffleCatalogue","WaffleUIKit"]);
    if (!active()) return false;
    const current = () => host.project().library.find(d => d.id === definition.id);
    const canEdit = standalone && !standalone.readOnly, r = catalogue.record(definition), f = r.f;
    let dialog;
    const edit = async kind => {
      const L = await WaffleLazy.need("WaffleLibraryPanelUI");
      const def = active() && current();
      if (!def) return;
      // The component editors save into the library and say what they change (touched); without it, the
      // component's definition as it is after the save.
      const context = {currentProject:host.project,info:host.info,edit:(fn,_label,touched) => {
        if (!active() || !host.edit(fn,"Edit component",touched ?? (() => [{library:[def,current()].filter(Boolean)}]),{documents:[def.id]}))
          throw Error("This Waffle component is read-only.");
        host.saveProject();
      }};
      (kind === "symbol" ? L.openSymbolEditor : L.openFootprintEditor)(context,def);
      dialog.close();
    };
    const drawings = [], editors = {};
    // A preview is a well of one size: the drawing, or what is missing, centred in it. Each sits in its own column;
    // the heads share a row, so the wells line up also where one head carries a taller button.
    const preview = (kind,label) => {
      const shape = kind === "pcb" ? definition.footprint : definition.symbol, well = K.el("div","ui-cad-well");
      if (kind === "schematic") well.dataset.face = "paper";
      if (shape) {
        const canvas = K.el("canvas");
        canvas.setAttribute("role","img"); canvas.setAttribute("aria-label",label + " of " + definition.name);
        well.append(canvas); drawings.push([canvas,kind]);
      // The well centres its empty state (K.empty's own centred face is taller than a preview well).
      } else well.append(K.empty({text:"No " + label.toLowerCase()}));
      const editor = editors[kind] = canEdit && shape && K.button("Edit " + label.toLowerCase() + "…",{variant:"quiet",size:"sm",run:() => edit(kind === "pcb" ? "footprint" : "symbol")});
      // What the drawing shows, after its head: the symbol's gate count, the footprint's name.
      const gates = kind === "schematic" && shape?.parts > 1 ? " · " + shape.parts + " gates" : kind === "pcb" && shape?.name ? " · " + shape.name : "";
      return K.section(label + gates,{actions:editor ? [editor] : []},well);
    };
    const previews = K.el("div","member-previews");
    previews.append(preview("schematic","Symbol"),preview("pcb","Footprint"));
    const body = [...(standalone?.notice ? [K.el("p",null,standalone.notice)] : []), previews];
    if (r.state === "obsolete" || r.state === "deprecated") body.push(K.notice({tone:r.state === "obsolete" ? "danger" : "warning",
      text:r.state === "obsolete" ? "Obsolete: this component cannot be placed. Choose a replacement or change its lifecycle state." : "Deprecated: prefer a newer replacement for new designs."}));
    const pins = definition.symbol?.pins;
    if (pins?.length) {
      const gated = definition.symbol.parts > 1, table = K.el("table","ui-table");
      table.setAttribute("aria-label","Symbol pins");
      const pinsSection = K.section("Pins (" + pins.length + ")",{collapsible:true,open:false},table);
      pinsSection.addEventListener("toggle",() => {
        if (!pinsSection.open || table.rows.length) return;
        const head = table.createTHead().insertRow(), rows = table.createTBody();
        for (const column of gated ? ["Number","Name","Gate"] : ["Number","Name"]) { const th = K.el("th",null,column); th.scope = "col"; head.append(th); }
        for (const pin of pins) {
          const row = rows.insertRow();
          row.insertCell().textContent = pin.number ?? "—";
          row.insertCell().textContent = pin.name || "—";
          if (gated) row.insertCell().textContent = pin.part > 0 ? pin.part : "All";
        }
      });
      body.push(pinsSection);
    }
    const facts = K.el("div"), fact = (caption,value) => { if (value !== "" && value != null) facts.append(K.propRow(caption,String(value),{clip:true})); };
    const seen = new Set(["value","tolerance","voltage","package","case","lcsc #"]);
    fact("Category",r.group === r.cat ? r.cat : r.group + " › " + r.cat);
    fact("Value",f.value); fact("Package",f.package); fact("Mounting",f.mounting); fact("Pins",f.pins); fact("Tolerance",f.tolerance); fact("Voltage",f.voltage);
    for (const [k,v] of Object.entries(definition.parameters || {})) if (!seen.has(catalogue.fold(k)) && typeof v !== "object" && String(v).trim()) fact(k,v);
    fact("Library id",definition.id);
    const supplier = catalogue.sourced(definition);
    body.push(facts,K.notice({tone:supplier ? "success" : "warning",
      text:supplier ? "Supplier part: " + supplier : "Generic part: needs sourcing before ordering (BOM › Optimise › Suppliers)."}));
    if (definition.description) body.push(K.el("p",null,definition.description));
    const close = {label:"Close",role:canEdit ? "dismiss" : "primary dismiss"};
    const actions = canEdit ? [close,{label:"Save",role:"primary",run:async () => { if (active()) await host.saveProject(); return false; }}]
      : standalone?.readOnly ? [{label:"Save original copy…",run:() => standalone.copyOriginal()},close] : [close];
    // Focus starts where it did when the editors were footer buttons: on Edit footprint…, when there is one.
    dialog = WaffleShell.dialog({title:definition.name,labelWidth:120,body,actions,initialFocus:editors.pcb || undefined});
    requestAnimationFrame(() => {
      for (const [canvas,kind] of drawings) try { WaffleCanvas.preview(canvas,definition,kind); } catch (error) { host.info(error.message); }
    });
    return true;
  }
  function uniqueName(name, existing) {
    const used = new Set(existing.map(F.pathKey));
    if (!used.has(F.pathKey(name))) return name;
    for (let n = 2;; n++) {
      const next = name + " (" + n + ")";
      if (!used.has(F.pathKey(next))) return next;
    }
  }
  // The copy owns new document/item identities. Only typed local reference fields
  // are rebased. External sheet/library/asset references can remain unresolved.
  const referenceKeys = new Set(["id","item","itemId","object","objectId","document","documentId","doc","docId",
    "board","sheet","view","note","anchorId","polygon","ownerId","sourceItem","targetId","frame","frameId","part","partId",
    "parent","owner","thread","threadId","image","imageId","panel","panelId","track","trackId"]);
  const referenceLists = new Set(["itemIds","objectIds","trackIds","partIds"]);
  function independentDocument(owner,record) {
    const ids = new Map([[owner.id,Waffle.id()]]);
    const allocate = id => { if (typeof id === "string" && id && !ids.has(id)) ids.set(id,Waffle.id()); };
    for (const item of owner.items) allocate(item.id);
    for (const row of record.records()) if (row.kind !== "modelAlias") { allocate(row.id); allocate(row.value?.id); }
    for (const collection of Object.values(owner.drawing || {})) if (Array.isArray(collection))
      for (const child of collection) allocate(child?.id);
    function rebase(value) {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(rebase); return; }
      for (const [key,child] of Object.entries(value)) {
        if (referenceKeys.has(key) && ids.has(child)) value[key] = ids.get(child);
        else if (referenceLists.has(key) && Array.isArray(child)) value[key] = child.map(id => ids.get(id) ?? id);
        else rebase(child);
      }
    }
    rebase(owner);
    return owner;
  }
  async function copy(member,host,options={}) {
    const session = host.fileSession(), project = host.project(), folder = host.folderProject(), held = WaffleProjectSession.holdDraft(host);
    if (folder?.standalone) throw Error("Open a Waffle project folder before adding a document copy.");
    const raw = member.record.readOnly;
    if (raw && !folder) throw Error("Save this project to a Waffle folder before adding a read-only document.");
    if (!raw && (member.record.newer || [...member.record.records()].some(row => member.record.isOpaque(row.id))))
      throw Error("This file needs a newer Waffle reader for an editable copy. Open it to save an unchanged copy.");
    const library = member.kind === "library";
    const owner = library ? M.library(member.record) : M.document(member.record,{name:member.name});
    owner.name ||= member.name;
    const referencedMedia = M.dependencies(member.record).some(ref => ref.kind === "asset" || ref.kind === "model");
    if (!library && !raw) independentDocument(owner,member.record);
    if (library) {
      if (!raw) {
        if (project.library.some(def => def.id === owner.id) || folder?.getDocumentRef(owner.id)) owner.id = Waffle.id();
        owner.name = uniqueName(owner.name || member.name,project.library.map(def => def.name));
      }
    } else {
      await Promise.all([WaffleLazy.need(WaffleLazy.validatorsFor({documents:[owner],library:[]})),WaffleLazy.forContent(project,{documents:[owner]})]);
      if (owner.kind === "drawing" && !owner.drawing) owner.drawing = WaffleDrawing.normalize({});
      if (!raw) owner.name = uniqueName(owner.name,host.documentRefs().map(doc => doc.name));
    }
    if (raw && globalThis.WaffleHost && (!member.proof?.grant || member.proof.sha256 !== F.sha256(member.bytes)))
      throw Error("Choose the original file with Add existing document to project so Waffle can verify the copy.");
    const stage = raw && await folder.prepareNativeCopy(owner,member.kind,member.bytes,member.proof);
    if (host.fileSession() !== session || host.project() !== project || held() !== host.session()) throw Error("The open project changed. Add the file again.");
    options.current?.();
    options.beforeCommit?.();
    const discard = stage && stage();
    let added = false;
    try {
      added = !!host.edit(() => (library ? project.library : project.documents).push(owner),library ? "Add component copy" : "Add document copy",
        library ? [{library:[owner]}] : [{doc:owner,items:[],fields:true}]);
      if (!added) return false;
    } finally { if (!added && discard) discard(); }
    if (!library) await host.selectDocument(owner.id);
    const message = "Added " + owner.name + " as a copy." + (raw ? " " + notice(member) : "");
    host.info(referencedMedia ? message + " Referenced media stays separate." : message);
    return true;
  }
  async function open(file,{host,openFolder,into,current,beforeCommit}) {
    const anchor = host.fileSession(), project = host.project(), grant = file.standaloneMember?.grant;
    try {
      const member = await read(file);
      current?.();
      if (host.fileSession() !== anchor || host.project() !== project) throw Error("The open project changed. Select the file again.");
      return await (into ? copy(member,host,{current,beforeCommit}) : standalone(file,member,{host,openFolder}));
    } finally {
      if (grant && host.folderProject()?.standalone?.nativeGrant !== grant)
        await Promise.resolve(globalThis.WaffleHost?.nativeMemberClose?.({grant})).catch(() => {});
    }
  }
  async function focusMember(path,host) {
    const H = globalThis.WaffleHost;
    const isNative = s => !!s && !s.temporary && !s.standalone && (!H?.ownsFolderGrant || H.ownsFolderGrant(s.grant));
    let session = host.folderProject(), selected = isNative(session) ? session.memberAtPath(path) : null;
    if (!selected && host.projects) {
      for (const p of host.projects()) {
        if (p.active) continue;
        const info = host.projectEntryInfo?.(p.id);
        if (isNative(info?.folderProject) && info.folderProject.memberAtPath?.(path)) {
          if (!await host.activateProject?.(p.id) || host.folderProject() !== info.folderProject) return false;
          session = host.folderProject();
          selected = isNative(session) ? session.memberAtPath(path) : null;
          break;
        }
      }
    }
    if (!selected) return false;
    if (selected.kind !== "library") { await host.selectDocument(selected.id); return true; }
    const component = await session.ensureDocument(selected.id);
    return host.folderProject() === session && showLibrary(component,host,session.standalone);
  }
  async function readComponent(file) {
    const member = await read(file);
    if (member.kind !== "library" || member.record.readOnly || member.record.newer ||
        [...member.record.records()].some(row=>member.record.isOpaque(row.id)))
      throw Error("Choose a Waffle component supported by this version.");
    return {id:member.id,name:member.name,defs:[M.library(member.record)]};
  }
  return Object.freeze({open,showLibrary,focusMember,readComponent});
})();
