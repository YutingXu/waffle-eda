"use strict";
// Net colours on a schematic in the editor: a band of the colour under each wire of the net (canvas.js opts.wireColors).
// The colours and the switch are the Nets panel's (nets-panel.js). Which net a wire is on comes from the design worker.
globalThis.WaffleSheetColours = (() => {
  const C = globalThis.WaffleNavCommon, N = globalThis.WaffleNetsPanel;
  const sheets = new WeakMap();
  // The net of each wire on a sheet. A frame asks when the design moved on since the last answer, and shows that answer
  // until the next one comes.
  function wireNets(host, d) {
    const S = globalThis.WaffleProjectSession, project = host.project(), at = S.designMark(host), instanceId = C.paletteInstance(host, d.id);
    let sheet = sheets.get(d);
    if (!sheet || sheet.project !== project || sheet.instanceId !== instanceId) sheets.set(d, sheet = {project, instanceId, at:null, nets:new Map(), asked:false});
    if (sheet.asked || sheet.at && S.sameDesign(sheet.at, at) || host.drag?.()?.before) return sheet.nets;
    sheet.asked = true;
    Promise.resolve(N.ensureSchematicProject(host)).then(() => globalThis.WaffleLazy.need("WaffleDesignWorker"))
      .then(worker => worker.run(host, "schematic-wires", {docId:d.id, instanceId}))
      .then(({nets}) => {sheet.nets = nets; sheet.at = at;}, error => {
        // An edit during the request: the next frame asks again.
        if (error?.name === "AbortError") return;
        sheet.at = at;
        host.info(error.message || String(error));
      }).finally(() => {sheet.asked = false; host.invalidate();});
    return sheet.nets;
  }
  C?.ready(host => host.addRenderer(d => {
    const map = d.kind === "schematic" && N.shown(d);
    return map ? {wireColors:N.wireColors(wireNets(host, d), map)} : null;
  }));
  return {wireNets};
})();
