"use strict";
// Trusted host-side bridge, loaded for notebook contributions only. Workers receive
// data messages through their owner-bound channel and never receive these capabilities.
globalThis.WaffleExtensionNotebookHost = {create({
  activate, paletteAvailable, paletteDeclared, notebookModule, commandPool, attached, info,
  packageOf, bundleDigest, timeoutOf, hostsOf, pools, pool, start, stop, flush, request, sizeOf
}) {
  async function invokeContribution(e, command, event, protocol = "invoke", permission = "ui:command", signal) {
    const current = () => !signal?.aborted && paletteAvailable(e, false) && e.perms[permission] === true;
    if (!current()) throw Error("This extension is unavailable.");
    await activate(e.id, "onCommand:" + command);
    if (!current()) throw Error("This extension is unavailable.");
    const owner = commandPool(e.id);
    const budget = protocol === "widgetInvoke" ? Math.min(timeoutOf(e), WaffleExtensionWidgetDeclarations.limits.timeout) : timeoutOf(e);
    const result = await request(owner, {t: protocol, ext: e.id, command, args: [event]}, budget, e.id);
    if (!current()) throw Error("This extension is unavailable.");
    return result;
  }
  let searchSeq = 0;
  function cancelSearches(e) {
    for (const p of pools.values()) if (p.search && p.owner === e.id) p.search.cancel();
  }
  async function paletteSearch(e, provider, query, signal, emit) {
    if (!paletteAvailable(e, true) || signal?.aborted || [...pools.values()].filter(p => p.search && !p.cancelled).length >= 8) return;
    const hosts = provider.hosts.filter(h => hostsOf(e).includes(h));
    const p = pool("search:" + (++searchSeq), {network: hosts}, e.id);
    let stopped = false, emitted = 0;
    const cancel = () => {
      if (stopped) return;
      stopped = true; p.cancelled = true;
      if (p.worker) {
        p.post({t: "cancelSearch"}); flush(p);
        // Cancellation is observable by the provider, and its worker is reclaimed even if it ignores it.
        for (const n of p.nets.values()) n.ctrl?.abort();
        setTimeout(() => stop(p, "Search cancelled.", "cancelled"), 0);
      }
    };
    p.search = {pool: p, hosts, rate: {at: 0, calls: 0, logs: 0}, cancel, emit(rows) {
      if (!stopped && paletteAvailable(e, true) && ++emitted <= 8 && Array.isArray(rows) && rows.length <= 24 && sizeOf(rows) <= 192000) emit(rows);
    }};
    signal?.addEventListener?.("abort", cancel, {once: true});
    try {
      const files = await packageOf(e);
      if (stopped || !paletteAvailable(e, true)) return;
      await start(p);
      if (stopped || !paletteAvailable(e, true)) return;
      await request(p, {t: "search", source: files[provider.module], data: provider.data ? files[provider.data] : undefined, query}, 2000, e.id);
    } finally {
      signal?.removeEventListener?.("abort", cancel);
      stop(p, "Search finished."); pools.delete(p.key);
    }
  }

  // Notebook declarations can be parked in an installed or project package. They
  // gain no live capability until the package and permission agree.
  const admitted = new WeakMap(), checkedMath = new WeakMap();
  function bindPalette(P) {
    P?.attach({available:paletteAvailable,invoke:(r,command,event,signal)=>invokeContribution(r,command,event,"paletteInvoke","ui:command",signal),search:paletteSearch,info});
  }
  async function checkNotebook(manifest,files,record) {
    const c=manifest.contributes;
    const fail=message=>{throw Error(message);};
    if (paletteDeclared(c)) {
      const D=await notebookModule("WaffleExtensionPaletteDeclarations","extension-palette-declarations");
      D.validate(manifest,files,fail);
    }
    if (c.widgets!==undefined) {
      const W=await notebookModule("WaffleExtensionWidgetDeclarations","extension-widget-declarations");
      W.validate(manifest);
    }
    if (record && c.mathFunctions?.length) {
      if (checkedMath.get(manifest)===record.hash) return;
      const P=await notebookModule("WaffleExtensionPalette","extension-palette");
      await P.validateMathPackage(record);
      checkedMath.set(manifest,record.hash);
    }
  }
  function admitNotebook(e) {
    if (!paletteAvailable(e,false)) return;
    const prior=admitted.get(e);
    if (prior) return prior.job;
    const admission={ready:false};
    const job=(async()=>{
      const files=await packageOf(e);
      if (!files || !paletteAvailable(e,false)) return;
      if (e.manifest.contributes.mathFunctions?.length && !e.hash) e.hash=bundleDigest(e.manifest,files);
      await checkNotebook(e.manifest,files,e);
      if (!paletteAvailable(e,false) || !attached()) return;
      const c=e.manifest.contributes;
      const P=paletteDeclared(c) ? await notebookModule("WaffleExtensionPalette","extension-palette") : null;
      if (!paletteAvailable(e,false) || !attached()) return;
      bindPalette(P);
      admission.ready=true;
      P?.add(e);
      if (c.widgets?.length) globalThis.WaffleExtensionWidgetDeclarations.install(e,{
        current:(r,permission)=>paletteAvailable(r,false) && r.perms[permission]===true,
        invoke:(r,command,data,protocol)=>invokeContribution(r,command,data,protocol,"ui:widgets")
      });
    })();
    admission.job=job; admitted.set(e,admission);
    return job;
  }
  function remove(e,stopOwner=false) {
    if (stopOwner) {
      const owner=pools.get("ext:"+e.id);
      if (owner?.worker) stop(owner,"Notebook turned off.","cancelled");
    }
    admitted.delete(e); checkedMath.delete(e.manifest);
    cancelSearches(e);
    globalThis.WaffleExtensionPalette?.remove(e);
    globalThis.WaffleExtensionWidgetDeclarations?.remove(e.id);
  }
  function permissionChanged(e,permission,network) {
    if (permission === "ui:widgets" || permission === "read:project") {
      globalThis.WafflePalette?.invalidateProvider?.("sheet-widgets");
      globalThis.WaffleSheetWidgetRuntime?.invalidate?.();
    }
    if (network || permission === "ui:command") {
      cancelSearches(e);
      globalThis.WaffleExtensionPalette?.invalidate(e);
    }
  }
  bindPalette(globalThis.WaffleExtensionPalette);
  return {admit:admitNotebook, check:checkNotebook, isReady:e=>admitted.get(e)?.ready === true,
    connect:()=>bindPalette(globalThis.WaffleExtensionPalette), remove, permissionChanged};
}};
