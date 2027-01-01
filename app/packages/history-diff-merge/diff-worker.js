"use strict";
// Web Worker for WaffleDiff.compareAsync on large designs (diff.js starts it beside itself).
// It loads the DOM-free model, the schematic connectivity compiler and the engine, compares the
// two posted projects and posts back the change set. It never touches the page.
// Message in: {before, after, opts}. Messages out: {progress: true} heartbeats, then {result} or {error}.
globalThis.WaffleDiffWorker = (() => {
  let loaded = false;
  function load(drc) {
    if (!loaded) { importScripts("../../kernel/trace/kernel-host.js", "../../shared/encoding-crypto/base64.js", "../../shared/geometry-graphics/geometry.js", "../../shared/geometry-graphics/polygon-overlay.js", "../../shared/encoding-crypto/uuid-v7.js", "../../kernel/records/revision-record.js", "../../kernel/model/layers.js", "../../kernel/geometry/copper.js", "../../kernel/model/packed-board.js", "../../kernel/model/sch-semantics.js", "../../kernel/model/model.js", "../schematic-authoring/sch-objects.js", "../schematic-authoring/sch-harness.js", "../../kernel/model/hierarchy.js", "../schematic-authoring/multichannel.js", "../library/component-match.js", "../../kernel/geometry/resolved-land.js", "../../kernel/geometry/resolved-geometry-curves.js", "../../kernel/geometry/board-shape-core.js", "../../kernel/findings/findings.js", "../../kernel/findings/waivers.js", "../insights/net-intent.js", "../../kernel/model/signals.js", "./diff.js"); loaded = true; }
    if (drc && !globalThis.WaffleDRCPours) {
      importScripts("../query/design-query-worker-modules.js");
      importScripts(...globalThis.WaffleDesignQueryWorkerModules.map(([, file]) => file),
        "../../kernel/model/net-ties.js", "../pcb-stackup/stackup-materials.js", "../pcb-stackup/stackup.js", "../pcb-stackup/viastack.js", "../pcb-editing/rooms.js",
        "../drc/altium-rules.js", "../pcb-editing/pcb-appearance.js", "../../kernel/geometry/land-contours.js", "../pcb-editing/pcb-draw.js", "../../shared/geometry-graphics/stroke-font.js", "../../shared/geometry-graphics/vectorize.js", "../pcb-editing/pcb-text.js", "../pcb-editing/pcb-text-rich.js", "../schematic-authoring/sch-appearance.js", "../pcb-editing/component-classes.js", "../drc/rules.js", "../../kernel/geometry/pcb-pours.js", "../../kernel/model/spatial.js", "../../kernel/geometry/geometry-material.js", "../drc/drc-pours.js", "../../kernel/records/project-rules.js");
    }
  }
  // Boards with polygons or stored pours need rules, pour engine and connectivity so pour signatures
  // match the main app and pour-induced opens are reported in the worker too.
  function loadCopper(...projects) {
    if (globalThis.WaffleConnectivity && globalThis.WafflePolygonPour) return;
    if (!projects.some(p => p?.documents?.some(d => d.kind === "pcb" && (d.pcbDrawing?.pours?.length || d.items?.some(i => i.kind === "polygon"))))) return;
    load(true);
    loadStacks(...projects);
    if (!globalThis.WaffleProjectSession) importScripts("../../kernel/runtime/project-session.js");
    if (!globalThis.WaffleRuleScopeDemand) importScripts("../../kernel/records/rule-scope-demand.js");
    if (!globalThis.WafflePolygonPour) importScripts("../pcb-pours/polygon-pour.js");
    if (!globalThis.WaffleConnectivity) importScripts("../connectivity/connectivity.js");
  }
  // The rule check of a board with several stacks needs their readers.
  function loadStacks(...projects) {
    if (!globalThis.WaffleRigidFlex && projects.some(p => p?.documents?.some(d => WaffleLayers.splitStack(d))))
      importScripts("../pcb-stackup/stackup-materials.js", "../pcb-stackup/stackup.js", "../pcb-stackup/viastack.js", "../../kernel/geometry/mask-openings.js", "../pcb-stackup/rigid-flex.js");
  }
  function strip(result) {
    // `matching` is a non-enumerable Map bundle; structured clone drops it anyway.
    return {summary: result.summary, changes: result.changes, byObject: result.byObject, byNet: result.byNet, stats: result.stats, routing: result.routing, components: result.components};
  }
  // WaffleDiff.compare, step by step, with a heartbeat ({progress: true}) at most once a second: diff.js
  // stops a worker that stays silent for its watchdog time, so a long comparison (a large board with
  // drc: true) says it is still working instead of being killed and redone in main-thread slices.
  const BEAT_MS = 1000;
  function compare(before, after, opts) {
    let beat = Date.now();
    const run = steps => {
      let s;
      do {
        s = steps.next();
        const t = Date.now();
        if (t - beat >= BEAT_MS) { beat = t; self.postMessage({progress: true}); }
      } while (!s.done);
      return s.value;
    };
    if (opts.validate !== false) {
      const A = globalThis.Waffle;
      if (A?.validationSteps) { run(A.validationSteps(before)); run(A.validationSteps(after)); }
      else if (A?.validate) { A.validate(before); A.validate(after); }
    }
    return run(WaffleDiff.compareSteps(before, after, {...opts, validate: false}));
  }
  if (typeof self !== "undefined" && typeof importScripts === "function") {
    self.onmessage = async e => {
      try {
        // {warm}: load the scripts now, while the page paints; the comparison follows.
        if (e.data?.warm) { load(!!e.data.drc); return; }
        if (e.data?.gitGraph) {
          if (!globalThis.WaffleCommitGraph) importScripts("../../shell/ui/commit-graph.js");
          self.postMessage({result: WaffleCommitGraph.revisionPage(e.data.gitGraph)});
          return;
        }
        if (e.data?.folder) {
          load(false);
          if (!globalThis.WaffleSHA256) importScripts("../../shared/encoding-crypto/sha256.js");
          if (!globalThis.WaffleFormat2Git) importScripts("../../shared/encoding-crypto/order-keys.js", "../../kernel/format2/source-file.js", "../../kernel/format2/format-2-codec.js", "../../kernel/format2/format-2-units.js", "../../kernel/format2/format-2-values.js",
            "../../kernel/format2/format-2-model.js", "../../kernel/format2/import-sidecars.js", "../../kernel/format2/format-2-closure.js", "../../shared/encoding-crypto/zip.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js",
            "../../kernel/format2/format-2-models.js", "../../shell/project-io-staging/folder-project-engine.js", "./project-history-summary.js", "./format-2-git.js");
          self.postMessage({result: await globalThis.WaffleFormat2Git.run(e.data.folder)});
          return;
        }
        if (e.data?.history && (e.data.sources || e.data.project)) {
          load(false);
          if (!globalThis.WaffleSHA256) importScripts("../../shared/encoding-crypto/sha256.js");
          if (!globalThis.WaffleHistorySummary) importScripts("./project-history-summary.js");
          if (!globalThis.WaffleHistorySource) importScripts("../../shared/encoding-crypto/vendor/cfb.min.js", "../library/parts.js", "../../shared/parsers/altium-ids.js", "../../kernel/format2/source-file.js",
            "../../kernel/model/spatial.js", "../../kernel/geometry/geometry-material.js", "../import-export-altium/sch-import.js", "../../kernel/records/design-query-record.js", "../drc/altium-rules.js", "../../kernel/geometry/pcb-pours.js", "../../shared/pdf-fonts/truetype.js", "../../shared/pdf-fonts/pdf-fonts.js", "../../shared/parsers/altium-typefaces.js", "../import-export-altium/pcb-import.js", "../translator-worker/import-scrub.js", "../import-export-altium/io.js", "../pcb-editing/board-shape.js", "../translator-worker/board-shape-sources.js", "../../shared/encoding-crypto/zip.js", "../../shared/parsers/sexpr.js", "../translator-worker/import-formats.js",
            "../../shared/parsers/kicad-records.js", "../import-export-kicad/kicad-copper.js", "../import-export-kicad/import-kicad.js", "../pcb-editing/pcb-appearance.js", "../../kernel/model/net-ties.js", "../../kernel/geometry/land-contours.js", "../pcb-editing/pcb-draw.js", "../pcb-editing/component-classes.js", "../drc/rules.js", "../../kernel/records/project-rules.js", "../pcb-editing/pcb-text-rich.js", "../translator-worker/import-link.js", "../translator-worker/import-worker-client.js", "../import-export-altium/library-import-altium.js", "./project-history-source.js");
          if (e.data.project) { self.postMessage({result: WaffleHistorySource.project(e.data.project)}); return; }
          const result = WaffleHistorySummary.fromProjects(WaffleHistorySource.project(e.data.before),
            WaffleHistorySource.project(e.data.after), e.data.region, true);
          self.postMessage({result});
          return;
        }
        const {before, after, opts} = e.data || {};
        load(!!opts?.drc);
        loadCopper(before, after);
        if (opts?.drc) loadStacks(before, after);
        self.postMessage({result: strip(compare(before, after, {...(opts || {}), worker: false}))});
      } catch (error) {
        self.postMessage({error: String(error?.message || error)});
      }
    };
  }
  return {strip, compare, BEAT_MS};
})();
