"use strict";
// One short-lived worker per active scan. The page can terminate it without waiting for a large
// file to parse. The editor page owns the index transaction.
(() => {
  importScripts("../../kernel/trace/kernel-host.js", "../../shared/encoding-crypto/base64.js", "../../shared/encoding-crypto/uuid-v7.js", "../../kernel/records/revision-record.js", "../../kernel/model/layers.js", "../../kernel/geometry/copper.js", "../../kernel/model/packed-board.js", "../../kernel/model/sch-semantics.js", "../../kernel/model/model.js", "./parts.js", "./component-families.js", "./library-pairing.js", "../../shared/encoding-crypto/sha256.js", "./library-store.js", "./library-panel.js", "../../shared/geometry-graphics/geometry.js", "../../shared/geometry-graphics/polygon-overlay.js", "../../kernel/geometry/resolved-geometry-curves.js", "../../kernel/geometry/board-shape-core.js", "../pcb-editing/board-shape.js",
    "../../shared/encoding-crypto/zip.js", "../../shared/parsers/sexpr.js", "../translator-worker/import-scrub.js", "../translator-worker/import-formats.js", "../../shared/parsers/kicad-records.js", "../import-export-kicad/kicad-copper.js", "../import-export-kicad/import-kicad.js", "../import-export-kicad/library-import-kicad.js", "./catalogue.js", "./library-sources.js");
  const pending = new Map();
  let next = 0;
  const ask = (type, ...args) => new Promise((resolve, reject) => {
    const request = ++next;
    pending.set(request, {resolve, reject});
    self.postMessage({type, request, args});
  });
  const loadAltium = () => {
    importScripts("../../shared/encoding-crypto/vendor/cfb.min.js", "../../shared/parsers/altium-records.js", "../../shared/parsers/altium-ids.js", "../import-export-altium/sch-import.js", "../drc/altium-rules.js", "../../kernel/geometry/pcb-pours.js", "../import-export-altium/pcb-import.js",
      "../../kernel/format2/source-file.js", "../import-export-altium/io.js", "../import-export-altium/library-import-altium.js");
  };
  const loadEagle = () => { importScripts("../import-export-eagle-easyeda/import-eagle.js"); };
  function providerOf(config) {
    if (!config) return null;
    if (config.kind === "zip") return WaffleLibrarySources.providers.archiveProvider(config.blobs);
    if (config.kind === "files") return WaffleLibrarySources.providers.fileList([], config.files);
    return {
      async list() { const {entries, rootPath} = await ask("list"); this.rootPath = rootPath; return entries; },
      readBatch: paths => ask("read", paths)
    };
  }
  function sendIndexFiles(files, paths) {
    const limit = 192;
    const batch = [];
    let count = 0;
    for (const path of paths) {
      const {rows = [], ...stamp} = files[path];
      for (let start = 0; start < Math.max(rows.length, 1); start += limit - 1) {
        const part = rows.slice(start, start + limit - 1), weight = part.length + 1;
        if (count + weight > limit) {
          self.postMessage({type: "indexFiles", files: batch});
          batch.length = 0;
          count = 0;
        }
        batch.push([path, start === 0 ? stamp : null, part]);
        count += weight;
      }
    }
    if (batch.length) self.postMessage({type: "indexFiles", files: batch});
  }
  const cache = {
    get: (_, generation) => ask("index", generation),
    async set(_, index, _old, changed, removed) {
      const {files, ...metadata} = index;
      sendIndexFiles(files, changed);
      Object.assign(index, await ask("commit", metadata, removed));
      return !index.sessionGeneration;
    }
  };
  function send(type, library, stats = null, reuse = false, cachedOK) {
    // Clone the large snapshot in bounded slices so the receiving page can service input
    // in between. Compact typed arrays move by transfer, with no second copy.
    if (library) {
      const {defs, search, ...metadata} = library;
      const {rows, order, inverse, postings, columns, numeric, ...header} = search;
      self.postMessage({type: "snapshot", library: metadata, search: {...header, order, inverse, postings, columns, numeric}},
        [order.buffer, inverse.buffer, postings.buffer, columns.buffer, ...Object.values(numeric).map(a => a.buffer)]);
      for (let at = 0; at < defs.length; at += 192) {
        self.postMessage({type: "rows", defs: defs.slice(at, at + 192), rows: rows.slice(at, at + 192)});
      }
    }
    self.postMessage({type, hasLibrary: !!library, stats, reuse, cachedOK});
  }
  self.onmessage = async ({data: m}) => {
    if (m.type === "reply") {
      const job = pending.get(m.request);
      pending.delete(m.request);
      if (!job) return;
      if (m.error) job.reject(Error(m.error)); else job.resolve(m.value);
    } else if (m.type === "scan") {
      try {
        const r = await WaffleLibrarySources.refresh(m.folder, providerOf(m.provider), {worker: true, loadAltium, loadEagle, reuse: m.reuse, index: m.index, cache,
          progress: value => self.postMessage({type: "progress", value}), partial: lib => send("partial", lib)});
        send("done", r.library, r.stats, r.reuse, r.cachedOK);
      } catch (e) {
        self.postMessage({type: "error", message: e?.message || String(e)});
      }
    }
  };
})();
