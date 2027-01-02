"use strict";
// On-demand module manifest for app/shell/loader-workers/folder-project-worker.js.
globalThis.WaffleFolderWorkerModules = (() => {
  function prepare(message, load) {
    const H = globalThis.WaffleKernelHost;
    const need = (ok, file) => { if (!ok) load(file); };
    if (message.op === "archiveSaved") {
      need(H.get("importSidecars"), "kernel/format2/import-sidecars.js");
      need(globalThis.WaffleFormat2Closure, "kernel/format2/format-2-closure.js");
      need(globalThis.WaffleZip, "shared/encoding-crypto/zip.js");
      need(H.get("projectArchive"), "shell/project-io-staging/project-archive.js");
    } else if (message.op === "probeRecords") {
      need(H.get("importSidecars"), "kernel/format2/import-sidecars.js");
    } else if (message.op === "closure" && message.full) {
      need(H.get("importSidecars"), "kernel/format2/import-sidecars.js");
      need(globalThis.WaffleFormat2Closure, "kernel/format2/format-2-closure.js");
    } else if (message.op === "convert") {
      need(H.get("translatorProvenance"), "packages/translator-worker/translator-provenance.js");
    }
  }
  return Object.freeze({prepare});
})();
