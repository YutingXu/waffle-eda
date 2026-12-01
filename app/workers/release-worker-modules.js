"use strict";

if (!globalThis.WaffleDesignQueryWorkerModules && typeof require === "function") require("./design-query-worker-modules.js");

// The Release client and its file-script worker use this same ordered allowlist.
// Fab Profiles snapshots the sourced profiles during module evaluation.
globalThis.WaffleReleaseWorkerModules = Object.freeze((/** @type {[string, string][]} */ ([
  ["WaffleUUID", "../core/uuid-v7.js"], ["Waffle", "../core/model.js"], ["WaffleSpatial", "../core/spatial.js"], ["WaffleParts", "../library/parts.js"],
  ["WaffleAltiumRecords", "../formats/altium-records.js"], ["WaffleAltiumRules", "../checks/altium-rules.js"], ["WaffleComponentClasses", "../pcb/component-classes.js"],
  ...globalThis.WaffleDesignQueryWorkerModules,
  ["WaffleGeometry", "../core/geometry.js"], ["WaffleStackup", "../pcb/stackup.js"], ["WaffleViaStack", "../pcb/viastack.js"], ["WaffleGeometryCurves", "../pcb/resolved-geometry-curves.js"], ["WaffleBase64", "../core/base64.js"], ["WafflePCBPours", "../pcb/pcb-pours.js"], ["WafflePolygonPour", "../pcb/polygon-pour.js"],
  ["WaffleNetIntent", "../checks/net-intent.js"], ["WaffleRules", "../checks/rules.js"], ["WaffleProjectRules", "../checks/project-rules.js"],
  ["WaffleRooms", "../pcb/rooms.js"], ["WaffleDFA", "../checks/dfa.js"],
  ["WaffleDRCPours", "../checks/drc-pours.js"], ["WaffleSignals", "../core/signals.js"], ["WaffleConnectivity", "../checks/connectivity.js"],
  ["WafflePCBAppearance", "../pcb/pcb-appearance.js"], ["WaffleLandContours", "../pcb/land-contours.js"], ["WaffleStrokeFont", "../canvas/stroke-font.js"], ["WafflePCBText", "../pcb/pcb-text.js"], ["WaffleVectorize", "../canvas/vectorize.js"],
  ["WafflePCBTextRich", "../pcb/pcb-text-rich.js"], ["WafflePCBDraw", "../pcb/pcb-draw.js"],
  ["WaffleBoardShape", "../pcb/board-shape-core.js"], ["WaffleBoardShapeAuthoring", "../pcb/board-shape.js"],
  ["WaffleRigidFlex", "../pcb/rigid-flex.js"], ["WaffleFlexFold", "../canvas/flex-fold.js"],
  ["WaffleHDI", "../pcb/hdi.js"], ["WaffleSchObjects", "../schematic/sch-objects.js"], ["WaffleHierarchy", "../project/hierarchy.js"],
  ["WaffleMultichannel", "../schematic/multichannel.js"], ["WaffleVariants", "../project/variants.js"], ["WaffleDesignators", "../pcb/designator-place.js"],
  ["WaffleZip", "../core/zip.js"], ["WaffleFabPresets", "../formats/fab-presets.js"], ["WaffleFabPresetsJLCPCB", "../fab-presets/jlcpcb.js"],
  ["WaffleFabProfiles", "../formats/fab-profiles.js"], ["WaffleMaskOpenings", "../pcb/mask-openings.js"],
  ["WaffleGeometryMaterial", "../pcb/geometry-material.js"], ["WaffleResolvedGeometry", "../pcb/resolved-geometry.js"],
  ["WaffleFabOutputs", "../formats/fab-outputs.js"], ["WaffleBOM", "../formats/bom.js"],
  ["WaffleWorkerPool", "../workers/worker-pool.js"], ["WaffleSTEPImport", "../formats/step-import.js"], ["Waffle3D", "../canvas/view3d.js"], ["WaffleSTEP", "../formats/step-export.js"],
  ["WaffleSchAppearance", "../schematic/sch-appearance.js"], ["WaffleSchematicOutput", "../formats/schematic-output.js"],
  ["WaffleKiCad", "../formats/kicad-export.js"], ["WaffleKiCadSchematic", "../formats/kicad-schematic.js"], ["WaffleXML", "../formats/mcad-xml.js"], ["WaffleIPC2581", "../formats/ipc2581.js"],
  ["WafflePanel", "../pcb/panel.js"], ["WaffleSHA256", "../core/sha256.js"], ["WaffleOutputJobs", "../formats/output-jobs.js"]
])).map(entry => Object.freeze(entry)));
