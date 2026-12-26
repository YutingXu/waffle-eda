"use strict";

if (!globalThis.WaffleDesignQueryWorkerModules && typeof require === "function") require("../query/design-query-worker-modules.js");

// The Release client and its file-script worker use this same ordered allowlist.
// Fab Profiles snapshots the sourced profiles during module evaluation.
globalThis.WaffleReleaseWorkerModules = Object.freeze((/** @type {[string, string][]} */ ([
  ["WaffleUUID", "../../shared/encoding-crypto/uuid-v7.js"], ["WaffleRevisionRecord", "../../kernel/records/revision-record.js"], ["WaffleLayers", "../../kernel/model/layers.js"], ["WaffleCopper", "../../kernel/geometry/copper.js"], ["WafflePackedBoard", "../../kernel/model/packed-board.js"], ["Waffle", "../../kernel/model/model.js"], ["WaffleGeometry", "../../shared/geometry-graphics/geometry.js"], ["WaffleSpatial", "../../kernel/model/spatial.js"], ["WaffleParts", "../library/parts.js"], ["WaffleNetTies", "../../kernel/model/net-ties.js"],
  ["WaffleAltiumRecords", "../../shared/parsers/altium-records.js"], ["WaffleAltiumRules", "../drc/altium-rules.js"], ["WaffleComponentClasses", "../pcb-editing/component-classes.js"],
  ...globalThis.WaffleDesignQueryWorkerModules,
  ["WaffleStackupMaterials", "../pcb-stackup/stackup-materials.js"], ["WaffleStackup", "../pcb-stackup/stackup.js"], ["WaffleViaStack", "../pcb-stackup/viastack.js"], ["WaffleGeometryCurves", "../../kernel/geometry/resolved-geometry-curves.js"], ["WaffleBase64", "../../shared/encoding-crypto/base64.js"], ["WafflePCBPours", "../pcb-pours/pcb-pours.js"], ["WafflePolygonPour", "../pcb-pours/polygon-pour.js"],
  ["WaffleNetIntent", "../insights/net-intent.js"], ["WaffleRules", "../drc/rules.js"], ["WaffleProjectRules", "../../kernel/records/project-rules.js"],
  ["WaffleRooms", "../pcb-editing/rooms.js"],
  ["WaffleDRCPours", "../drc/drc-pours.js"], ["WaffleSignals", "../../kernel/model/signals.js"], ["WaffleConnectivity", "../connectivity/connectivity.js"],
  ["WafflePCBAppearance", "../pcb-editing/pcb-appearance.js"], ["WaffleLandContours", "../../kernel/geometry/land-contours.js"], ["WaffleStrokeFont", "../../shared/geometry-graphics/stroke-font.js"], ["WafflePCBText", "../pcb-editing/pcb-text.js"], ["WaffleVectorize", "../../shared/geometry-graphics/vectorize.js"],
  ["WafflePCBTextRich", "../pcb-editing/pcb-text-rich.js"], ["WafflePCBDraw", "../pcb-editing/pcb-draw.js"],
  ["WaffleBoardShape", "../../kernel/geometry/board-shape-core.js"], ["WaffleBoardShapeAuthoring", "../pcb-editing/board-shape.js"], ["WaffleBoardShapeSources", "../translator-worker/board-shape-sources.js"],
  ["WaffleRigidFlex", "../pcb-stackup/rigid-flex.js"], ["WaffleFlexFold", "../view3d/flex-fold.js"], ["WaffleFlexTransfer", "../pcb-stackup/flex-transfer.js"],
  ["WaffleHDI", "../pcb-stackup/hdi.js"], ["WaffleSchObjects", "../schematic-authoring/sch-objects.js"], ["WaffleSchHarness", "../schematic-authoring/sch-harness.js"], ["WaffleHierarchy", "../../kernel/model/hierarchy.js"],
  ["WaffleMultichannel", "../schematic-authoring/multichannel.js"], ["WaffleVariants", "../editor-tools/variants.js"], ["WaffleDesignators", "../pcb-placement/designator-place.js"],
  ["WaffleZip", "../../shared/encoding-crypto/zip.js"], ["WaffleFabPresets", "./fab-presets.js"], ["WaffleFabPresetsJLCPCB", "./presets/jlcpcb.js"],
  ["WaffleFabProfiles", "./fab-profiles.js"], ["WaffleMaskOpenings", "../../kernel/geometry/mask-openings.js"],
  ["WaffleGeometryMaterial", "../../kernel/geometry/geometry-material.js"], ["WaffleResolvedGeometry", "../../kernel/geometry/resolved-geometry.js"],
  ["WafflePickAndPlace", "./pick-and-place.js"], ["WaffleFabOutputs", "./fab-outputs.js"], ["WaffleBOM", "../bom/bom.js"],
  ["WaffleWorkerPool", "../../shell/loader-workers/worker-pool.js"], ["WaffleSTEPTriangulation", "../mcad-dxf/step-triangulation.js"], ["WaffleSTEPImport", "../mcad-dxf/step-import.js"], ["Waffle3D", "../view3d/view3d.js"], ["WaffleSTEP", "../mcad-dxf/step-export.js"],
  ["WaffleSchCurves", "../schematic-authoring/sch-curves.js"], ["WaffleSchAppearance", "../schematic-authoring/sch-appearance.js"], ["WaffleSchematicOutput", "./schematic-output.js"],
  ["WaffleKiCadRecords", "../../shared/parsers/kicad-records.js"], ["WaffleKiCadFootprint", "../import-export-kicad/kicad-footprint.js"], ["WaffleKiCad", "../import-export-kicad/kicad-export.js"], ["WaffleKiCadLibraryExport", "../import-export-kicad/kicad-library-export.js"], ["WaffleKiCadSchematic", "../import-export-kicad/kicad-schematic.js"], ["WaffleXML", "../../shared/parsers/mcad-xml.js"], ["WaffleIPC2581", "./ipc2581.js"], ["WaffleIPC356", "./ipc356.js"],
  ["WafflePanel", "../panelize/panel.js"], ["WaffleSHA256", "../../shared/encoding-crypto/sha256.js"], ["WaffleOutputJobs", "../../shell/project-io-staging/output-jobs.js"]
])).map(entry => Object.freeze(entry)));
