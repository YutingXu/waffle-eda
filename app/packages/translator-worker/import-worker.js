"use strict";

// The static Web worker and the embedded desktop worker use the same message handler.
// Every script name below comes from the packaged build. Selected files are always data.
(() => {
  const loaded = new Set();
  function scripts(names) {
    for (const name of names) {
      if (loaded.has(name)) continue;
      if (globalThis.WaffleEmbeddedTranslatorScripts) {
        const script = globalThis.WaffleEmbeddedTranslatorScripts[name];
        if (typeof script !== "function") throw Error("Missing translator module " + name + ".");
        script();
      } else importScripts("../../" + name);
      loaded.add(name);
    }
  }
  // Native format modules can demand other packaged scripts from inside a blob worker.
  if (globalThis.WaffleEmbeddedTranslatorScripts) globalThis.importScripts = (...names) => scripts(names.map(name => name.replace(/^(?:\.\.\/)+/, "")));

  function modules(roots) {
    for (const root of roots) {
      const names = WaffleTranslatorWorkerModules[root];
      if (!names) throw Error("Missing translator dependency " + root + ".");
      scripts(names);
    }
  }
  try {
    scripts(["translator-table.js", "shell/project-io-staging/translator-registry.js", "translator-worker-modules.js", "packages/translator-worker/translators.js"]);
  } catch (error) {
    self.postMessage({type: "unavailable", message: error.message});
    return;
  }
  globalThis.WaffleLoadTranslator = (row, direction, adapterScript) => {
    modules(row.modules[direction]);
    scripts(["packages/translator-worker/translator-provenance.js", adapterScript]);
  };

  // Transfer the known binary payloads instead of walking the entire design looking for
  // buffers. Raw selected files can be returned as provenance without making another copy.
  function transfers(value) {
    const buffers = new Set();
    function take(bytes) {
      if (ArrayBuffer.isView(bytes) && bytes.buffer instanceof ArrayBuffer) buffers.add(bytes.buffer);
    }
    take(value?.bytes);
    for (const file of [...value?.files || [], ...value?.archives || []]) take(file.bytes ?? file.data);
    for (const file of value?.provenance?.files || []) take(file.bytes);
    for (const part of value?.provenance?.mechanical?.mesh?.parts || []) {
      take(part.positions); take(part.indices); take(part.normals);
    }
    return [...buffers];
  }
  const answer = (id, value) => self.postMessage({type: "result", id, value}, transfers(value));
  function inputBytes(buffer) {
    const view = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) :
      buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : null;
    if (!view || view.byteLength > WaffleTranslators.limits.fileBytes) throw Error("Invalid translator input or file size.");
    return view;
  }
  const exportSessions = new Map();
  // The kernel keeps derived views (Waffle.gate) only under a change journal. An export reads one model that
  // does not change while it runs: each export holds it as one journal version.
  let exporting = null, exports = 0;
  if (!globalThis.WaffleUndoStore) globalThis.WaffleUndoStore = Object.freeze({root: () => exporting, libraryVersion: () => exports, unrecorded: () => false});
  function journalled(model, run, same = false) {
    exporting = model; if (!same) exports++;
    try { return run(); } finally { exporting = null; }
  }
  function exportRequest(data) {
    const options = data.options || {};
    if (data.session == null) return journalled(data.model, () => WaffleTranslators.export(data.translator,data.model,options));
    if (!Number.isSafeInteger(data.session) || !Number.isSafeInteger(data.snapshot))
      throw Error("Invalid output job snapshot.");
    let scope = exportSessions.get(data.session);
    if (!scope && data.model) {
      exportSessions.set(data.session,scope = {models:new Map(),export:WaffleTranslators.exportSession()});
    }
    if (!scope) throw Error("The output job has closed.");
    if (data.model) scope.models.set(data.snapshot,{model:data.model,provenance:data.provenance});
    const snapshot = scope.models.get(data.snapshot);
    if (!snapshot) throw Error("The output job snapshot is unavailable.");
    return journalled(snapshot.model, () => scope.export(data.translator,snapshot.model,{...options,provenance:snapshot.provenance}));
  }
  // A release's own worker (WaffleJobHost): the open design comes in parts, then each request is a work on it.
  // It loads the scripts that the page has, so that a check here is the page's check.
  // Its design stays as it is between requests, so they share one journal version, but for the revision record.
  let release = null, record = null;
  const report = (id, error) => self.postMessage({type: "error", id, message: String(error?.message || error)});
  function releaseMessage({type, id, part, work, job}) {
    try {
      if (type === "init") {
        if (part.files) { const have = new Set(part.files); scripts(WaffleTranslatorWorkerModules.release.filter(name => have.has(name))); release = WaffleReleaseJobs; }
        release.take(part);
        self.postMessage({type: "more", id});
        return;
      }
      if (work === "release.freeze") modules(["revision-store"]);
      const before = record;
      record = JSON.stringify(job.revision) || "none";
      const value = journalled(release.project(), () => release.compute(work, job, value => self.postMessage({type: "progress", id, value})), before === record);
      answer(id, value);
    } catch (error) { report(id, error); }
  }
  self.onmessage = ({data}) => {
    if (data?.type === "init" || data?.type === "solve") { releaseMessage(data); return; }
    if (data?.operation === "close-export-session") {
      exportSessions.delete(data.session);
      return;
    }
    const id = data?.id;
    try {
      if (!data || !Number.isSafeInteger(id)) throw Error("Invalid translation request.");
      const progress = message => self.postMessage({type: "progress", id, ...message});
      let value;
      if (data.operation === "detect") {
        value = WaffleTranslators.detect(data.name, inputBytes(data.buffer));
      } else if (data.operation === "translate-import" || data.operation === "foreign-set") {
        if (!Array.isArray(data.files) || data.files.length > WaffleTranslators.limits.files) throw Error("Invalid translator input file list.");
        const files = data.files.map(file => ({name: file.name, ...(file.path ? {path: file.path} : {}), bytes: inputBytes(file.buffer)}));
        if (data.operation === "translate-import") value = WaffleTranslators.import(files, {...data.options, progress});
        else { modules(["import-formats"]); value = WaffleImportFormats.readSet(files, {progress}); }
      } else if (data.operation === "translate-export") {
        const isLibExport = (data.translator === "altium" && ["schlib", "pcblib", "libraries"].includes(data.options?.scope)) ||
          (data.translator === "kicad" && ["kicad-sym", "kicad-mod", "symlib", "modlib", "libraries"].includes(data.options?.scope));
        if (data.options?.pageMode === "frames" && ["kicad","altium"].includes(data.translator) && !isLibExport) modules(["frame-conversion"]);
        if (["kicad", "altium"].includes(data.translator) && !isLibExport) {
          modules(["notebook-output"]);
          modules(globalThis.WaffleNotebookOutput.foreign(data.model, data.options));
        }
        value = exportRequest(data);
      } else if (data.operation === "inspect-manifest" || data.operation === "source-digest") {
        modules(["altium-io"]);
        const bytes = inputBytes(data.buffer), sha256 = WaffleSourceFile.sha256(bytes);
        value = {sha256, size: bytes.byteLength};
        if (data.operation === "inspect-manifest") value.manifest = WaffleIO.read(data.name, bytes).manifest;
      } else if (data.operation === "source-copy") {
        modules(data.project ? ["source-copy", "polygon-pour"] : ["source-copy"]);
        value = WaffleSourceCopy.prepare(data.doc, data.library, inputBytes(data.buffer), data.project ? {project: data.project} : {});
      } else if (data.operation == null) {
        modules(["altium-io"]);
        value = WaffleIO.read(data.name, inputBytes(data.buffer));
      } else throw Error("Unknown translator operation.");
      answer(id, value);
    } catch (error) {
      const code = error?.code;
      self.postMessage({type: "parse-error", id, ...(typeof code === "string" && {code}),
        message: String(error?.message || "The file could not be translated.").slice(0, 4096)});
    }
  };
  self.postMessage({type: "ready"});
})();
