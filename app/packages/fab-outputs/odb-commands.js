"use strict";

// Both hosts publish the resolved document through their isolated manufacturing translator.
(() => {
  const G=globalThis;
  async function output(args,ctx) {
    const {project,mode,source}=ctx;
    if (args.board!==undefined&&args.panel!==undefined) throw Error("Choose a PCB or a panel, rather than both.");
    if (args.date!==undefined&&!Number.isFinite(new Date(args.date).getTime())) throw Error("Choose a valid ODB++ creation date.");
    const host=source==="editor" ? G.WaffleNavHost : null;
    const documents=host?.documentRefs?.()||project.documents;
    const panel=args.panel!==undefined, ref=panel?args.panel:args.board;
    const target=ref===undefined?documents.find(d=>d.kind==="pcb"):G.Waffle.findDocument({documents},ref,panel?"panel":"pcb");
    if (!target) throw Error("Choose a PCB or panel in this project.");
    const result={format:"ODB++ Design 8.1",target:target.name,units:args.units??"mm"};
    const options={date:args.date,origin:args.origin,units:args.units,variant:args.variant,[panel?"panelId":"documentId"]:target.id,
      omitUnconnectedMidLayerPads:args.omitUnconnectedMidLayerPads,odbEnabled:true};
    if (mode!=="write") return {result};
    if (source==="mcp")
      return {result:{...result,publication:{options,maxBytes:G.WaffleButter.fileByteLimit}}};
    const worker=await G.WaffleLazy.need("WaffleTranslatorClient");
    const folder=host?.folderProject?.();
    const check=()=>{
      if (!ctx.isCurrent()) throw Object.assign(Error("The project changed before ODB++ output started."),{code:"stale_source"});
    };
    check();
    await folder?.ensureDocument(target.id,{purpose:"ODB++ fabrication"});
    check();
    const r=await worker.export("odb",host.project(),options), file=r.files[0];
    check();
    return {result:{...result,...r.details,report:r.report},file:{name:file.name,data:new Uint8Array(file.bytes),binary:true}};
  }
  G.WaffleButter.register("odb",{export:output});
})();
