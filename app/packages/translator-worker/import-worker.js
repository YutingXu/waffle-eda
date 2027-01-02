"use strict";

// The worker of the page's translations and releases, and of extensions' engine calls (WaffleJobHost), as a file and embedded for the desktop.
// Every script name below comes from the packaged build. Selected files are always data.
(() => {
  const loaded = new Set();
  // The editor's Single "\" negation preference, sent with each request: it letters text on a board. The module that
  // reads it is told when it is loaded, and again with each request.
  let negation;
  const letterText = () => globalThis.WaffleSchAppearance?.singleNegation(negation, true);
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
    letterText();
  }
  // Native format modules can demand other packaged scripts from inside a blob worker.
  if (globalThis.WaffleEmbeddedTranslatorScripts) globalThis.importScripts = (...names) => scripts(names.map(name => name.replace(/^(?:\.\.\/)+/, "")));

  function modules(roots) {
    for (const root of roots) {
      const names = WaffleTranslatorWorkerModules[root];
      if (!names) throw Error("Missing translator dependency " + root + ".");
      scripts(names);
    }
    apply();
  }
  // The settings that the page's browser keeps for its user (import-worker-client.js userSettings), given to the modules that
  // read them, also to those that an exporter loads later.
  let settings = null, signed;
  function apply() {
    globalThis.WaffleLayers?.signed.take(signed);
    if (!settings) return;
    globalThis.WaffleFabProfiles?.readFrom(settings.profiles);
    if (globalThis.WaffleSchAppearance) for (const [name, value] of Object.entries(settings.text)) WaffleSchAppearance[name](value);
  }
  scripts(["translator-table.js", "packages/translator-worker/translator-registry.js", "translator-worker-modules.js", "packages/translator-worker/translators.js"]);
  globalThis.WaffleLoadTranslator = (row, direction, adapterScript) => {
    modules(row.modules[direction]);
    scripts(["packages/translator-worker/translator-provenance.js", adapterScript]);
  };
  // What an exporter needs for one of its options alone (translator-manufacturing.js).
  globalThis.WaffleLoadExportModules = modules;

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
    for (const part of [...value?.provenance?.mechanical?.mesh?.parts || [], ...value?.parts || []]) {
      take(part.positions); take(part.indices); take(part.normals);
    }
    return [...buffers];
  }
  // An answer of the Assembly tab's worker is {value} or {refused}.
  const answer = (id, value) => self.postMessage({type: "result", id, value}, transfers(value?.value ?? value));
  function inputBytes(buffer) {
    const view = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) :
      buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : null;
    if (!view || view.byteLength > WaffleTranslators.limits.fileBytes) throw Error("Invalid translator input or file size.");
    return view;
  }
  // The kernel keeps derived views (Waffle.gate) only under a change journal. An export reads one model that
  // does not change while it runs: each export holds it as one journal version.
  let exporting = null, exports = 0;
  scripts(["kernel/trace/kernel-host.js", "kernel/journal/fixed-journal.js"]);
  WaffleFixedJournal({root: () => exporting, libraryVersion: () => exports, unrecorded: () => false});
  function journalled(model, run, same = false) {
    exporting = model; if (!same) exports++;
    try { return run(); } finally { exporting = null; }
  }
  // The worker of a release, or of extensions' engine calls: the open design comes in parts, then each request is a work on it.
  // It loads the scripts that the page has, so that a check here is the page's check.
  // Its design stays as it is between requests, so they share one journal version, but for the revision record.
  const pageScripts = files => { const have = new Set(files); scripts(WaffleTranslatorWorkerModules.design.filter(name => have.has(name))); };
  function take(part) {
    if (part.files) { pageScripts(part.files); settings = part.settings; apply(); exports++; }
    WaffleDesignCopy.take(part);
  }
  function releaseWork(work, job, progress) {
    if (work === "release.freeze") modules(["revision-store"]);
    return journalled(WaffleDesignCopy.project(), () => WaffleReleaseJobs.compute(work, job, progress), WaffleReleaseJobs.sameRecord(job.revision));
  }
  // An engine call of an extension on the same copy. files: the scripts that the page has now, which may be more than then.
  let defs = null, defsOf = null;
  function apiCall(method, {files, ...input}, progress) {
    pageScripts(files);
    const project = WaffleDesignCopy.project();
    if (defsOf !== project) { defs = WaffleAPICalls.defsOf(project); defsOf = project; }
    return journalled(project, () => WaffleAPICalls.compute(method, input, {project, defs}, progress), true);
  }
  // The agent's draft (packages/ai-assistant/agent-draft.js): the MCP server's own dispatcher on this copy.
  function agentWork(job, progress) { modules(["agent-draft"]); return globalThis.WaffleDraftTools.work(job, WaffleDesignCopy.project, progress); }
  // The worker of the Assembly tab holds the boards of a product (assembly-jobs.js). They are several designs, and only
  // read, so none of them is the journal's.
  function takeAssembly(part) { modules(["assembly-jobs"]); settings = part.settings; apply(); WaffleAssemblyJobs.take(part); }
  function assemblyWork(work, job, progress) {
    modules(WaffleAssemblyJobs.needs(work, job));
    return WaffleAssemblyJobs.compute(work, job, progress);
  }
  let engineTried = false;
  function ensureEngine(variant) {
    if (engineTried || globalThis.WaffleEngine || globalThis.WaffleEmbeddedTranslatorScripts || typeof importScripts !== "function") return;
    if (variant !== "mvp" && variant !== "simd128") return;
    engineTried = true;
    try {
      importScripts("../../engine-core.js", "../../engine-" + variant + ".js");
      globalThis.WaffleEngine?.activate?.(variant);
    } catch { /* silent: probe (optional Wasm engine unavailable; JS fallback gives identical results) */ }
  }
  function translate(data, progress) {
    if (data.operation === "translate-import" || data.operation === "foreign-set" || data.operation === "source-copy") ensureEngine(data.variant);
    negation = data.negation; letterText();
    if (data.operation === "detect") return WaffleTranslators.detect(data.name, inputBytes(data.buffer));
    if (data.operation === "translate-import" || data.operation === "foreign-set") {
      if (!Array.isArray(data.files) || data.files.length > WaffleTranslators.limits.files) throw Error("Invalid translator input file list.");
      const files = data.files.map(file => ({name: file.name, ...(file.path ? {path: file.path} : {}), bytes: inputBytes(file.buffer)}));
      if (data.operation === "translate-import") return WaffleTranslators.import(files, {...data.options, progress});
      modules(["import-formats"]);
      return WaffleImportFormats.readSet(files, {progress});
    }
    if (data.operation === "translate-export") {
      settings = data.settings; apply();
      if (data.models) {
        modules(["part-models"]);
        WafflePartModels.keep(data.models); WafflePartModels.fill(data.model); WafflePartModels.clear();
      }
      const isLibExport = (data.translator === "altium" && ["schlib", "pcblib", "libraries"].includes(data.options?.scope)) ||
        (data.translator === "kicad" && ["kicad-sym", "kicad-mod", "symlib", "modlib", "libraries"].includes(data.options?.scope));
      if (data.options?.pageMode === "frames" && ["kicad","altium"].includes(data.translator) && !isLibExport) modules(["frame-conversion"]);
      if (["kicad", "altium"].includes(data.translator) && !isLibExport) {
        modules(["notebook-output"]);
        modules(globalThis.WaffleNotebookOutput.foreign(data.model, data.options));
      }
      return journalled(data.model, () => WaffleTranslators.export(data.translator, data.model, data.options || {}));
    }
    if (data.operation === "inspect-manifest" || data.operation === "source-digest") {
      modules(["altium-io"]);
      const bytes = inputBytes(data.buffer), sha256 = WaffleSourceFile.sha256(bytes);
      return {sha256, size: bytes.byteLength, ...(data.operation === "inspect-manifest" && {manifest: WaffleAltiumIO.read(data.name, bytes).manifest})};
    }
    if (data.operation === "source-copy") {
      // The text of an added footprint is laid out where its justification puts it.
      modules(["source-copy", "pcb-text", ...(data.project ? ["polygon-pour"] : [])]);
      return WaffleSourceCopy.prepare(data.doc, data.library, inputBytes(data.buffer), data.project ? {project: data.project} : {});
    }
    if (data.operation !== "read") throw Error("Unknown translator operation.");
    modules(["altium-io"]);
    return WaffleAltiumIO.read(data.name, inputBytes(data.buffer));
  }
  self.onmessage = async ({data: {type, id, part, work, job, ...data}}) => {
    try {
      signed = data.signed; apply();
      if (type === "init") { if (part.assembly) takeAssembly(part); else take(part); self.postMessage({type: "more", id}); return; }
      const progress = value => self.postMessage({type: "progress", id, value});
      answer(id, work === "translate" ? translate(job, progress) : work === "agent.draft" ? await agentWork(job, progress) : work.startsWith("api.") ? apiCall(work.slice(4), job, progress) :
        work.startsWith("assembly.") ? assemblyWork(work, job, progress) : releaseWork(work, job, progress));
    } catch (error) {
      const {code, refused, reason, help} = error || {};
      self.postMessage({type: refused ? "refused" : "error", id, ...(typeof code === "string" && {code}), ...(refused && help && {help}),
        message: String(refused && reason || error?.message || error || "The file could not be translated.").slice(0, 4096)});
    }
  };
  self.postMessage({type: "ready"});
})();
