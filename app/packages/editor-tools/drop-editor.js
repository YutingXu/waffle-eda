"use strict";

// The editor supplies trusted selections and resolves the actual drop target.
globalThis.WaffleDropEditor = (() => {
  const G = globalThis, D = G.WaffleDrop, L = G.WaffleLazy;
  const enabled = () => G.WafflePrefs?.get("butter.drop") === true;
  const type = "application/x-waffle-drop";
  let pending, offered;
  // The drop-target language and transfer status (drop-ui.js, lazy).
  L.register("WaffleDropUI", {scripts:["packages/editor-tools/drop-ui.js"], css:["packages/editor-tools/drop-ui.css"]});
  const ui = () => G.WaffleDropUI;
  L.need("WaffleDropUI").then(module => module.install(), error => G.console?.warn?.(error));

  function offer(event, source, prepare) {
    if (!enabled() || !event?.isTrusted || event.type !== "dragstart" || !event.dataTransfer) return false;
    const host = G.WaffleNavHost, project = host.project(), token = crypto.randomUUID();
    offered = {source:{...source,projectId:project.id}, token, project, revision:host.revision(), prepare};
    event.dataTransfer.setData(type,token);
    event.dataTransfer.effectAllowed = "copy";
    event.target.addEventListener("dragend",()=>{
      if (offered?.token === token) offered = null;
    },{once:true});
    return true;
  }

  async function receive(host, receiver, source, target, scope, signal) {
    const ticket = receiver.capture(source,target,scope);
    const cancel = () => receiver.cancel(ticket);
    pending?.();
    pending = cancel;
    const key = event => {if (event.key === "Escape") cancel();};
    const offProject = host.on("replace",cancel), offDoc = host.on("document",cancel);
    const offEdit = host.on("change",cancel);
    const offPrefs = G.WafflePrefs.on("butter.drop",()=>{if (!enabled()) cancel();});
    document.addEventListener("keydown",key,true);
    signal?.addEventListener("abort",cancel,{once:true});
    if (signal?.aborted) cancel();
    const approve = ui()?.track({receiver,ticket,cancel}) ?? (()=>true);
    let outcome, failure;
    try {
      return outcome = await receiver.apply(ticket,approve);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (pending === cancel) ui()?.settle(outcome,failure);
      document.removeEventListener("keydown",key,true);
      signal?.removeEventListener("abort",cancel);
      offProject?.();
      offDoc?.();
      offEdit?.();
      offPrefs?.();
      if (pending === cancel) pending = null;
    }
  }

  function report(host,error) {
    if (error.name !== "AbortError" && !["cancelled","consent_required","stale_target"].includes(error.code))
      host.info(error.message);
  }

  const editPlan = change => ({apply:({commit})=>{commit(); return change();}});
  const primaryDef = (def, project) => def?.mirrorOf && project?.library ? project.library.find(d => d.id === def.mirrorOf) || def : def;
  const isPlaceableDef = (def, project) => {
    const p = primaryDef(def, project);
    return G.WaffleLibraryStore?.isPlaceable ? G.WaffleLibraryStore.isPlaceable(p) : String(p?.state || "").trim().toLowerCase() !== "obsolete";
  };
  const obsoleteMessage = (def, project) => {
    const p = primaryDef(def, project);
    return G.WaffleLibraryStore?.obsoleteMessage ? G.WaffleLibraryStore.obsoleteMessage(p) : (p?.name || p?.id || "This component") + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.";
  };
  function place(host,doc,point,definition,library) {
    const A = G.Waffle, project = host.project();
    if (!isPlaceableDef(definition, project)) throw Error(obsoleteMessage(definition, project));
    let instance, def, said = "", wired = [];
    const accepted = host.edit(()=>{
      ({def,said} = library ? G.WaffleLibrary.addComponent(library,definition,project) : {def:definition,said:""});
      if (!isPlaceableDef(def, project)) throw Error(obsoleteMessage(def, project));
      if (!A.geometries(def,doc.kind)) throw Error("This component has no symbol or footprint for this editor.");
      instance = A.instantiate(project,def,point.map(value=>A.snap(value,A.snapStep(doc))));
      if (doc.kind === "schematic" && (A.unitCount(def) || 1) > 1) instance.unit = 1;
      doc.items.push(instance);
      if (doc.kind === "schematic") wired = G.WaffleWireEdit?.finishForHost?.(doc, host, [instance], {allowSplit: true}) || [];
    // The placed part and, for a component taken from a library source, its definition and what comes with it.
    },"Place library component",()=>library?[{doc,items:[instance,...wired]},{library:[def]},{fields:["blobs","componentFamilies"]}]:[{doc,items:[instance,...wired]}],{documents:[doc.id],items:[]});
    if (accepted && host.doc()===doc && doc.items.includes(instance)) host.select([instance.id]);
    if (accepted && said) host.info(def.name + " placed. " + said);
    return !!accepted;
  }

  async function reference(event, host, target) {
    const packet = offered, doc = host.doc();
    if (!enabled() || !packet || !event?.isTrusted || event.token !== packet.token) return false;
    offered = null;
    const current = () => host.project() === packet.project && host.doc() === doc && host.revision() === packet.revision;
    if (!current()) return false;
    const args = {documentId:doc.id,...target.args};
    const command = (route, options) => ({apply:async ({check,commit})=>{
      const editor = await L.need("WaffleButterEditor");
      check(); // State commands can act without a proposal or beforeCommit hook.
      return editor.apply(route,options,{beforeCommit:commit});
    }});
    const source = packet.source;
    const receiver = D.createReceiver({enabled,current,handlers:{
      "place-library": async ({target,signal,check}) => {
        const result = packet.prepare ? await packet.prepare(signal) : {def:host.defs().get(source.id)};
        check();
        if (!isPlaceableDef(result?.def, host.project())) throw Error(obsoleteMessage(result?.def, host.project()));
        if (!G.Waffle.geometries(result?.def,doc.kind)) throw Error("This component has no symbol or footprint for this editor.");
        await L.forPart(host.project(),doc.kind,result.def);
        check();
        return editPlan(()=>place(host,doc,target.point,result.def,result.lib));
      },
      "scope-rule": () => command("butter.drop.scope-rule",{...args,ruleId:target.id,netId:source.id}),
      "bind-calculation": () => command("butter.drop.bind-calculation",{...args,calculationId:target.id,
        partId:source.id,partDocumentId:source.documentId}),
      "resolve-result": () => ({apply:async ({commit})=>{
        const result = await G.WaffleButter.run("butter.drop.resolve-result",
          source.kind === "object-link" ? {link:source.id} : {objectId:source.id,documentId:source.documentId,projectId:packet.project.id});
        const found = result.result?.target;
        if (result.result?.status !== "found" || !found?.documentId) return false;
        commit();
        const sameDesign = G.WaffleProjectSession.capture(host,{revision:true});
        await host.selectDocument(found.documentId);
        if (!sameDesign() || host.doc()?.id !== found.documentId) return false;
        const selected = host.doc().items.find(item=>item.id===(found.presentedId ?? found.objectId));
        if (!selected) return false;
        host.select([selected.id]);
        host.zoomTo(G.Waffle.bounds(G.Waffle.itemPoints(selected,host.defs().get(selected.def),host.doc().kind)));
        return true;
      }}),
      "paste-entry": () => command("butter.visualHistory.clipboard-paste",{entry:source.id,
        documentId:doc.id,x:target.point[0],y:target.point[1]}),
      "transfer-tab": () => command("butter.windows.move-tab-to-new-window",{tab:source.id})
    }});
    try {return await receive(host,receiver,source,target,doc);}
    catch (error) {report(host,error); return false;}
  }

  // file: what was dropped, when it can be read again.
  async function prepareModel(host, hit, input, signal, file) {
    const def = host.defs().get(hit.item.def);
    const client = await L.need("WaffleTranslatorClient");
    const result = await client.import([file ? await client.open(file, input.bytes) : input],{translator:"step",signal});
    const read = result.provenance?.files?.[0], mesh = result.provenance?.mechanical?.mesh;
    if (!read?.bytes || mesh?.error) throw Error(mesh?.error || "The STEP model could not be read.");
    const data = G.WaffleDropData || await L.need("WaffleDropData");
    const next = data.model(def.model3d || def.footprint.model3d,(await client.read(input.name,read.bytes)).modelFile);
    const step = await L.need("WaffleSTEPImport");
    if (mesh && next.stepText) step.remember(next.stepText,mesh);
    return editPlan(()=>{
      const rows = data.attach(host.project(),def,next), docs = [...new Set(rows.slice(1).map(row=>row.doc))].filter(Boolean);
      return host.edit(()=>{for (const {owner,path,after} of rows) {
        const at = path.slice(0,-1).reduce((value,key)=>value[key],owner), key = path.at(-1);
        if (after) at[key] = after; else delete at[key];
      }},"Attach STEP model",[{library:[def]},...docs.map(doc=>({doc,items:rows.filter(row=>row.doc === doc).map(row=>row.owner)}))]);
    });
  }

  async function prepareLibrary(host,doc,point,file,signal,check,load) {
    await L.need(["WaffleDesignReader","WaffleLibrary"]);
    check();
    let readable = file;
    if (load) {
      const input = await D.readBytes(file,{signal,load:signal=>load(file,signal)});
      check();
      readable = typeof File === "function"
        ? new File([input.bytes], input.name, {type: input.mime || ""})
        : {name:input.name,size:input.size,arrayBuffer:async()=>input.bytes.buffer};
    }
    const library = await G.WaffleDesignReader.readLibrary(readable,{signal,check});
    const candidates = library.defs.filter(def=>G.Waffle.geometries(def,doc.kind));
    if (candidates.length !== 1) throw Error(candidates.length ? "Open the library and drag a single component onto the canvas." :
      "The library has no component for this editor.");
    if (!isPlaceableDef(candidates[0], host.project())) throw Error(obsoleteMessage(candidates[0], host.project()));
    await L.forPart(host.project(),doc.kind,candidates[0]);
    check();
    return editPlan(()=>place(host,doc,point,candidates[0],library));
  }

  function destination(event,host,attachments,kinds) {
    if (kinds.every(kind => kind === "cam")) return {target:{kind:"workspace"}};
    const datasheets = G.WafflePrefs?.get("butter.datasheets") === true;
    if (datasheets && kinds.length === 1 && kinds[0] === "pdf" && event.target?.closest?.(".panel-datasheet"))
      return {target:{kind:"reader"},hit:null,datasheets};
    const {clientX,clientY} = event, doc = host.doc(), canvas = host.canvas();
    const hit = event.target === canvas && canvas && host.hit(canvas,clientX,clientY);
    if (!hit || hit.doc !== doc) {
      if (datasheets && kinds.length === 1 && kinds[0] === "pdf")
        return {target:{kind:"reader"},hit:null,datasheets};
      return {target:{kind:"workspace"}};
    }
    const editable = host.folderProject?.()?.canEdit?.(doc.id) !== false;
    if (kinds.every(kind=>kind === "library") && editable && ["pcb","schematic"].includes(doc.kind))
      return {target:{kind:doc.kind === "pcb" ? "board" : "sheet",point:hit.point},hit};
    if (kinds.length === 1 && editable) {
      const [kind] = kinds, item = hit.item;
      if (kind === "step" && doc.kind === "pcb" && item?.kind === "part" && Waffle.placedFootprint(host.defs(), item, doc))
        return {target:{kind:"part",id:item.id},hit};
      if (kind === "csv" && doc.kind === "schematic" && item?.widget?.type === "table")
        return {target:{kind:"table",id:item.id},hit};
      const notebook = attachments() && host.folderProject?.();
      if (doc.kind === "schematic" && (kind === "pdf" && (datasheets || notebook) || kind === "image" && notebook))
        return {target:{kind:"sheet",point:hit.point},hit,datasheets};
    }
    if (datasheets && kinds.length === 1 && kinds[0] === "pdf")
      return {target:{kind:"reader"},hit:null,datasheets};
    return {target:{kind:"workspace"},hit};
  }

  const opensNormally = file => {
    try {return ["design","library","cam"].includes(D.fileMetadata({name:file?.name},true).kind);} catch {return false;}
  };

  async function handle(event,host,attachments,{load,signal}={}) {
    if (!enabled() || !event.isTrusted || !event.files.length) return false;
    // Mixed fabrication drops (e.g. Gerbers + Excellon .txt or .zip) go straight to importFiles -> Gerber Viewer.
    const suffixOf = name => { const i = String(name || "").lastIndexOf("."); return i > 0 ? String(name).slice(i + 1).toLowerCase() : ""; };
    if (event.files.some(f => D.gerberExtensions?.has(suffixOf(f?.name)))
        && event.files.some(f => /\.(?:txt|zip)$/i.test(f?.name || ""))) return false;
    // A drop on an inactive split pane activates it first, so the drop scope below is that pane's.
    if (event.target !== host.canvas() && event.target?.tagName === "CANVAS" && event.target.closest?.("#editor-panes"))
      host.canvasAt?.(event.clientX,event.clientY,true);
    const doc = host.doc(), project = host.project(), revision = host.revision(), canvas=host.canvas();
    const live = () => host.doc() === doc && host.project() === project && host.revision() === revision && host.canvas() === canvas;
    let kinds, files = event.files;
    // A mixed offer keeps the usable files and reports the rest with the original count.
    const unsupported = files.filter(file=>{
      try {D.fileMetadata(file,!!load); return false;} catch (error) {return error.code === "unsupported_type";}
    });
    if (unsupported.length && unsupported.length < files.length) {
      files = files.filter(file=>!unsupported.includes(file));
      ui()?.summary({total:event.files.length,accepted:files.length,unsupported:unsupported.map(file=>file.name)});
    }
    try {kinds = files.map(file=>D.fileMetadata(file,!!load).kind);}
    catch (error) {
      if (error.code === "unsupported_type") {
        // Leave .txt to importFiles so Protel/CSV netlists can still be detected by header.
        if (files.some(file => /\.txt$/i.test(file?.name || ""))) return false;
        const message = D.unsupportedReason(files[0]?.name);
        if (ui()?.unsupported) ui().unsupported(files);
        else host.info(message);
        return true;
      }
      // An oversized design or library (a large .IntLib) still opens through the ordinary Open path.
      if (error.code === "resource_limit" && files.every(opensNormally)) return false;
      report(host,error);
      return true;
    }
    const {target,hit,datasheets} = destination(event,host,attachments,kinds);
    const route = D.routeFor(target,kinds);
    if (!route || load && (route === "open-design" || route === "open-cam")) return false;
    const media = async ({inputs}) => {
      const ui = await L.need("WaffleNotebookImageUI");
      return {apply:({signal,commit})=>ui.insert({host,file:files[0],point:hit.point,signal,approved:inputs[0],beforeCommit:commit})};
    };
    const openDatasheet = async args => {
      const service = await L.need("WaffleDatasheets"), {bytes,name} = args.inputs[0];
      return {apply:async({signal,commit})=>{
        const sameTarget = G.WaffleProjectSession.capture(host,{document:true});
        const ref = await service.referenceBytes({host,bytes:new Uint8Array(bytes),name,signal,current:live,beforeCommit:commit});
        if (ref?.id && sameTarget()) {
          const reader = await L.need("WaffleDatasheetReader");
          if (sameTarget()) await reader.show(ref.id, 1);
        }
        return ref;
      }};
    };
    const receiver = D.createReceiver({enabled,current:live,delegate:["open-design","open-cam","place-library"],load,handlers:{
      "open-design":()=>({apply:({signal,commit,check})=>host.openFiles(files,{drop:true,signal,beforeCommit:commit,current:check})}),
      "open-cam":()=>({apply:({signal,commit,check})=>host.openFiles(files,{drop:true,signal,beforeCommit:commit,current:check})}),
      "insert-pdf":async args=>datasheets ? openDatasheet(args) : media(args),
      "open-pdf":openDatasheet,
      "insert-image":media,
      "place-library":({signal,check})=>prepareLibrary(host,doc,hit.point,files[0],signal,check,load),
      "attach-model":({inputs,signal})=>prepareModel(host,hit,inputs[0],signal,!load && files[0]),
      "import-table":async ({inputs})=>{
        const data = G.WaffleDropData || await L.need("WaffleDropData");
        const item = hit.item, prepared = data.table(item,inputs[0].bytes);
        return editPlan(()=>host.edit(()=>{item.widget.state=prepared.state;},"Import CSV into table",[item],
          {documents:[doc.id],items:[item.id]}));
      }
    }});
    try {await receive(host,receiver,{files},target,{hit},signal);}
    catch (error) {report(host,error);}
    return true;
  }

  return Object.freeze({handle,offer,reference,type});
})();
