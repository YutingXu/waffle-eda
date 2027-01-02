"use strict";
// Package/module manifest and operation handler resolution for app/shell/loader-workers/design-worker.js.
globalThis.WaffleDesignWorkerModules = (() => {
  const G = globalThis;
  function loadModel(load) {
    load("kernel/model/packed-board.js","shared/encoding-crypto/uuid-v7.js","shared/geometry-graphics/geometry.js","kernel/records/revision-record.js","kernel/model/layers.js","kernel/geometry/copper.js","kernel/model/sch-semantics.js","kernel/model/model.js","kernel/records/design-query-record.js",
      "packages/schematic-authoring/sch-objects.js","packages/schematic-authoring/sch-harness.js","kernel/model/hierarchy.js","packages/schematic-authoring/multichannel.js");
  }
  function loadCompiler(load) {
    load("packages/query/design-query-worker-modules.js");
    load(...G.WaffleDesignQueryWorkerModules.map(([,file])=>file.replace(/^(?:\.\.\/)+/,"")));
    // What a delta changed, for the readers of this mirror's journal (the query index, signals).
    load("kernel/transactions/edit-summary.js");
  }
  function loadRules(load) {
    loadModel(load);loadCompiler(load);
    load("shared/geometry-graphics/geometry.js","kernel/model/spatial.js","shared/parsers/altium-records.js","packages/drc/altium-rules.js","packages/pcb-editing/component-classes.js",
      "kernel/geometry/resolved-land.js","packages/pcb-editing/pcb-appearance.js","kernel/model/net-ties.js","kernel/geometry/land-contours.js",
      "kernel/geometry/board-shape-core.js","packages/pcb-stackup/stackup-materials.js","packages/pcb-stackup/stackup.js","packages/pcb-stackup/rigid-flex.js","packages/pcb-stackup/viastack.js","shared/geometry-graphics/polygon-overlay.js","kernel/geometry/resolved-geometry-curves.js","kernel/geometry/geometry-material.js",
      "packages/insights/net-intent.js","kernel/model/signals.js","packages/connectivity/connectivity.js","packages/pcb-editing/rooms.js",
      "packages/drc/rules.js","kernel/records/project-rules.js");
  }
  function creepageEvidence(documents, cancelled) {
    return async (_operation, {docId, locale, catalogue}, {project,signal}) => {
      const board=documents.get(docId)?.doc;
      if (board?.kind!=="pcb") throw Error("The board is no longer loaded.");
      const I=G.WaffleI18n;
      if (locale!==I.locale()) {
        if (catalogue) I.add(locale,catalogue);
        await I.setLocale(locale);
      }
      if (signal.aborted) throw cancelled();
      return G.WaffleCreepage.voltages(project,board).evidence();
    };
  }
  function handler(operation, args, {load, documents, cancelled}) {
    if (operation==="eco-compare") {
      loadModel(load);
      load("packages/insights/net-intent.js","kernel/model/signals.js","packages/library/component-match.js","packages/eco-netlist/eco.js","packages/eco-netlist/eco-findings.js","packages/eco-netlist/eco-worker.js");
      return G.WaffleECOWorker;
    }
    if (operation==="pcb-creepage-evidence") {
      loadModel(load);
      load("shell/prefs-theme-i18n/i18n-core.js","shared/geometry-graphics/geometry.js","shared/parsers/altium-records.js","packages/drc/altium-rules.js",
        "kernel/model/signals.js","packages/insights/net-intent.js","packages/insights/net-intent-index.js","packages/drc/creepage.js");
      return {run:creepageEvidence(documents, cancelled)};
    }
    if (operation.startsWith("find-")) {
      load("packages/editor-tools/find-replace.js","packages/editor-tools/find-worker.js");
      return G.WaffleFindWorker;
    }
    if (operation.startsWith("query-")) {
      if (operation==="query-fields") {
        load("packages/calculations/calculation-intent.js","packages/calculations/calculation-core.js","kernel/records/note-fields.js","packages/query/query-fields.js");
      } else if (operation==="query-warm") {
        loadModel(load); loadCompiler(load);
      } else {
        loadRules(load);
        load("shared/encoding-crypto/sha256.js","kernel/format2/source-file.js","kernel/format2/format-2-codec.js","packages/pcb-routing/length-tuning.js",
          "packages/query/query-presentation.js","packages/query/query-service.js");
        if (operation==="query-selection") load("shell/workbench/nav-common.js","shell/navigation/crossprobe.js");
        if (operation==="query-lint") load("packages/query/query-lint.js");
      }
      load("packages/query/design-query-worker.js");
      return G.WaffleDesignQueryWorker;
    }
    if (operation.startsWith("schematic-")) {
      loadModel(load);
      if (operation==="schematic-navigator") load("packages/editor-tools/navigator-panel.js");
      else if (operation==="schematic-nets" || operation==="schematic-wires") load("packages/connectivity/nets-panel.js");
      else if (operation==="schematic-connections") load("packages/schematic-authoring/sheet-connections.js");
      else if (operation==="schematic-insights") {
        load("shell/prefs-theme-i18n/i18n-core.js","shared/geometry-graphics/geometry.js","kernel/geometry/resolved-land.js","packages/pcb-editing/pcb-appearance.js","kernel/model/net-ties.js","kernel/geometry/land-contours.js","kernel/model/signals.js",
          "packages/insights/net-intent.js","packages/insights/net-intent-index.js","packages/erc/erc.js","packages/library/placeholder-parts.js",
          "kernel/transactions/edit-summary.js","packages/insights/insights.js","packages/insights/insights-sch.js","packages/insights/insights-intent.js");
      }
      else if (operation==="schematic-live") {
        load("packages/schematic-authoring/schematic-wire.js");
        if (args.check) {
          loadRules(load);
          load("kernel/records/calculation-records.js","packages/calculations/calculation-checks.js","packages/erc/erc.js");
        }
      }
      load("packages/schematic-authoring/schematic-worker.js");
      return G.WaffleSchematicWorker;
    }
    throw Error("Unknown design worker operation.");
  }
  return Object.freeze({handler});
})();
