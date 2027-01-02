"use strict";
// WaffleLazy: loads feature modules on first use, so startup parses only the core editor.
// No build step and no fetch/XHR/import(): each module is a relative <script src> injected
// once, which works from file:// in WKWebView, WebKitGTK and Chrome. Loading a module also
// loads its dependencies (in order) and its stylesheets, and resolves only after both.
//
//   WaffleLazy.need("WaffleBOM")            -> Promise<WaffleBOM>  (array in, array out)
//   WaffleLazy.has("WaffleBOM")             -> true when the global exists
//   WaffleLazy.pending("WaffleBOM")         -> true while a load is in flight
//   WaffleLazy.release("WaffleXSource")     -> lets a data-only module (a worker's source text) go; need() loads it again
//   WaffleLazy.prefetch(["WaffleRouter"])   -> loads one module per idle period, never blocks
//   WaffleLazy.forAction("bom","pcb")       -> globals an editor action needs, or null
//   WaffleLazy.register("WaffleX",{scripts:["x.js"],css:["x.css"],deps:[]}, ["action-id"])
//
// A module that is already defined (for example by an eager <script> tag) is never loaded
// again: need() resolves at once. Headless runners (mcp/board_runner.py, tests) load files
// directly and can use files() for the dependency order.
if (!globalThis.WaffleRuleScopeDemand && typeof require === "function") require("./kernel/records/rule-scope-demand.js");
globalThis.WaffleLazy = (() => {
  // Global -> the files that define it, its stylesheets and the modules it needs first.
  // Files are listed in their original index.html order.
  const MODULES = {
    WaffleTouchPrecision: {scripts: ["shell/workbench/touch-precision.js"], css: ["shell/workbench/touch-precision.css"]},
    // The option list every single-line <select> opens (shell/ui/dialog.js routes presses and keys here).
    WaffleSelectPopup: {scripts: ["shell/ui/select-popup.js"], deps: ["WaffleLayer"]},
    WaffleWholePixels: {scripts: ["shell/ui/whole-pixels.js"]},
    // The UI library builders (docs/ui-library.md) and its living gallery (index.html#ui-gallery).
    WaffleUIKit: {scripts:["shell/ui/kit.js"]},
    WaffleToolSurface: {scripts:["shell/ui/tool-surface.js"], deps:["WaffleUIKit", "WaffleToolWindow"]},
    WaffleToolWindow: {scripts:["shell/workbench/tool-window.js"]},
    WaffleLayer: {scripts:["shell/ui/owner-layer.js"]},
    WaffleOverlayScroll: {scripts:["shell/ui/overlay-scroll.js"],deps:["WaffleLayer"]},
    WaffleTabOverflow: {scripts:["shell/ui/tab-overflow.js"]},
    WaffleUIGallery: {scripts:["shell/ui/gallery.js"],css:["shell/ui/gallery.css","shell/ui/analysis-panels.css","shell/ui/conversation.css"],deps:["WaffleUIKit","WaffleToolSurface"]},
    WafflePlacement: {scripts:["packages/pcb-placement/placement.js"]},
    WaffleLayoutTransplant: {scripts:["packages/pcb-placement/layout-transplant.js"],deps:["WafflePlacement","WaffleBlocks","WaffleRooms","WafflePCBEdit","WaffleStackup","WafflePolygonPour","WaffleImpedance","WaffleImpedancePlan","WaffleSI","WaffleIPC2152","WaffleDRC","WaffleDRCWaivers","WaffleConnectivity"]},
    WafflePastePlan: {scripts:["packages/editor-tools/paste-plan.js"],deps:["WafflePlacement"]},
    WaffleNotebook: {scripts:["kernel/records/notebook.js"],deps:["WaffleNoteFields","WaffleLinkRecord","WaffleMentions"]},
    WaffleNotebookFonts: {scripts:["packages/notebook-authoring/notebook-fonts/faces.js","packages/notebook-authoring/notebook-fonts.js"],deps:["WaffleBase64"]},
    WaffleRichTextView: {scripts:["packages/notebook-authoring/rich-text-view.js"],deps:["WaffleNotebookFonts","WaffleNoteFields","WaffleMentions"]},
    WaffleRichText: {scripts:["packages/notebook-authoring/rich-text.js"],deps:["WaffleNotebook","WaffleRichTextView","WaffleMentions"]},
    WaffleRichTextEditor: {scripts:["packages/notebook-authoring/rich-text-editor.js"],css:["packages/notebook-authoring/rich-text-editor.css"],deps:["WaffleLayer","WaffleRichText","WaffleMentions"]},
    WaffleWireEdit: {scripts: ["packages/schematic-authoring/wire-edit.js"]}, WaffleSchCurves: {scripts: ["packages/schematic-authoring/sch-curves.js"]},
    WaffleSchClusters: {scripts: ["packages/schematic-authoring/sch-clusters.js"], deps: ["WaffleNetIntent"]},
    WaffleCanvasInput: {scripts: ["shell/canvas-host/canvas-input.js"], deps:["WaffleWireEdit"]},
    WaffleActiveBarMenu: {scripts: ["shell/workbench/active-bar-menu.js", "shell/workbench/bars.js"], deps:["WaffleLayer"]},
    WaffleStatusBar: {scripts: ["shell/workbench/status-bar.js"]},
    WaffleToolbarsPage: {scripts: ["shell/workbench/toolbars-page.js"], deps: ["WaffleUIKit", "WaffleActiveBarMenu", "WaffleStatusBar"]},
    WaffleAdaptive: {scripts: ["shared/adaptive/adaptive-stats.js", "shell/workbench/adaptive.js"]},
    WaffleAdaptiveSensors: {scripts: ["shell/workbench/adaptive-sensors.js"], deps: ["WaffleAdaptive"]},
    WaffleAdaptivePrefs: {scripts: ["shell/prefs-theme-i18n/adaptive-prefs.js"], deps: ["WaffleAdaptive"]},
    WaffleNavigator: {scripts: ["shell/navigation/navigator.js"]},
    WaffleProjectTree: {scripts: ["shell/navigation/project-tree.js"], deps:["WaffleSpatialMotion"]},
    WaffleProjectConnections: {scripts: ["shell/navigation/project-connections.js"], css: ["shell/navigation/project-connections.css"]},
    WaffleDocumentInspector: {scripts: ["shell/navigation/document-inspector.js"]},
    WaffleTranslatorRegistry: {scripts: ["translator-table.js", "shell/project-io-staging/translator-registry.js"]},
    WaffleLinkRecord: {scripts:["kernel/records/link-record.js"]},
    WaffleLinksDesktop: {scripts:["packages/slides-views/links.js","shell/project-io-staging/links-desktop.js"], deps:["WaffleLinkRecord","WaffleUndoStore","WaffleFormat2Closure","WaffleDatasheetRecord","WaffleDesignQueryRecord","WaffleCalculationRecords","WaffleMentionsParse"]},
    WaffleDesignQueryRecord: {scripts:["kernel/records/design-query-record.js"]},
    WaffleSavedViews: {scripts:["packages/slides-views/saved-views.js"],deps:["WaffleFormat2Closure"]},
    WaffleSlides: {scripts:["packages/slides-views/slides.js"],deps:["WaffleSavedViews"]},
    WaffleDatasheetRecord: {scripts:["kernel/records/datasheet-record.js"]},
    WaffleFormat2Units: {scripts:["kernel/format2/format-2-units.js"],deps:["WaffleBase64"]},
    WaffleFormat2Values: {scripts:["kernel/format2/format-2-values.js"],deps:["WaffleFormat2Units"]},
    WaffleOrderKeys: {scripts:["shared/encoding-crypto/order-keys.js"]},
    WaffleFormat2Closure: {scripts:["kernel/format2/format-2-codec.js","kernel/format2/format-2-quantize.js","kernel/format2/format-2-model.js","kernel/format2/format-2-closure.js"],deps:["WaffleOrderKeys","WaffleFormat2Values","WaffleDesignQueryRecord","WaffleLinkRecord","WaffleDatasheetRecord","WaffleSourceFile"]},
    WaffleImportSidecars: {scripts:["kernel/format2/import-sidecars.js"],deps:["WaffleSourceFile","WaffleFormat2Units"]},
    WaffleProjectArchive: {scripts:["shell/project-io-staging/project-archive.js"],deps:["WaffleImportSidecars","WaffleZip"]},
    WaffleProjectArchiveUI: {scripts:["shell/project-io-staging/project-archive-ui.js"],deps:["WaffleProjectArchive","WaffleImportReports"]},
    WaffleFolderProjectWorkerSource: {scripts:["folder-project-worker-source.js"]},
    WaffleFolderCopperWorkerSource: {scripts:["folder-copper-worker-source.js"]},
    WaffleBrowserProject: {scripts:["shell/project-io-staging/browser-project.js"],deps:["WaffleProjectArchive","WaffleFormat2Closure",
      ...(globalThis.location?.protocol==="file:" ? ["WaffleFolderProjectWorkerSource"] : [])]},
    WaffleAltiumIO: {scripts: ["packages/import-export-altium/io.js"], deps: ["WaffleImportScrub", "WaffleAltiumRecords"]},
    WaffleTranslatorClient: {scripts: ["packages/translator-worker/import-worker-client.js", "packages/translator-worker/translator-jobs.js"], deps: ["WaffleTranslatorRegistry", "WaffleAltiumIO", "WaffleJobHost"]},
    WaffleImportWorkerSource: {scripts: ["worker-source.js"]},
    WaffleTranslatorProvenance: {scripts: ["packages/translator-worker/translator-provenance.js"], deps: ["WaffleSignals", "WaffleSourceFile"]},
    WaffleDesignReader: {scripts: ["shell/project-io-staging/design-reader.js"], deps: ["WaffleTranslatorClient"]},
    WaffleEditorFiles: {scripts: ["shell/project-io-staging/editor-files.js"]},
    WaffleNativeMemberUI: {scripts:["shell/project-io-staging/native-member-ui.js"],css:["shell/project-io-staging/native-member-ui.css"],deps:["WaffleFormat2Closure"]},
    WaffleImportSaveView: {scripts:["shell/project-io-staging/import-save-view.js"],css:["shell/project-io-staging/import-save-view.css"],deps:["WaffleUIKit"]},
    WaffleImportExport: {scripts:["shell/project-io-staging/import-export.js"],deps:["WaffleTranslatorRegistry"]},
    WaffleFolderDrafts: {scripts:["shell/project-io-staging/folder-drafts.js"],deps:["WaffleBase64"]},
    WaffleForeignDrafts: {scripts:["shell/project-io-staging/foreign-draft-ui.js","shell/project-io-staging/foreign-drafts.js"],deps:["WaffleFolderProjectUI","WaffleProjectArchiveUI","WaffleFormat2Closure","WaffleUIKit"]},
    WaffleFolderProjectUI: {scripts: ["shell/project-io-staging/folder-project.js", "shell/project-io-staging/folder-project-ui.js"], css: ["shell/project-io-staging/folder-project-ui.css"], deps: ["WaffleFolderDrafts", "WaffleUndoStore", "WaffleJobHost", "WaffleFormat2Values"]},
    WaffleEditorWorkflows: {scripts: ["shell/workbench/editor-workflows.js"]},
    WaffleEditorDemand: {scripts: ["shell/workbench/editor-demand.js"]},
    WaffleConnectivity: {scripts: ["packages/connectivity/connectivity.js"], deps: ["WaffleGeometryCurves", "WaffleLandContours"]},
    WaffleNetsPanel: {scripts: ["packages/connectivity/nets-panel.js", "packages/connectivity/sheet-colours.js"]},
    WaffleCounterparts: {scripts: ["kernel/model/counterparts.js"]},
    WaffleCrossProbe: {scripts: ["shell/navigation/crossprobe.js"], deps:["WaffleCounterparts", "WaffleNetsPanel", "WaffleMultichannel"]},
    WaffleContextMenu: {scripts: ["shell/workbench/context-menu.js"], deps:["WaffleLayer"]},
    WaffleWindowedTable: {scripts: ["shell/workbench/windowed-table.js"]},
    WaffleNetsTable: {scripts: ["packages/connectivity/nets-table.js"], deps: ["WaffleNetsPanel", "WaffleCounterparts", "WaffleWindowedTable", "WaffleDesignQueryRecord", "WaffleLiveSchematic"]},
    WafflePartInspector: {scripts: ["packages/library/part-inspector.js"]},
    WaffleFrameConversion: {scripts: ["packages/translator-worker/frame-conversion.js"], deps: ["WaffleERC"]},
    WaffleMath: {scripts: ["shared/pdf-fonts/vendor/stix-two-math.js", "shared/pdf-fonts/truetype.js", "packages/notebook-authoring/math-font.js", "packages/notebook-authoring/math-tex.js", "packages/notebook-authoring/math.js", "packages/notebook-authoring/math-pdf.js"], deps: ["WaffleBase64"]},
    WaffleMathEditor: {scripts: ["packages/notebook-authoring/math-editor.js"], css: ["packages/notebook-authoring/math-editor.css"], deps: ["WaffleMath"]},
    WaffleSchObjectForms: {scripts: ["packages/schematic-authoring/sch-object-forms.js"], deps: ["WaffleUIKit"]},
    WaffleTableData: {scripts:["kernel/records/table-data.js"],deps:["WaffleSourceFile"]},
    WaffleTableFormat: {scripts:["kernel/records/table-format.js"],deps:["WaffleTableData","WaffleFormat2Closure"]},
    WaffleTableExchange: {scripts:["packages/tables/table-exchange.js"],deps:["WaffleTableData"]},
    WaffleTableFormulas: {scripts:["packages/tables/table-formulas.js"],deps:["WaffleCalculationIntent","WaffleCalculationDesign","WaffleTableData"]},
    WaffleTableVisual: {scripts:["packages/tables/table-visual.js"],deps:["WaffleTableFormulas","WaffleTableExchange","WaffleSheetWidgets"]},
    WaffleTableQuery: {scripts:["packages/tables/table-query.js"],deps:["WaffleTableData","WaffleDesignQuery"]},
    WaffleTableEditor: {scripts:["packages/tables/table-editor.js"],css:["packages/tables/table-editor.css"],deps:["WaffleTableVisual","WaffleNotebook","WaffleUndoStore"]},
    WaffleWidgetCatalogue: {scripts:["kernel/records/widget-fallback.js","packages/widgets/widget-catalogue.js"]},
    WaffleSheetWidgets: {scripts:["packages/widgets/sheet-widgets.js"],deps:["WaffleWidgetCatalogue","WaffleNoteFields","WaffleMentions"]},
    WaffleExtensionWidgetDeclarations: {scripts:["kernel/records/widget-fallback.js","shell/extension-host/extension-widget-declarations.js"]},
    WaffleExtensionWidgets: {scripts:["shell/extension-host/extension-widgets.js"],deps:["WaffleExtensionWidgetDeclarations","WaffleSheetWidgets"]},
    WaffleSheetWidgetRuntime: {scripts:["packages/widgets/sheet-widget-runtime.js"],deps:["WaffleSheetWidgets","WaffleMentions"]},
    WaffleSheetWidgetEditor: {scripts:["packages/widgets/sheet-widget-editor.js"],css:["packages/widgets/sheet-widgets.css"],deps:["WaffleSheetWidgetRuntime","WaffleMentions"]},
    // Placing schematic objects (Place › Power port, Port, Bus, Sheet Symbol...): sch-objects.js forwards to it.
    WaffleSchObjectTools: {scripts: ["packages/schematic-authoring/sch-object-tools.js"]},
    WaffleNotebookImages: {scripts:["packages/notebook-authoring/notebook-images.js"]},
    WaffleNotebookForeign: {scripts:["packages/notebook-authoring/notebook-foreign.js"],deps:["WaffleNotebookImages","WaffleSchNoteMarkup"]},
    WaffleNotebookMedia: {scripts:["shared/parsers/notebook-image-format.js","packages/notebook-authoring/notebook-media.js"], deps:["WaffleBase64","WaffleWorkerPool","WaffleXML"]},
    WaffleDatasheetWorkerSource: {scripts:["datasheet-worker-source.js"]},
    WaffleDatasheets: {scripts:["packages/datasheets/datasheets.js"], deps:["WaffleDatasheetRecord"]},
    WaffleDocsFamily: {scripts:["shell/navigation/docs-family.js"], css:["shell/navigation/docs-family.css"], deps:["WaffleHistoryArtwork"]},
    // The Datasheet reader: opened from Window › Panels, the inspector row, PDF drops and notebook images.
    WaffleDatasheetReader: {scripts:["packages/datasheets/datasheet-reader.js"], deps:["WaffleDocsFamily","WaffleDatasheets"]},
    WaffleNotebookImageUI: {scripts:["packages/notebook-authoring/notebook-image-ui.js"], css:["packages/notebook-authoring/notebook-image.css"], deps:["WaffleNotebookImages","WaffleNotebookMedia","WaffleSchNoteMarkup"]},
    WaffleNotebookNativeInput: {scripts:["packages/notebook-authoring/notebook-native-input.js"]},
    WaffleSchObjectInspector: {scripts: ["packages/schematic-authoring/sch-object-inspector.js"], deps: ["WaffleWireEdit"]},
    WaffleSheetConnections: {scripts: ["packages/schematic-authoring/sheet-connections.js"]},
    WaffleConnectionThumbnails: {scripts: ["packages/schematic-authoring/connection-thumbnails.js"]},
    WaffleCanvasHover: {scripts: ["shell/canvas-host/canvas-hover.js"]},
    WaffleConnectionPreview: {scripts: ["packages/schematic-authoring/connection-preview.js"], css:["packages/schematic-authoring/connection-preview.css"], deps:["WaffleLayer","WaffleSheetConnections","WaffleConnectionThumbnails","WaffleCamera","WaffleCanvasHover","WaffleLiveSchematic"]},
    WaffleSheetInspector: {scripts: ["packages/schematic-authoring/sheet-inspector.js"]},
    WaffleStrokeFont: {scripts: ["shared/geometry-graphics/stroke-font.js"]},
    WafflePCBText: {scripts: ["packages/pcb-editing/pcb-text.js"], deps: ["WaffleStrokeFont"]},
    WafflePCBTextInspector: {scripts: ["packages/pcb-editing/pcb-text-inspector.js"], deps: ["WafflePCBTextRich"]},
    // TrueType, barcode and knockout PCB text (pcb-text-rich.js on vectorize.js): before a project that uses it opens
    // (validatorsFor), with the outputs that plot text, and on such a text's first draw.
    WaffleVectorize: {scripts: ["shared/geometry-graphics/vectorize.js"]},
    WafflePCBTextRich: {scripts: ["packages/pcb-editing/pcb-text-rich.js"], deps: ["WaffleVectorize", "WafflePCBText"]},
    WaffleBoardEdit: {scripts: ["kernel/model/board-edit.js"], deps: ["WaffleStackup"]},
    WafflePCBEdit: {scripts: ["packages/pcb-editing/pcb-edit.js"], deps: ["WaffleBoardEdit"]}, // on a sheet, poses also need WaffleSchPlace
    WaffleFindSimilarDialog: {scripts: ["packages/editor-tools/find-similar-dialog.js"], deps: ["WaffleUIKit"]},
    WafflePCBSelectionInspector: {scripts: ["packages/pcb-editing/pcb-selection-inspector.js"], deps: ["WafflePCBEdit", "WaffleFindSimilarDialog"]},
    WafflePCBPours: {scripts: ["kernel/geometry/pcb-pours.js"], deps: ["WaffleBase64"]},
    WafflePourPaint: {scripts: ["shell/canvas-host/pour-paint.js"], deps: ["WafflePCBPours"]},
    WaffleProjectWindows: {scripts: ["shell/project-io-staging/project-windows.js"]},
    WaffleImportLink: {scripts: ["packages/translator-worker/import-link.js"], deps: ["WaffleRules", "WaffleMultichannel", "WaffleAltiumIds"]},
    WaffleAltiumIds: {scripts: ["shared/parsers/altium-ids.js"]},
    WaffleAltiumRecords: {scripts: ["shared/parsers/altium-records.js"]},
    WaffleKiCadRecords: {scripts: ["shared/parsers/kicad-records.js"]},
    WaffleKiCadCopper: {scripts: ["packages/import-export-kicad/kicad-copper.js"]},
    WaffleKiCadPCBFast: {scripts: ["packages/import-export-kicad/kicad-pcb-fast.js"]},
    WaffleAltiumRules: {scripts: ["packages/drc/altium-rules.js"], deps: ["WaffleAltiumRecords"]},
    WaffleAltiumStackup: {scripts: ["packages/import-export-altium/altium-stackup.js"], deps: ["WaffleAltiumRecords", "WaffleFlexTransfer"]},
    WaffleFlexTransfer: {scripts: ["packages/pcb-stackup/flex-transfer.js"], deps: ["WaffleStackup"]},
    WafflePolygonOverlay: {scripts: ["shared/geometry-graphics/polygon-overlay.js"]},
    WaffleLandContours: {scripts: ["kernel/geometry/land-contours.js"], deps: ["WaffleGeometryCurves"]},
    WaffleGeometryMaterial: {scripts: ["kernel/geometry/geometry-material.js"], deps: ["WaffleGeometryCurves", "WafflePolygonOverlay", "WaffleBoardShapeAuthoring", "WaffleStackup", "WaffleViaStack"]},
    WaffleResolvedGeometry: {scripts: ["kernel/geometry/resolved-geometry.js"], deps: ["WaffleGeometryMaterial", "WaffleMaskOpenings", "WafflePCBTextRich", "WafflePCBDraw", "WafflePolygonPour"]},
    WaffleBase64: {scripts:["shared/encoding-crypto/base64.js"]},
    WaffleSHA256: {scripts:["shared/encoding-crypto/sha256.js"]},
    // Encryption and signatures that hold against quantum computers. One copy, for collaboration and shared libraries.
    WaffleNoble: {scripts:["shared/encoding-crypto/vendor/noble.js"]},
    WaffleSourceFile: {scripts:["kernel/format2/source-file.js"],deps:["WaffleSHA256"]},
    WaffleImportScrub: {scripts: ["packages/translator-worker/import-scrub.js"]},
    WaffleImport: {scripts: ["shared/encoding-crypto/vendor/cfb.min.js", "shared/parsers/altium-records.js", "shared/parsers/altium-ids.js", "packages/import-export-altium/sch-import.js", "shared/pdf-fonts/truetype.js", "shared/pdf-fonts/pdf-fonts.js", "shared/parsers/altium-typefaces.js", "packages/import-export-altium/pcb-import.js", "packages/import-export-altium/net-case.js", "packages/import-export-altium/sch-patch.js", "packages/import-export-altium/pcb-patch.js",
      "packages/translator-worker/source-copy.js", "packages/import-export-altium/library-import-altium.js"], deps: ["WaffleZip", "WaffleImportScrub", "WaffleAltiumStackup", "WaffleFormat2Units", "WaffleTranslatorClient", "WaffleImportLink", "WaffleAltiumRules", "WaffleBoardShapeSources", "WaffleSourceFile", "WafflePourPaint", "WaffleLibraryPairing"]},
    WaffleSexpr: {scripts: ["shared/parsers/sexpr.js"]},
    WaffleImportFormats: {scripts: ["packages/translator-worker/import-formats.js", "shared/parsers/kicad-records.js", "packages/import-export-kicad/import-kicad.js", "packages/import-export-eagle-easyeda/import-eagle.js", "packages/import-export-eagle-easyeda/import-easyeda-log.js", "packages/import-export-eagle-easyeda/import-easyeda.js", "packages/import-export-eagle-easyeda/import-easyeda-pro.js", "packages/import-export-orcad/orcad-records.js", "packages/import-export-orcad/orcad-cis.js", "packages/import-export-orcad/import-orcad.js", "packages/import-export-kicad/library-import-kicad.js"], deps:["WaffleBase64", "WaffleZip", "WaffleSexpr", "WaffleImportScrub", "WaffleGeometryCurves", "WaffleFlexTransfer", "WaffleSchCurves", "WaffleBoardShapeSources", "WafflePolygonPour", "WafflePCBPours", "WaffleLibraryPairing", "WaffleComponentFamilies", "WaffleDesignQueryRecord", "WaffleLandContours", "WaffleKiCadCopper", "WaffleKiCadPCBFast", "WaffleRules", "WaffleSourceFile"]},
    // Folder libraries and library import (Library panel).
    WaffleKiCadModels: {scripts: ["packages/import-export-kicad/kicad-models.js"]},
    WaffleCatalogue: {scripts: ["packages/library/catalogue.js"], css: ["packages/library/catalogue.css"], deps: ["WaffleComponentFamilies", "WafflePCBText", "WaffleUIKit"]},
    WaffleReleasePreview: {scripts: ["packages/release/release-preview.js"]},
    WaffleLibraryImportDbLib: {scripts: ["packages/library/library-import-dblib.js"], deps: ["WaffleLibrary", "WaffleImport", "WaffleImportFormats", "WaffleReleasePreview", "WaffleXML", "WaffleUIKit"]},
    WaffleLibrarySourcesUI: {scripts: ["packages/library/library-sources.js", "packages/library/library-sources-ui.js"], deps: ["WaffleLibrary", "WaffleImportFormats", "WaffleCatalogue", "WaffleWorkerPool"]},
    WaffleSymbols: {scripts: ["packages/library/symbols.js"], css: ["packages/library/symbols.css"]},
    WaffleBlocks: {scripts: ["packages/schematic-authoring/blocks.js"], deps:["WafflePastePlan"]},
    WaffleStackupMaterials: {scripts: ["packages/pcb-stackup/stackup-materials.js"]},
    WaffleImpedance: {scripts: ["packages/impedance/impedance.js"], deps: ["WaffleStackupMaterials"]},
    WaffleRigidFlex: {scripts: ["packages/pcb-stackup/rigid-flex.js"], deps: ["WaffleRules", "WaffleMaskOpenings"]},
    // What board regions and bends forbid the routers.
    WaffleRegionLimits: {scripts: ["packages/pcb-routing/region-limits.js"], deps: ["WaffleRigidFlex"]},
    // Flex routing/construction DRC (flex-drc.js) and the 3D fold of bend lines (flex-fold.js).
    WaffleFlexDRC: {scripts: ["packages/drc/flex-drc.js"], deps: ["WaffleRigidFlex"]},
    WaffleFlexFold: {scripts: ["packages/view3d/flex-fold.js"], deps: ["WaffleRigidFlex", "WaffleGeometryMaterial"]},
    WaffleDXF: {scripts: ["packages/mcad-dxf/dxf.js"], deps: ["WafflePCBDraw", "WaffleBoardShapeAuthoring"]},
    // The first board frame uses board-shape-core.js. Import, edit and output
    // tools extend that same geometry API when they need to construct a shape.
    WaffleGeometryCurves: {scripts:["kernel/geometry/resolved-geometry-curves.js", "kernel/geometry/geometry-material.js"], deps:["WafflePolygonOverlay"]},
    WaffleBoardShapeAuthoring: {scripts:["packages/pcb-editing/board-shape.js"], deps:["WaffleGeometryCurves"]},
    WaffleBoardShapeSources: {scripts:["packages/translator-worker/board-shape-sources.js"], deps:["WaffleBoardShapeAuthoring"]},
    WaffleBoardShapeEditing: {scripts:["packages/pcb-editing/board-shape-editing.js"], deps:["WaffleBoardShapeAuthoring"]},
    WaffleBoardShapeUI: {scripts:["packages/pcb-editing/board-shape-ui.js"], css: ["packages/pcb-editing/board-shape.css"], deps:["WaffleBoardShapeEditing", "WaffleUIKit"]},
    // Timing Vision; the length engine uses its via delay model.
    WaffleTiming: {scripts: ["packages/pcb-routing/timing-vision.js"], css: ["packages/pcb-routing/timing-vision.css"], deps: ["WaffleLayer","WaffleRules"]},
    WaffleLength: {scripts: ["packages/pcb-routing/length-tuning.js"], deps: ["WaffleRules", "WaffleRegionLimits", "WaffleTiming", "WaffleXSignals"]},
    // The Length tuning manager, the tuning tools and a placed meander's handles and Properties (length-tuning-ui.js) on the length engine.
    WaffleLengthUI: {scripts: ["packages/pcb-routing/length-tuning-ui.js"], css: ["packages/pcb-routing/length-tuning.css"], deps: ["WaffleLength", "WafflePCBEdit"]},
    WaffleDRCMarkers: {scripts: ["packages/drc/drc-markers.js"], css: ["packages/drc/drc-markers.css"], deps: ["WaffleChecks", "WaffleLandContours"]},
    // Board canvas frame shortcuts (board-layer copy, selection frames, pour index); prefetched first on load.
    WaffleCanvasBoardBatches: {scripts: ["shell/canvas-host/canvas-board-batches.js"]},
    WaffleCanvasFast: {scripts: ["shell/canvas-host/canvas-fast.js"]},
    WafflePCBNetLabels: {scripts: ["shell/canvas-host/pcb-net-labels.js"]},
    // Preferences registers the renderer choice. Visible PCB and schematic views ask for their WebGL2 renderers.
    WaffleCanvasGPUCore: {scripts: ["shell/canvas-host/canvas-gpu-core.js"]},
    WaffleCanvasGPU: {scripts: ["shell/canvas-host/canvas-gpu.js"], deps: ["WaffleCanvasGPUCore", "WaffleCanvasGPUPref", "WafflePCBPours", "WafflePourPaint", "WaffleGeometryCurves"]},
    WaffleCanvasGPUSchematic: {scripts: ["packages/schematic-authoring/sch-gpu-emit.js", "packages/schematic-authoring/sch-gpu-canvas.js"], deps: ["WaffleCanvasGPUCore", "WaffleCanvasGPUPref", "WaffleSchClusters"]},
    WaffleCanvasGPUPref: {scripts: ["shell/canvas-host/canvas-gpu-pref.js"]},
    WaffleDRCBodiesLive: {scripts: ["packages/drc/drc-bodies-live.js"], deps: ["WaffleChecks", "WaffleVariants"]},
    WaffleDRCFixes: {scripts: ["packages/drc/drc-fixes.js"], deps: ["WaffleRules", "WaffleEditSummary", "WafflePCBEdit"]},
    WaffleDRCFixesUI: {scripts: ["packages/drc/drc-fixes-ui.js"], css: ["packages/drc/drc-fixes.css"], deps: ["WaffleDRCFixes", "WaffleLayer"]},
    WaffleFindings: {scripts: ["kernel/findings/findings.js"]},
    WaffleWaivers: {scripts: ["kernel/findings/waivers.js"], deps: ["WaffleFindings"]},
    WaffleDRCFindings: {scripts: ["packages/drc/drc-findings.js"], deps: ["WaffleFindings"]},
    WaffleERCFindings: {scripts: ["packages/erc/erc-findings.js"], deps: ["WaffleFindings"]},
    WaffleDFMFindings: {scripts: ["packages/dfm-dfa/dfm-findings.js"], deps: ["WaffleFindings"]},
    WaffleInsightsFindings: {scripts: ["packages/insights/insights-findings.js"], deps: ["WaffleFindings"]},
    WaffleCrossFindings: {scripts: ["packages/cross-checks/cross-findings.js"], deps: ["WaffleFindings"]},
    WaffleDRCWaivers: {scripts: ["packages/drc/drc-waivers.js"], css: ["packages/drc/drc-markers.css"], deps: ["WaffleWaivers", "WaffleDRCFindings"]},
    WaffleDRCInspector: {scripts: ["packages/drc/drc-inspector.js"], css: ["packages/drc/drc-inspector.css"], deps: ["WaffleDRCMarkers", "WaffleDRCFixesUI"]},
    // Imported board rules (import-rules.js): after an import, "Use the board's rules?" in Messages.
    WaffleImportRules: {scripts: ["packages/translator-worker/import-rules.js"], deps: ["WaffleRules","WaffleAltiumRuleConversion","WaffleQueryExchange"]},
    WaffleLasso: {scripts: ["packages/editor-tools/lasso.js"]},
    WaffleGuides: {scripts: ["packages/pcb-editing/smart-guides.js"]},
    WaffleDesignators: {scripts: ["packages/pcb-placement/designator-place.js"]},
    // Pressing a part's Designator, Comment or visible parameter on a sheet takes that text (editor.js).
    WaffleSchFields: {scripts: ["packages/schematic-authoring/sch-fields.js"]},
    WaffleTabDrop: {scripts: ["shell/navigation/tab-drop.js"]},
    WaffleDesignatorPlan: {scripts: ["packages/pcb-placement/designator-plan.js"], deps: ["WaffleDesignators", "WaffleFabPresetsJLCPCB"]}, // the preset's minimum text (textFloor)
    WafflePalette: {scripts: ["shell/palette-search/palette.js"], deps: ["WaffleCounterparts", "WaffleCrossProbe"]},
    WafflePaletteActions: {scripts: ["packages/library/generic-parts.js", "packages/editor-tools/palette-actions.js"], deps: ["WafflePalette"]},
    WafflePalettePersonal: {scripts: ["shell/palette-search/palette-personal.js"], css: ["shell/palette-search/palette-personal.css"]},
    // i18n: plurals, Intl formatting and other locales (the eager i18n.js shim is English only).
    WaffleI18nCore: {scripts: ["shell/prefs-theme-i18n/i18n-core.js"]},
    // Keyboard shortcuts editor dialog (keymap-editor.js); WaffleKeymap.open() loads it.
    WaffleKeymapEditor: {scripts: ["shell/commands-keymap/keymap-editor.js"], deps: ["WaffleUIKit", "WaffleKeymapPresets"]},
    WaffleEditorKeyDialogs: {scripts: ["shell/commands-keymap/editor-key-dialogs.js"]},
    // Key-map presets Waffle Classic and KiCad-like (keymap.js loads them when chosen or saved).
    WaffleKeymapPresets: {scripts: ["shell/commands-keymap/keymap-presets.js"]},
    WaffleEngine: {scripts: ["engine-core.js"]}, // Rust/WebAssembly kernels; callers fall back to JS
    // Altium muscle memory (altium-keys.js): net highlight, pick tools, Un-Route, layer keys.
    WaffleAltiumKeys: {scripts: ["packages/onboarding-compat/altium-keys.js"], deps: ["WaffleCounterparts", "WaffleLayer"]},
    WafflePinSwap: {scripts: ["packages/pcb-editing/pin-swap.js"], css: ["packages/pcb-editing/pin-swap.css"], deps: ["WaffleUIKit","WaffleLayer","WaffleECO","WaffleConnectivity","WaffleComponentMatch"]},
    // Board core (lazy pass 2): the stack-up, via stacks, polygon pours and the rule engine are
    // large engines (pours still carry their dialog). Eager code only reaches them through optional lookups, and they
    // are prefetched once a board layout is open (see BOARD below), so editing a board has them
    // a moment after first paint. Rules pulls the other three.
    WaffleStackup: {scripts: ["packages/pcb-stackup/stackup.js"], deps: ["WaffleStackupMaterials", "WaffleImpedance"]},
    // The Layer Stack Manager dialog (stackup-ui.js) on the stack-up model.
    WaffleStackupUI: {scripts: ["packages/pcb-stackup/stackup-ui.js"], css: ["packages/pcb-stackup/stackup.css"], deps: ["WaffleStackup", "WaffleRigidFlex"]},
    WaffleViaStack: {scripts: ["packages/pcb-stackup/viastack.js"], deps: ["WaffleStackup"]},
    // The Via stack and Via templates dialogs (viastack-ui.js) on the via stack engine.
    WaffleViaStackUI: {scripts: ["packages/pcb-stackup/viastack-ui.js"], css: ["packages/pcb-stackup/viastack.css"], deps: ["WaffleViaStack", "WaffleFabProfiles"]},
    WafflePolygonPour: {scripts: ["packages/pcb-pours/polygon-pour.js"], deps: ["WafflePolygonOverlay", "WaffleGeometryCurves", "WaffleLandContours", "WafflePCBTextRich", "WaffleQueryFields", "WaffleNetIntent", "WaffleViaStack", "WafflePCBPours", "WafflePourPaint"]},
    WafflePolygonPourUI: {scripts: ["packages/pcb-pours/polygon-pour-ui.js"], css: ["packages/pcb-pours/polygon-pour.css"], deps: ["WafflePolygonPour", "WaffleJobHost", "WaffleUIKit"]},
    // The shared worker pool (worker-pool.js) that Repour All solves on.
    WaffleWorkerPool: {scripts: ["shell/loader-workers/worker-pool.js"], deps: ["WaffleFaults"]},
    WaffleLiveSchematic: {scripts: ["packages/schematic-authoring/schematic-wire.js", "packages/schematic-authoring/live-schematic.js"], deps: ["WaffleDesignWorker", "WaffleDesignQueryRecord"]},
    WaffleDesignWorker: {scripts:["shell/loader-workers/design-worker-client.js"],deps:["WaffleWorkerPool","WaffleUndoStore","WaffleJobHost"]},
    WaffleDesignWorkerSource: {scripts:["design-worker-source.js"]},
    WaffleDRCWorkerSource: {scripts:["drc-worker-source.js"]},
    WaffleFindingTable: {scripts: ["packages/drc/finding-table.js"]},
    WaffleLivePourClient: {scripts: ["packages/pcb-pours/live-pour-client.js"], deps: ["WaffleWorkerPool", "WaffleJobHost", "WaffleFindingTable"]},
    // Repour All's progress animation, fetched with the worker pool.
    WafflePourAnim: {scripts: ["packages/pcb-pours/pour-anim.js"], deps: ["WaffleMotion"]},
    // Fast pour preview (pour-preview.js) for Repour All's progress.
    WafflePourPreview: {scripts: ["packages/pcb-pours/pour-preview.js"]},
    // Rooms (multichannel boards): drawn by the editor, checked by DRC, created by ECO. Its menu
    // items and keys are stubbed below until it loads.
    WaffleRooms: {scripts: ["packages/pcb-editing/rooms.js"], deps: ["WaffleMultichannel", "WaffleComponentClasses"]}, // membership: channels and classes
    // Multichannel designs (repeated sheets; multichannel.js): channel designators, scopes and
    // the board sync. Loaded before a hierarchical project is opened (validatorsFor) and when a
    // sheet symbol appears (watchProject); its menu items and keys are stubbed below.
    WaffleMultichannel: {scripts: ["packages/schematic-authoring/multichannel.js"]},
    WaffleMultichannelUI: {scripts: ["packages/schematic-authoring/multichannel-ui.js"], deps: ["WaffleMultichannel", "WaffleRooms"]},
    WaffleSchChannels: {scripts: ["packages/schematic-authoring/channels.js"], css: ["packages/schematic-authoring/channels.css"], deps: ["WafflePlacement", "WaffleUIKit", "WaffleMotion", "WaffleSurfaceMotion"]},
    // Assembly variants (variants.js): loaded before a project with variants is opened, and when
    // the editor is idle. variants-ui.js comes with it: the status-bar switcher and the not-fitted
    // overlay install as it loads. Its menu item is stubbed below.
    WaffleVariants: {scripts: ["packages/editor-tools/variants.js", "packages/editor-tools/variants-ui.js"], css: ["packages/editor-tools/variants.css"]},
    // PDF writer and printing (pdf.js, print.js). The Path2D recorder stays eager (path-record.js).
    WafflePDF: {scripts: ["shared/pdf-fonts/pdf.js"], deps: ["WaffleStrokeFont"]},
    WafflePrint: {scripts: ["packages/fab-outputs/print.js"], deps: ["WafflePDF", "WafflePDFFonts", "WaffleFabOutputs", "WaffleSchCurves", "WaffleVariants", "WaffleNetsPanel"]},
    // The Print and Export PDF dialog and the system print (print-ui.js) on the print engine.
    WafflePrintUI: {scripts: ["packages/fab-outputs/print-ui.js"], css: ["packages/fab-outputs/print.css"], deps: ["WafflePrint"]},
    // Reports (BOM, Messages, comparisons) as PDF pages for the same print path and dialog.
    WafflePrintReport: {scripts: ["packages/fab-outputs/print-report.js"], deps: ["WafflePrintUI"]},
    WaffleNotebookOutput: {scripts:["packages/fab-outputs/notebook-output.js"]},
    // Embedded Unicode font for PDF output (vendored DejaVu Sans subset) and drawing documents
    // (Project › Add drawing…: fabrication and assembly drawings, drawing-views.js + drawing.js, the editor in drawing-ui.js).
    WafflePDFFonts: {scripts: ["shared/pdf-fonts/vendor/dejavu-sans.js", "shared/pdf-fonts/truetype.js", "shared/pdf-fonts/pdf-fonts.js"], deps: ["WaffleBase64", "WafflePDF"]},
    WaffleDrawing: {scripts: ["packages/drawings/drawing-fab.js", "packages/drawings/drawing-templates.js", "packages/drawings/drawing-views.js", "packages/drawings/drawing.js"], deps: ["WafflePrint", "WaffleStackup", "WaffleViaStack", "WaffleImpedance", "WaffleZip"]},
    WaffleDrawingUI: {scripts: ["packages/drawings/drawing-titleblock-ui.js", "packages/drawings/drawing-ui.js"], css: ["packages/drawings/drawing.css"], deps: ["WaffleDrawing", "WaffleCanvasInput", "WaffleUIKit"]},
    // Component classes (Design › Component classes…, InComponentClass rule scopes) and dynamic connectors.
    WaffleComponentClasses: {scripts: ["packages/pcb-editing/component-classes.js"]},
    WaffleComponentClassesUI: {scripts: ["packages/pcb-editing/component-classes-ui.js"], deps: ["WaffleUIKit", "WaffleComponentClasses"]},
    WaffleDynamicSymbol: {scripts: ["packages/schematic-authoring/dynamic-symbol.js"], deps: ["WaffleLibrary"]},
    WaffleQueryFields: {scripts:["packages/query/query-fields.js"],deps:["WaffleCalculationCore","WaffleNoteFields"]},
    WaffleDesignQueryParser: {scripts:["packages/query/design-query-parser.js"]},
    WaffleQueryPresentation: {scripts:["packages/query/query-presentation.js"]},
    WaffleDesignQuery: {scripts:["packages/query/design-query-parser.js","packages/query/design-query-geometry.js","packages/query/design-query-context.js","packages/query/design-query-index.js","packages/query/design-query.js"],
      deps:["WaffleDesignQueryRecord","WaffleQueryFields","WaffleQueryPresentation","WaffleEditSummary","WaffleDFA"]},
    WaffleQueryService: {scripts:["packages/query/query-service.js"],deps:["WaffleDesignQuery","WaffleQueryLint","WaffleFormat2Closure","WaffleMultichannel","WaffleQueryPresentation"]},
    WaffleQueryFieldUI: {scripts:["packages/query/query-field-ui.js"],css:["packages/query/query-field-ui.css"],deps:["WaffleQueryFields"]},
    WaffleQueryExchange: {scripts:["packages/query/query-exchange.js"], deps:["WaffleDesignQueryRecord"]},
    WaffleQueryLint: {scripts:["packages/query/query-lint.js"], deps:["WaffleDesignQuery","WaffleQueryExchange","WaffleQueryFields","WaffleNoteFields"]},
    WaffleQueryFilter: {scripts:["packages/query/query-filter.js"], deps:["WaffleQuery","WaffleQueryComplete","WaffleQueryLint"]},
    WaffleQueryComplete: {scripts: ["packages/query/query-complete.js"], css: ["packages/query/query.css"], deps: ["WaffleQueryLint"]},
    WaffleQuery: {scripts: ["packages/query/query.js"], deps: ["WaffleDesignQuery", "WaffleQueryExchange", "WaffleQueryLint"]},
    // The Filter panel, the filter applied to the canvas and the rule scope field (query-view.js) on the query language.
    WaffleQueryView: {scripts: ["packages/query/query-view.js"], css: ["packages/query/query.css"], deps: ["WaffleQuery", "WaffleQueryComplete"]},
    WaffleQueryBuilder: {scripts: ["packages/query/query-builder.js"], css: ["packages/query/query-builder.css"], deps: ["WaffleDesignQueryParser", "WaffleQueryFields"]},
    WaffleNavigatorPanel: {scripts: ["packages/editor-tools/navigator-panel.js"], css: ["packages/query/query.css"], deps: ["WaffleQueryView", "WaffleNetsPanel", "WaffleCounterparts", "WaffleLiveSchematic"]},
    WafflePCBLayerBar: {scripts: ["packages/pcb-editing/pcb-layer-bar.js"]},
    WaffleLayerSets: {scripts: ["packages/pcb-editing/layer-sets.js"], css: ["packages/query/query.css"], deps: ["WaffleStackup"]},
    WaffleNetIntent: {scripts: ["packages/insights/net-intent.js", "packages/insights/net-intent-index.js"]},
    WaffleNaming: {scripts: ["packages/insights/naming.js"], css: ["packages/insights/naming.css"], deps: ["WaffleLayer","WaffleNetIntent"]},
    WaffleSignals: {scripts: ["kernel/model/signals.js"], deps: ["WaffleNetIntent", "WaffleEditSummary"]},
    WaffleDocViews: {scripts: ["shell/navigation/doc-views.js"], css: ["shell/navigation/doc-views.css"], deps: ["WaffleSpatialMotion"]},
    WaffleRules: {scripts: ["packages/drc/rules.js", "kernel/records/project-rules.js", "packages/drc/drc-pours.js", "packages/drc/creepage.js"], deps: ["WaffleLandContours", "WaffleGeometryCurves", "WaffleNetIntent", "WaffleSignals", "WaffleAltiumRules", "WaffleDesignQueryRecord", "WaffleStackup", "WaffleViaStack", "WafflePolygonPour", "WaffleRooms", "WaffleComponentClasses", "WafflePCBDraw"]},
    WaffleRulesEditor: {scripts: ["packages/drc/rules-editor.js"], css: ["packages/drc/rules-editor.css"], deps: ["WaffleRules", "WaffleFindings", "WaffleAltiumRuleConversion", "WaffleDocViews", "WaffleNumericFields"]},
    // A board's Altium source rules as Waffle rules: the import, the Altium exporter and the Rules editor.
    WaffleAltiumRuleConversion: {scripts: ["packages/drc/altium-rule-conversion.js"], deps: ["WaffleRules", "WaffleAltiumRules", "WaffleQueryExchange"]},
    WaffleComponentFamilies: {scripts: ["packages/library/component-families.js"]},
    // Library panel, footprint wizard (+ package families) and editors (the panel opens them).
    WaffleLibraryPairing: {scripts: ["packages/library/library-pairing.js"]},
    WaffleLibrary: {scripts: ["packages/library/library-store.js", "packages/library/library-ui.js", "packages/library/library-panel.js", "packages/library/library-panel-ui.js", "packages/library/library-diff.js", "packages/library/library-families-ui.js", "packages/library/footprint-wizard.js", "packages/library/footprint-wizard-ui.js", "packages/library/footprint-packages.js", "packages/library/footprint-editor.js", "packages/library/symbol-editor.js"], css: ["shell/ui/spreadsheet.css", "packages/library/library-panel.css", "packages/library/footprint-wizard.css", "packages/library/footprint-editor.css"], deps: ["WaffleGeometryCurves", "WafflePartBody", "WaffleKiCadModels", "WaffleComponentFamilies", "WaffleLibraryPairing", "WaffleCamera", "WaffleDocViews", "WaffleSpatialMotion", "WafflePCBText", "WaffleSHA256", "WafflePCBEdit", "WaffleUIKit", "WaffleI18nCore", "WaffleLayer"]},
    WaffleGroupLibraryUI: {scripts: ["packages/group-library/group-library.js", "packages/group-library/group-library-local.js", "packages/group-library/group-library-sync.js", "packages/group-library/group-library-ui.js"], deps: ["WaffleLibrary", "WaffleNetIntent"]},
    // "New component…" in the component library dialog (editor.js showLibrary).
    WaffleLibraryEditor: {scripts: ["packages/library/library-editor.js"], css: ["packages/library/library-editor.css"], deps: ["WafflePCBText"]},
    // Recovery prompt and File › Recover… (autosave.js keeps the storage side eager).
    WaffleRecover: {scripts: ["shell/project-io-staging/recover.js"], css: ["shell/project-io-staging/recover.css"], deps: ["WaffleUIKit"]},
    WaffleRouter: {scripts: ["packages/pcb-routing/router.js", "packages/pcb-routing/diffpair.js", "packages/pcb-routing/route-feel.js", "packages/pcb-routing/drag-reroute.js"], css: ["packages/pcb-routing/route-feel.css"], deps: ["WaffleRules", "WaffleRegionLimits", "WafflePCBPours"]},
    WaffleViewConfig: {scripts: ["shell/navigation/view-config.js"], css: ["shell/navigation/view-config.css"]},
    WaffleComponentMatch: {scripts: ["packages/library/component-match.js"], deps: ["WaffleWorkerPool"]},
    WaffleECO: {scripts: ["packages/eco-netlist/eco.js"], deps: ["WaffleNetIntent", "WaffleMultichannel", "WaffleComponentMatch", "WaffleBoardEdit"]},
    WaffleECOView: {scripts: ["packages/eco-netlist/eco-view.js"], css: ["packages/eco-netlist/eco.css"], deps: ["WaffleUIKit", "WaffleECO"]},
    WaffleSyncStatus: {scripts: ["shell/navigation/sync-status.js"], css: ["shell/navigation/sync.css"], deps: ["WaffleBoardEdit"]},
    WaffleSupportPlace: {scripts: ["packages/pcb-placement/support-placement.js"], deps: ["WaffleNetIntent", "WafflePCBDraw", "WaffleBoardEdit", "WaffleRegionLimits"]},
    // The placement card and the Placement role in Properties (support-placement-ui.js) on the support placement engine.
    WaffleSupportPlaceUI: {scripts: ["packages/pcb-placement/support-placement-ui.js"], css: ["packages/pcb-placement/support-placement.css"], deps: ["WaffleSupportPlace"]},
    WaffleArrange: {scripts: ["packages/pcb-placement/arrange.js"], deps: ["WafflePCBDraw", "WaffleBoardEdit"]},
    WaffleAnnotate: {scripts: ["packages/annotate/annotate.js"], css: ["packages/annotate/annotate.css"], deps: ["WaffleECOView", "WaffleMentionsParse"]},
    WaffleAutorouter: {scripts: ["packages/pcb-autorouter/autorouter.js", "packages/pcb-autorouter/fanout.js", "packages/pcb-autorouter/autorouter-jobs.js"], css: ["packages/pcb-autorouter/autorouter.css"], deps: ["WaffleRules", "WaffleRegionLimits", "WaffleConnectivity", "WaffleJobHost"]},
    WaffleFabProfiles: {scripts: ["packages/fab-outputs/fab-profiles.js"], deps: ["WaffleRules", "WaffleFabPresetsJLCPCB"]},
    WaffleFabProfilesUI: {scripts: ["packages/fab-outputs/fab-profiles-ui.js"], css: ["packages/fab-outputs/fab-profiles-ui.css"], deps: ["WaffleFabProfiles", "WaffleUIKit"]},
    WaffleViaStubs: {scripts: ["packages/pcb-stackup/via-stubs.js"], css: ["packages/pcb-stackup/via-stubs.css"], deps: ["WaffleRules"]},
    WaffleRuleSets: {scripts: ["packages/drc/rule-sets.js"], css: ["packages/drc/rule-sets.css"], deps: ["WaffleFabProfiles", "WaffleRuleGroups"]},
    WaffleRuleGroups: {scripts: ["packages/drc/rule-groups.js"], css: ["shell/ui/rule-set-lists.css", "packages/drc/rule-groups.css"], deps: ["WaffleRules"]},
    WaffleZClearance: {scripts: ["packages/drc/z-clearance.js"], deps: ["WaffleRules", "WaffleStackup"]},
    WaffleSameNetClearance: {scripts: ["packages/drc/same-net-clearance.js"], deps: ["WaffleRules"]},
    WaffleMoreRules: {scripts: ["packages/drc/more-rules.js"], deps: ["WaffleRules", "WaffleMaskOpenings"]},
    WaffleTestpointManager: {scripts: ["packages/drc/testpoint-manager.js"], deps: ["WaffleRules", "WaffleMoreRules", "WaffleUIKit"]},
    WaffleDRC: {scripts: ["packages/drc/drc.js"], deps: ["WaffleConnectivity", "WaffleImpedance", "WaffleRules", "WafflePCBDraw", "WaffleZClearance", "WaffleSameNetClearance", "WaffleMoreRules", "WaffleFlexDRC", "WafflePCBTextRich", "WaffleMaskOpenings"]},
    // DFA spacing matrix (dfa.js): the dfaSpacing DRC rule and the live placement overlay.
    WaffleDFA: {scripts: ["packages/dfm-dfa/dfa.js"], deps: ["WaffleDesignQueryRecord"]},
    WaffleViaFence: {scripts: ["packages/pcb-editing/via-fence.js"], deps: ["WaffleRouter", "WaffleBoardShapeAuthoring"]},
    WaffleViaFenceUI: {scripts: ["packages/pcb-editing/via-fence-ui.js"], css: ["packages/pcb-editing/via-fence.css"], deps: ["WaffleViaFence"]},
    WaffleProposal: {scripts: ["kernel/transactions/proposal.js"]},
    WaffleButter: {scripts: ["shell/commands-keymap/command-broker.js"]},
    WaffleDrop: {scripts: ["shell/project-io-staging/drop-receiver.js"]},
    WaffleDropData: {scripts: ["packages/automation/drop-data.js"], deps:["WaffleDrop","WaffleWidgetCatalogue","WaffleTableExchange"]},
    WaffleDropEditor: {scripts: ["packages/editor-tools/drop-editor.js"], deps:["WaffleDrop"]},
    WaffleButterCatalog: {scripts: ["butter-catalog.js"]},
    WaffleButterEditor: {scripts: ["shell/commands-keymap/editor-command-host.js"], deps: ["WaffleButter", "WaffleButterCatalog"]},
    WaffleAIProvidersDesktop: {scripts:["packages/ai-assistant/ai-provider-desktop.js"], deps:["WaffleExtensions","WaffleLinkRecord","WaffleAbout"]},
    WaffleWindowWorkspace: {scripts: ["shell/project-io-staging/window-workspace.js"]},
    WaffleProjectWindowClient: {scripts: ["shell/project-io-staging/project-window-client.js"], deps:["WaffleWindowWorkspace"]},
    WaffleAI: {scripts: ["packages/ai-assistant/ai.js"], deps: ["WaffleProposal", "WaffleUIKit", "WafflePCBEdit", "WaffleSchPlace"]},
    WaffleIntelUI: {scripts: ["shell/workbench/workspace-tools.js"], css: ["shell/workbench/workspace-tools.css"], deps: ["WaffleQueryPresentation"]},
    WaffleNDJSONStream: {scripts: ["shared/parsers/ndjson-stream.js"]},
    WaffleCLIAdapters: {scripts: ["packages/ai-assistant/cli-adapters.js"], deps: ["WaffleAgentTools", "WaffleAgentBrief"]},
    WaffleAgentBrief: {scripts: ["packages/ai-assistant/agent-brief.js"], deps: ["WaffleAgentSteps"]},
    WaffleAgentOverlay: {scripts: ["packages/ai-assistant/agent-overlay.js"], deps: ["WaffleLandContours", "WaffleSchFields", "WaffleSplitFollow"]},
    WaffleAgentTools: {scripts: ["packages/ai-assistant/agent-tool-list.js", "packages/ai-assistant/agent-tools.js"], deps: ["WaffleButter"]},
    WaffleAgentDraft: {scripts: ["packages/ai-assistant/agent-draft.js"], deps: ["WaffleAgentTools", "WaffleDesignSession", "WaffleAgentSteps"]},
    WaffleAgentBridge: {scripts: ["packages/ai-assistant/agent-mcp-bridge.js"], deps: ["WaffleBase64", "WaffleProposal", "WaffleAgentArtifact", "WaffleAgentTools", "WaffleAgentSteps", "WaffleAgentProblems"]},
    WaffleAgentProblems: {scripts: ["packages/ai-assistant/agent-problems.js"], deps: ["WaffleFindings", "WaffleDraftTitles"]},
    WaffleDraftTitles: {scripts: ["packages/ai-assistant/draft-titles.js"]},
    WaffleAgentWidgetKit: {scripts: ["packages/ai-assistant/agent-widget-kit.js"]},
    WaffleAgentArtifact: {scripts: ["packages/library/generic-parts.js", "packages/ai-assistant/agent-artifact.js"], deps: ["WaffleUIKit", "WaffleToolSurface", "WaffleAgentWidgetKit", "WaffleAgentView", "WaffleAgentAccessUI"]},
    WaffleAgentStore: {scripts: ["packages/ai-assistant/agent-store.js"]},
    WaffleAgentSnip: {scripts: ["packages/ai-assistant/agent-snip.js"], deps: ["WaffleUIKit", "WaffleAgentOverlay", "WafflePCBPours", "WaffleGeometryCurves"]},
    WaffleAgentAccessUI: {scripts: ["packages/ai-assistant/agent-access-ui.js"], deps: ["WaffleUIKit", "WaffleIntelUI", "WaffleAgentView"]},
    WaffleChangeTitles: {scripts: ["packages/library/generic-parts.js", "packages/ai-assistant/change-titles.js"], deps: ["WaffleProposal"]},
    WaffleAgentSteps: {scripts: ["packages/ai-assistant/agent-steps.js"], deps: ["WaffleProposal", "WaffleChangeTitles"]},
    WaffleAgentView: {scripts: ["packages/ai-assistant/agent-view.js"], deps: ["WaffleUIKit", "WaffleIntelUI", "WaffleAgentOverlay", "WaffleMessages", "WaffleAgentSteps", "WaffleAgentTools", "WaffleDraftTitles"]},
    WaffleAgentChange: {scripts: ["packages/ai-assistant/agent-change.js"], deps: ["WaffleIntelUI", "WaffleAgentOverlay", "WaffleAgentView", "WaffleAgentSteps"]},
    WaffleAskUI: {scripts: ["packages/ai-assistant/ai-ui.js"], css: ["shell/workbench/workspace-tools.css", "shell/ui/conversation.css", "packages/ai-assistant/ai-workbench.css"], deps: ["WaffleUIKit", "WaffleToolSurface", "WaffleLayer", "WaffleIntelUI", "WaffleNDJSONStream", "WaffleCLIAdapters", "WaffleAgentBrief", "WaffleAgentOverlay", "WaffleAgentBridge", "WaffleAgentArtifact", "WaffleAgentStore", "WaffleAgentSnip", "WaffleAgentAccessUI", "WaffleAgentView", "WaffleAgentChange"]},
    WaffleSchematicOutput: {scripts: ["packages/fab-outputs/schematic-output.js"], deps: ["WaffleSchCurves"]},
    WaffleKiCad: {scripts: ["packages/import-export-kicad/kicad-footprint.js", "packages/import-export-kicad/kicad-export.js", "packages/import-export-kicad/kicad-schematic.js", "packages/import-export-kicad/kicad-library-export.js"], deps: ["WafflePartBody", "WaffleFlexTransfer", "WaffleRigidFlex", "WaffleKiCadRecords", "WaffleKiCadCopper", "WaffleSexpr", "WaffleSchematicOutput", "WaffleDesignQueryParser", "WaffleRules", "WaffleMaskOpenings", "WafflePCBDraw", "WaffleZip", "WafflePCBTextRich", "WafflePolygonPour"]},
    WaffleRevisionReview: {scripts: ["packages/review/revision-review.js", "packages/review/revision-present.js", "packages/review/revision-geometry.js", "packages/review/revision-panel.js"], css: ["packages/review/revision.css"], deps: ["WaffleDiff", "WaffleLandContours", "WaffleUIKit"]},
    WaffleDesignReview: {scripts: ["packages/review/design-review.js"], css: ["packages/fab-outputs/fab-outputs.css", "packages/review/design-review.css"], deps: ["WaffleTranslatorClient", "WaffleZip", "WaffleSchematicOutput", "WaffleConnectivity", "WaffleUIKit"]},
    WaffleZip: {scripts: ["shared/encoding-crypto/zip.js"], deps: ["WaffleBase64"]},
    WaffleZipDeflate: {scripts: ["shared/encoding-crypto/vendor/zipjs-deflate.js"]},
    WaffleDeflateRaw: {scripts: ["shared/encoding-crypto/deflate-raw.js"], deps: ["WaffleZip", "WaffleZipDeflate"]},
    WaffleFormat2Models: {scripts: ["kernel/format2/format-2-models.js"], deps: ["WaffleBase64", "WaffleZip", "WaffleZipDeflate", "WaffleSourceFile"]},
    WaffleBOM: {scripts: ["packages/bom/part-choices.js", "packages/bom/bom.js", "packages/bom/bom-optimiser.js"], css: ["shell/ui/spreadsheet.css", "packages/bom/bom.css", "packages/bom/bom-optimiser.css"], deps: ["WaffleZip", "WaffleVariants", "WaffleMultichannel", "WaffleUIKit"]},
    // The Bill of Materials dialog (bom-ui.js); the collector and exports are WaffleBOM.
    WaffleBOMUI: {scripts: ["packages/bom/bom-ui.js"], deps: ["WaffleBOM"]},
    WafflePartBody: {scripts: ["packages/mcad-dxf/part-body.js"], deps: ["WaffleZip", "WaffleBoardShapeSources", "WaffleGeometryCurves"]},
    WafflePartModels: {scripts: ["packages/mcad-dxf/part-models.js", "packages/mcad-dxf/part-files.js"], deps: ["WafflePartBody", "WaffleZip", "WaffleRules"]},
    WaffleSTEP: {scripts: ["packages/mcad-dxf/step-solids.js", "packages/mcad-dxf/step-export.js"], css: ["packages/fab-outputs/fab-outputs.css"], deps: ["WafflePartBody", "WaffleBase64", "WaffleZip", "WaffleRigidFlex", "WaffleVariants", "WaffleBoardShapeSources", "WaffleGeometryMaterial", "WafflePolygonPour", "WaffleSTEPImport"]},
    // STEP component models for the 3D view (step-import.js: bounded reader and tessellator, run in a
    // worker) and 3D component clearance (collision-3d.js: the componentClearance rule, 3D view collisions).
    WaffleSTEPImport: {scripts: ["packages/mcad-dxf/step-triangulation.js", "packages/mcad-dxf/step-curves.js", "packages/mcad-dxf/step-import.js"]},
    WaffleSTEPJobs: {scripts: ["packages/mcad-dxf/step-jobs.js"], deps: ["WaffleSTEP", "WaffleJobHost"]},
    WaffleCollision3D: {scripts: ["packages/view3d/mesh-distance.js", "packages/view3d/collision-3d.js"], deps: ["WaffleSTEP", "WaffleFlexFold", "WaffleSTEPImport"]},
    WaffleMaskOpenings: {scripts: ["kernel/geometry/mask-openings.js"], deps: ["WaffleRules", "WaffleViaStack"]},
    WafflePickAndPlace: {scripts: ["packages/fab-outputs/pick-and-place.js"]},
    WaffleFabOutputs: {scripts: ["packages/fab-outputs/fab-outputs.js", "packages/fab-outputs/fab-outputs-ui.js"], css: ["packages/fab-outputs/fab-outputs.css"], deps: ["WaffleBoardShapeSources", "WaffleZip", "WaffleVariants", "WaffleBOM", "WaffleRigidFlex", "WaffleSTEP", "WaffleResolvedGeometry", "WafflePolygonPour", "WafflePickAndPlace"]},
    WaffleIPC356: {scripts: ["packages/fab-outputs/ipc356.js"], deps: ["WaffleFabOutputs"]},
    WaffleGerberComponents: {scripts: ["packages/fab-outputs/gerber-components.js"], deps: ["WaffleFabOutputs", "WafflePartBody"]},
    WaffleLogo: {scripts: ["packages/editor-tools/logo-creator.js"], deps: ["WaffleVectorize", "WaffleBoardMarks"]},
    WaffleBoardMarks: {scripts: ["packages/editor-tools/board-marks.js"]},
    WaffleMessages: {scripts: ["shell/problems-diagnostics/messages.js"], css: ["packages/erc/erc.css"], deps: ["WaffleSpatialMotion", "WaffleFindings", "WaffleLayer"]},
    WaffleChecks: {scripts: ["shell/problems-diagnostics/problem-marks.js", "shell/problems-diagnostics/checks.js", "packages/erc/erc-live.js", "packages/drc/drc-live.js", "packages/dfm-dfa/dfm-live.js", "packages/schematic-authoring/sch-markers.js", "packages/eco-netlist/eco-findings.js", "packages/cross-checks/checks-cross.js", "shell/problems-diagnostics/problem-hover.js"], deps: ["WaffleCanvasHover", "WaffleDRCFindings", "WaffleERCFindings", "WaffleDFMFindings", "WaffleInsightsFindings", "WaffleCrossFindings"]},
    WaffleERC: {scripts: ["packages/erc/erc.js"], deps: ["WaffleMessages", "WaffleMultichannel"]},
    WaffleERCUI: {scripts: ["packages/erc/erc-ui.js"], deps: ["WaffleERC", "WaffleMessages"]},
    WaffleNoteFields: {scripts: ["kernel/records/note-fields.js"]},
    WaffleMentionsParse: {scripts: ["shared/encoding-crypto/mentions-parse.js"]},
    WaffleMentions: {scripts: ["packages/notebook-authoring/mentions.js"], css: ["packages/notebook-authoring/mentions.css"], deps: ["WaffleMentionsParse", "WaffleNoteFields", "WaffleLinkRecord"]},
    WaffleCalculationIntent: {scripts: ["packages/calculations/calculation-intent.js"]},
    WaffleCalculationCore: {scripts: ["packages/calculations/calculation-core.js"], deps: ["WaffleCalculationIntent"]},
    WafflePreferredValues: {scripts: ["shared/engineering-constants/preferred-values.js"]},
    WaffleElectricalMaterial: {scripts: ["shared/engineering-constants/electrical-material.js"]},
    WaffleCalc: {scripts: ["packages/calculators/calculators.js"], deps: ["WafflePreferredValues", "WaffleElectricalMaterial"]},
    WaffleCalculationHelpers: {scripts: ["packages/calculations/calculation-helpers.js"], deps: ["WafflePreferredValues"]},
    WaffleCalculationRecords: {scripts: ["kernel/records/calculation-records.js"], deps: ["WaffleNoteFields"]},
    WaffleCalculationActions: {scripts: ["packages/calculations/calculation-actions.js"], deps: ["WaffleCalculationCore", "WaffleNoteFields"]},
    WaffleCalculationChecks: {scripts: ["packages/calculations/calculation-checks.js"], css: ["packages/calculations/calculation-checks.css"], deps: ["WaffleCalculationRecords", "WaffleDesignQueryRecord", "WaffleFindings"]},
    WaffleNumericFields: {scripts: ["packages/calculations/numeric-fields.js"], deps: ["WaffleCalculations"]},
    WaffleCalculationWorkerSource: {scripts: ["calculation-worker-source.js"]},
    WaffleCalculationDesign: {scripts: ["packages/calculations/calculation-graph.js", "packages/calculations/calculation-design.js"],
      deps: ["WaffleCalculationCore", "WaffleCalculationHelpers", "WaffleCalculationChecks", "WaffleNoteFields", "WaffleQueryFields"]},
    WaffleCalculations: {scripts: ["packages/calculations/calculations.js"], deps: ["WaffleCalculationDesign", "WaffleCalculationActions", "WaffleWorkerPool"]},
    WaffleCalculationDisplay: {scripts: ["packages/calculations/calculation-display.js"], deps: ["WaffleCalculationRecords"]},
    WaffleCalculationSheet: {scripts: ["packages/calculations/calculation-sheet.js"], css: ["packages/calculations/calculation-sheet.css"],
      deps: ["WaffleCalculations", "WaffleCalculationDisplay", "WaffleRules", "WaffleMentions"]},
    WaffleSwap: {scripts: ["packages/library/component-swap.js"], deps: ["WaffleBoardEdit"]},
    WaffleExtensionPaletteDeclarations: {scripts:["shell/extension-host/extension-palette-declarations.js"]},
    WaffleExtensionPalette: {scripts:["shell/extension-host/extension-palette.js"],deps:["WaffleExtensionPaletteDeclarations"]},
    WaffleExtensions: {scripts: ["kernel/runtime/atrium-api.js", "extensions/manifests.js", "packages/history-diff-merge/diff-props.js", "shell/project-io-staging/external-tools.js", "shell/extension-host/extensions.js", "shell/extension-host/extension-page.js", "shell/commands-keymap/scripting.js"], css: ["packages/history-diff-merge/diff-props.css", "shell/extension-host/extensions.css"], deps: ["WaffleAPICalls", "WaffleProposal", "WaffleMultichannel", "WaffleSHA256", "WaffleBase64", "WafflePCBEdit"]},
    WaffleTeardrops: {scripts: ["packages/pcb-editing/teardrops.js"], deps: ["WaffleRouter"]},
    WaffleAbout: {scripts: ["third-party.js", "shell/workbench/about.js"], deps: ["WaffleCanvasGPUPref"]},
    WaffleInputDiagnostics: {scripts:["shell/canvas-host/input-diagnostics.js"]},
    WafflePerformanceDiagnostics: {scripts:["shell/problems-diagnostics/performance-diagnostics.js"], deps:["WaffleTrace"]},
    WaffleFrameMonitor: {scripts:["shell/canvas-host/frame-monitor.js"], deps:["WafflePerformanceDiagnostics"]},
    WaffleUpdate: {scripts: ["shell/workbench/update-check.js"], css: ["shell/workbench/compat.css"]},
    WafflePCBDraw: {scripts: ["packages/pcb-editing/pcb-draw.js"], deps: ["WaffleGeometryCurves", "WaffleLandContours", "WaffleDesignators", "WafflePCBText"]},
    WafflePCBDrawUI: {scripts: ["packages/pcb-editing/pcb-draw-ui.js"], css: ["packages/pcb-editing/pcb-draw.css"], deps: ["WafflePCBDraw", "WaffleRigidFlex"]},
    // Panelization (Tools › Panelize…): panel documents, panel outputs and order notes.
    WafflePanel: {scripts: ["packages/panelize/panel-geometry.js", "packages/panelize/panel.js"], css: ["packages/panelize/panel.css"], deps: ["WaffleFabOutputs", "WaffleFabProfiles", "WaffleBoardEdit"]},
    // Panelize dialog, canvas handles and the panel Properties panel (panel.js loads it on first use).
    WafflePanelUI: {scripts: ["packages/panelize/panel-ui.js"], css: ["packages/panelize/panel.css"], deps: ["WafflePanel", "WaffleCanvasInput"]}
  };
  // Other globals defined by a module's files.
  const ALIAS = {WaffleDiffPair: "WaffleRouter", WaffleRouteFeel: "WaffleRouter", WaffleDragReroute: "WaffleRouter", WaffleFanout: "WaffleAutorouter", WaffleAPI: "WaffleExtensions", WaffleScripting: "WaffleExtensions",
    WaffleExternalTools: "WaffleExtensions",
    WaffleBuiltinExtensionManifests: "WaffleExtensions", WaffleKiCadSchematic: "WaffleKiCad", WaffleKiCadLibraryExport: "WaffleKiCad", WaffleKiCadFootprint: "WaffleKiCad", WaffleBOMOptimiser: "WaffleBOM",
    WaffleRevisionPresent: "WaffleRevisionReview", WaffleRevisionGeometry: "WaffleRevisionReview", WaffleRevisionPanel: "WaffleRevisionReview",
    WaffleBoardShape: "WaffleBoardShapeAuthoring",
    WaffleSCH: "WaffleImport", WafflePCB: "WaffleImport", WaffleAltiumLibraryExport: "WaffleAltiumExport",
    WaffleSchPatch: "WaffleImport", WafflePCBPatch: "WaffleImport", WaffleSourceCopy: "WaffleImport",
    WaffleKiCadImport: "WaffleImportFormats", WaffleLibraryImportKiCad: "WaffleImportFormats", WaffleLibrarySources: "WaffleLibrarySourcesUI", WaffleEagleImport: "WaffleImportFormats", WaffleEasyEDALog: "WaffleImportFormats", WaffleEasyEDAImport: "WaffleImportFormats", WaffleEasyEDAPro: "WaffleImportFormats", WaffleOrcadRecords: "WaffleImportFormats", WaffleOrcadCis: "WaffleImportFormats", WaffleOrcadImport: "WaffleImportFormats",
    WaffleLibraryPanelUI: "WaffleLibrary", WaffleFootprintWizard: "WaffleLibrary", WaffleFootprintWizardUI: "WaffleLibrary", WaffleFootprintEditor: "WaffleLibrary", WaffleSymbolEditor: "WaffleLibrary"};
  // The global each file defines; a file whose global already exists is never injected.
  const DEFINES = {"kernel/geometry/resolved-geometry-curves.js": "WaffleGeometryCurves", "shared/encoding-crypto/vendor/cfb.min.js": "CFB", "packages/import-export-altium/sch-import.js": "WaffleSCH", "packages/import-export-altium/pcb-import.js": "WafflePCB", "shared/encoding-crypto/sha256.js": "WaffleSHA256", "kernel/format2/source-file.js": "WaffleSourceFile",
    "packages/import-export-altium/net-case.js": "WaffleAltiumNetCase", "packages/import-export-altium/sch-patch.js": "WaffleSchPatch", "packages/import-export-altium/pcb-patch.js": "WafflePCBPatch", "packages/translator-worker/source-copy.js": "WaffleSourceCopy", "worker-source.js": "WaffleImportWorkerSource",
    "packages/mcad-dxf/step-export.js": "WaffleSTEP", "packages/mcad-dxf/step-triangulation.js": "WaffleSTEPTriangulation", "packages/mcad-dxf/step-import.js": "WaffleSTEPImport", "packages/import-export-altium/altium-library-export.js": "WaffleAltiumLibraryExport", "packages/import-export-altium/altium-export.js": "WaffleAltiumExport", "shared/parsers/sexpr.js": "WaffleSexpr", "packages/translator-worker/import-formats.js": "WaffleImportFormats", "packages/import-export-kicad/import-kicad.js": "WaffleKiCadImport", "packages/import-export-eagle-easyeda/import-eagle.js": "WaffleEagleImport", "packages/import-export-eagle-easyeda/import-easyeda-log.js": "WaffleEasyEDALog", "packages/import-export-eagle-easyeda/import-easyeda.js": "WaffleEasyEDAImport", "packages/import-export-eagle-easyeda/import-easyeda-pro.js": "WaffleEasyEDAPro", "packages/import-export-orcad/orcad-records.js": "WaffleOrcadRecords", "packages/import-export-orcad/orcad-cis.js": "WaffleOrcadCis", "packages/import-export-orcad/import-orcad.js": "WaffleOrcadImport", "packages/import-export-kicad/library-import-kicad.js": "WaffleLibraryImportKiCad", "packages/library/library-sources.js": "WaffleLibrarySources",
    "packages/translator-worker/import-worker-client.js": "WaffleImport", "packages/translator-worker/translator-jobs.js": "WaffleTranslatorClient", "packages/pcb-routing/router.js": "WaffleRouter", "packages/pcb-routing/diffpair.js": "WaffleDiffPair", "packages/pcb-routing/route-feel.js": "WaffleRouteFeel", "packages/pcb-autorouter/autorouter.js": "WaffleAutorouter",
    "packages/pcb-autorouter/fanout.js": "WaffleFanout", "packages/pcb-autorouter/autorouter-jobs.js": "WaffleAutorouterJobs", "packages/ai-assistant/ai.js": "WaffleAI", "packages/import-export-kicad/kicad-footprint.js": "WaffleKiCadFootprint", "packages/import-export-kicad/kicad-export.js": "WaffleKiCad",
    "packages/import-export-kicad/kicad-schematic.js": "WaffleKiCadSchematic", "packages/import-export-kicad/kicad-library-export.js": "WaffleKiCadLibraryExport", "packages/review/revision-review.js": "WaffleRevisionReview", "packages/review/revision-present.js": "WaffleRevisionPresent",
    "packages/review/revision-geometry.js": "WaffleRevisionGeometry", "packages/review/revision-panel.js": "WaffleRevisionPanel", "packages/bom/bom.js": "WaffleBOM", "packages/bom/bom-optimiser.js": "WaffleBOMOptimiser",
    "packages/editor-tools/variants.js": "WaffleVariants", "packages/editor-tools/variants-ui.js": "WaffleVariantsUI",
    "shell/project-io-staging/external-tools.js": "WaffleExternalTools",
    "kernel/runtime/atrium-api.js": "WaffleAPI", "extensions/manifests.js": "WaffleBuiltinExtensionManifests", "shell/extension-host/extension-palette.js": "WaffleExtensionPalette", "shell/extension-host/extensions.js": "WaffleExtensions", "shell/commands-keymap/scripting.js": "WaffleScripting",
    "packages/library/library-panel.js": "WaffleLibrary", "packages/library/library-panel-ui.js": "WaffleLibraryPanelUI", "packages/library/footprint-wizard.js": "WaffleFootprintWizard", "packages/library/footprint-wizard-ui.js": "WaffleFootprintWizardUI", "packages/library/footprint-editor.js": "WaffleFootprintEditor", "packages/library/symbol-editor.js": "WaffleSymbolEditor", "packages/library/generic-parts.js": "WaffleGenericParts", "packages/editor-tools/palette-actions.js": "WafflePaletteActions", "packages/insights/net-intent.js": "WaffleNetIntent", "packages/insights/net-intent-index.js": "WaffleNetIntentIndex"};
  for (const [name, m] of Object.entries(MODULES)) if (m.scripts.length === 1) DEFINES[m.scripts[0]] ??= name;
  Object.assign(DEFINES, {"kernel/journal/fixed-journal.js": "WaffleFixedJournal", "kernel/journal/journal-diff.js": "WaffleJournalDiff", "kernel/journal/journal.js": "WaffleJournal", "kernel/transactions/undo-store.js": "WaffleUndoStore", "shell/problems-diagnostics/checks.js": "WaffleChecks", "shell/problems-diagnostics/problem-marks.js": "WaffleProblemMarks", "packages/schematic-authoring/sch-markers.js": "WaffleSchMarkers", "packages/eco-netlist/eco-findings.js": "WaffleECOFindings", "packages/drc/rules.js": "WaffleRules", "kernel/records/project-rules.js": "WaffleProjectRules", "packages/drc/drc-pours.js": "WaffleDRCPours", "packages/drc/creepage.js": "WaffleCreepage", "packages/erc/erc-live.js": "WaffleERCLive", "packages/drc/drc-live.js": "WaffleDRCLive", "packages/dfm-dfa/dfm-live.js": "WaffleDFMLive", "packages/cross-checks/checks-cross.js": "WaffleChecksCross", "shared/adaptive/adaptive-stats.js": "WaffleAdaptiveStats", "shell/workbench/adaptive.js": "WaffleAdaptive", "shared/pdf-fonts/vendor/dejavu-sans.js": "WaffleFontDejaVuSans", "shared/pdf-fonts/truetype.js": "WaffleTrueType", "shared/pdf-fonts/pdf-fonts.js": "WafflePDFFonts", "packages/drawings/drawing-fab.js": "WaffleDrawingFab", "packages/drawings/drawing-templates.js": "WaffleDrawingTemplates", "packages/drawings/drawing-views.js": "WaffleDrawingViews", "packages/drawings/drawing-titleblock-ui.js": "WaffleDrawingTitleBlockUI", "packages/drawings/drawing.js": "WaffleDrawing"});
  Object.assign(ALIAS, {WaffleJournal: "WaffleUndoStore", WaffleJournalDiff: "WaffleUndoStore", WaffleProjectSelection: "WaffleRevisionStore", WaffleDrawingFab: "WaffleDrawing", WaffleDrawingTemplates: "WaffleDrawing", WaffleDrawingViews: "WaffleDrawing", WaffleDrawingTitleBlockUI: "WaffleDrawingUI", WaffleFontDejaVuSans: "WafflePDFFonts"});

  // Editor action -> modules it needs. {pcb:[...]} limits the need to one document kind.
  const ACTIONS = {}, builtinEntries = new WeakSet();
  let registeringBuiltins = true;
  const on = (names, ...actions) => { builtinEntries.add(names); for (const a of actions) ACTIONS[a] = names; };
  on(["WaffleAbout"], "about", "licenses");
  on(["WaffleActiveBarMenu"], "customise-active-bar");
  on(["WaffleStatusBar"], "customise-status-bar");
  on(["WaffleCrossProbe"], "cross-probe", "cross-select", "context-menu");
  on(["WaffleNetsPanel"], "net-colours");
  on(["WaffleNetsPanel", "WaffleNetsTable"], "nets-panel", "net-properties");
  on({schematic:["WaffleWireEdit"]}, "route", "junction", "split-wire");
  on({pcb: ["WaffleCanvasGPU"], schematic: ["WaffleCanvasGPUSchematic"]}, "gpu-renderer");
  on(["WaffleCrossProbe", "WaffleContextMenu"], "highlight-net");
  on(["WaffleContextMenu"], "drc-fix", "drc-explain", "drc-ignore", "drc-waive", "close-project", "add-existing", "reveal-project");
  on(["WaffleInputDiagnostics"],"input-diagnostics");
  on(["WaffleFrameMonitor"],"frame-monitor");
  on(["WaffleUIGallery"],"ui-gallery");
  on(["WaffleUpdate"], "check-updates");
  on(["WaffleZClearance"], "z-clearance-overlay");
  on(["WaffleTestpointManager"], "testpoint-manager");
  on(["WafflePCBDrawUI"], "pcb-pad", "pcb-fill", "pcb-region", "pcb-polygon", "pcb-keepout-track", "pcb-keepout-arc", "pcb-keepout-fill", "pcb-keepout-region",
    "pcb-line", "pcb-arc-center", "pcb-arc-edge", "pcb-arc-3pt", "pcb-dim-linear", "pcb-dim-aligned", "pcb-dim-radial", "pcb-dim-angular",
    "measure-primitives", "measure-selected", "polygon-pour");
  on(["WafflePCBDrawUI", "WafflePolygonPour"], "pcb-pour-cutout");
  on(["WafflePCBDrawUI", "WafflePolygonPour", "WafflePCBEdit", "WaffleRules"], "polygon-slice", "polygon-combine", "polygon-subtract");
  on(["WafflePCBDrawUI","WaffleBoardShapeEditing"], "board-edit-vertices", "board-cutout-rect", "board-cutout-poly");
  on(["WafflePCBDrawUI","WaffleRooms"], "room-rect", "room-poly", "room-edit-vertices");
  on(["WaffleAnnotate"], "annotate", "annotate-quiet", "annotate-force", "annotate-reset");
  on(["WafflePrintUI"], "print", "export-pdf");
  on(["WaffleCalculationSheet"], "sch-calculation");
  on(["WaffleDrawingUI"], "add-drawing", "drawing-view", "drawing-dim-linear", "drawing-dim-radial", "drawing-dim-ordinate", "drawing-callout", "drawing-sheet");
  // Drawing follow-ups: section and detail views, break lines, tables, sheet text and lines.
  on(["WaffleDrawingUI"], "drawing-section", "drawing-detail", "drawing-break", "drawing-table", "drawing-text", "drawing-line", "drawing-title-block", "drawing-templates", "drawing-export-svg");
  on(["WaffleVariants"], "variants");
  // Board revisions (revisions.js) and their dialog, chip and banner (revisions-ui.js).
  // A revision's snapshot is the native files of its design: the folder writer and reader, and their upgrades.
  register("WaffleRevisionStore", {scripts: ["kernel/format2/format-2-upgrades.js", "kernel/model/revision-store.js"], deps: ["WaffleSHA256", "WaffleFormat2Closure", "WaffleTranslatorProvenance"]});
  register("WaffleRevisions", {scripts: ["packages/history-diff-merge/revisions.js"], deps: ["WaffleRevisionStore"]});
  // Product assemblies: pure findings adapter (depends only on WaffleFindings, never pulls WaffleAssemblySource),
  // and the boards of other projects a product is made of (assembly.js).
  register("WaffleAssemblyFindings", {scripts: ["packages/assemblies/assembly-findings.js"], deps: ["WaffleFindings"]});
  register("WaffleAssembly", {scripts: ["packages/assemblies/assembly-cable.js", "packages/assemblies/assembly-rows.js", "packages/assemblies/assembly-tree.js", "packages/assemblies/assembly.js"], deps: ["WaffleRevisionStore", "WaffleVariants", "WaffleMultichannel", "WaffleERC", "WaffleMaskOpenings", "WaffleNetIntent", "WaffleAssemblyFindings", "WaffleWaivers"]});
  register("WaffleAssemblyFit", {scripts: ["packages/assemblies/assembly-cable-route.js", "packages/assemblies/assembly-fit.js"], deps: ["WaffleAssembly", "WaffleCollision3D"]});
  register("WaffleAssemblyStep", {scripts: ["packages/assemblies/assembly-step.js"], deps: ["WaffleAssemblyFit", "WaffleSTEP"]});
  // The Assembly tab: its boards wait in a worker (assembly-jobs.js), and its 3D view and connector face load when shown.
  register("WaffleAssemblyJobs", {scripts: ["packages/assemblies/assembly-jobs.js"], deps: ["WaffleAssembly", "WaffleAssemblyFindings", "WaffleWaivers", "WaffleJobs"]});
  register("WaffleAssemblySource", {scripts: ["packages/assemblies/assembly-source.js"], deps: ["WaffleAssemblyJobs", "WaffleJobHost", "WaffleTranslatorClient"]});
  register("WaffleAssemblyLive", {scripts: ["packages/assemblies/assembly-live.js"], deps: ["WaffleChecks", "WaffleAssemblySource", "WaffleAssemblyFindings"]});
  register("WaffleAssemblyFace", {scripts: ["packages/assemblies/assembly-face.js"]});
  register("WaffleAssemblyForm", {scripts: ["packages/assemblies/assembly-form.js"], deps: ["WaffleUIKit", "WaffleFindings"]});
  register("WaffleAssembly3D", {scripts: ["packages/assemblies/assembly-3d.js"], deps: ["Waffle3D", "WaffleAssemblyForm", "WaffleAssemblyJobs"]});
  register("WaffleAssemblyVariantsView", {scripts: ["packages/assemblies/assembly-variants-view.js"], deps: ["WaffleAssemblyForm"]});
  register("WaffleAssemblyDialogs", {scripts: ["packages/assemblies/assembly-release-dialog.js", "packages/assemblies/assembly-dialogs.js"], deps: ["WaffleAssembly", "WaffleAssemblyFace", "WaffleAssemblyForm"]}, ["publish-interface"]);
  register("WaffleAssemblyUI", {scripts: ["packages/assemblies/assembly-overview.js", "packages/assemblies/assembly-view.js", "packages/assemblies/assembly-ui.js"], css: ["packages/assemblies/assembly.css"], deps: ["WaffleAssemblySource", "WaffleAssemblyFace", "WaffleDocViews", "WaffleAssemblyForm"]},
    ["assembly", "assembly-add-board", "assembly-connect", "assembly-copy-pairing", "assembly-review-update", "assembly-locate", "assembly-release"]);
  register("WaffleRevisionsUI", {scripts: ["packages/history-diff-merge/revisions-ui.js"], css: ["packages/history-diff-merge/revisions.css"], deps: ["WaffleRevisions", "WaffleVariants"]}, ["revisions", "revision-new", "revision-release", "revision-compare"]);
  on(["WaffleAutorouter"], "autoroute", "autoroute-all", "autoroute-area", "autoroute-component", "autoroute-connection", "autoroute-net", "fanout");
  on(["WaffleBlocks"], "blocks");
  on(["WaffleDXF", "WaffleMessages", "WaffleBoardShapeUI"], "board-shape", "board-dimensions", "board-cutouts", "board-wizard", "import-dxf", "export-dxf");
  on(["WaffleBOMUI"], "bom");
  on(["WaffleRevisionReview"], "compare");
  on(["WaffleERCUI"], "compile", "erc");
  on(["WaffleDesignReview"], "connectivity", "export");
  on(["WaffleRouter"], "diffpair-gloss", "diffpair-retrace", "route-tabs", "route-tabs-trapezoid", "route-diffpair", "route-gloss-effort");
  on(["WaffleRouter", "WafflePolygonPour"], "route-gloss", "route-retrace");
  on({pcb: ["WaffleRouter"]}, "route");
  on(["WaffleRouter"], "route-corridor");
  register("WaffleDRCView", {scripts: ["packages/drc/drc-online-wide.js", "packages/drc/drc-online.js", "packages/drc/drc-view.js", "packages/drc/drc-certs.js"], deps: ["WaffleChecks", "WaffleEditSummary", "WaffleFindingTable"]}, ["drc-online", "drc-check-net", "drc-clear", "drc-waivers"]);
  on(["WaffleDRCView", "WaffleDRC", "WaffleRuleSets"], "drc");
  on(["WaffleRuleSets"], "rule-sets");
  on(["WaffleViaStubs"], "via-stubs");
  register("WaffleFabPresets", {scripts: ["packages/fab-outputs/fab-presets.js"], deps: ["WaffleRules"]}); // fab-presets: + data, dfm.js
  register("WaffleFabPresetsJLCPCB", {scripts: ["packages/fab-outputs/presets/jlcpcb.js"], deps: ["WaffleFabPresets"]});
  register("WaffleDFM", {scripts: ["packages/dfm-dfa/dfm.js"], deps: ["WaffleFabProfiles", "WaffleMessages", "WaffleMaskOpenings", "WafflePCBTextRich", "WaffleDesignators"]});
  on(["WaffleChecks", "WaffleDFM"], "dfm-check");
  // Design › HDI via setup… (hdi.js; the HDI model and checks are in viastack.js). hdi-ui
  register("WaffleHDI", {scripts: ["packages/pcb-stackup/hdi.js"], css: ["packages/pcb-stackup/hdi.css"], deps: ["WaffleViaStack", "WaffleRules"]}, ["hdi-setup"]);
  // SI-lite and component stress (si.js, stress.js): Tools menu, loaded on first use.
  register("WaffleSI", {scripts: ["packages/si/si.js"], css: ["shell/ui/analysis-panels.css", "packages/si/si.css"], deps: ["WaffleRules", "WaffleNetIntent", "WaffleImpedance", "WaffleRigidFlex", "WaffleVariants", "WaffleUIKit"]}, ["si-analysis"]);
  // High-speed suite (docs/high-speed.md); DRC loads the checks.
  register("WaffleXSignals", {scripts: ["packages/pcb-routing/xsignals.js"], css: ["packages/pcb-routing/xsignals.css"], deps: ["WaffleRules"]}, ["xsignal-wizard"]);
  register("WaffleSignalsPanel", {scripts: ["packages/editor-tools/signals-panel.js"], deps: ["WaffleRules"]});
  register("WaffleSignalsPanelUI", {scripts: ["packages/editor-tools/signals-panel-ui.js"], css: ["packages/editor-tools/signals-panel.css"], deps: ["WaffleSignalsPanel", "WaffleCounterparts", "WaffleUIKit"]}, ["signals-panel"]);
  register("WaffleTopology", {scripts: ["packages/pcb-routing/topology.js"], deps: ["WaffleRules"]});
  register("WaffleParallelSegment", {scripts: ["packages/drc/parallel-segment.js"], deps: ["WaffleRules"]});
  register("WaffleReturnPath", {scripts: ["packages/si/return-path.js"], deps: ["WaffleSI", "WaffleRegionLimits"]}, ["return-path-live", "return-path-stitch"]);
  register("WaffleImpedanceChecks", {scripts: ["packages/impedance/impedance-checks.js"], deps: ["WaffleSI"]}); // impedance window, neck-down, reference
  // Design Insights; prefetched when idle (below).
  register("WaffleInsights", {scripts: ["packages/insights/insights.js", "packages/insights/insights-pcb.js", "packages/insights/insights-sch.js", "packages/insights/insights-intent.js"], deps: ["WaffleLandContours", "WaffleNetIntent", "WaffleEditSummary"]});
  register("WaffleInsightsUI", {scripts: ["packages/insights/insights-ui.js"], css: ["packages/insights/insights.css"], deps: ["WaffleInsights", "WaffleChecks", "WaffleDesignWorker", "WaffleLayer", "WaffleUIKit"]}, ["insights-next", "insights-prev", "insights-panel", "insights-markers"]);
  register("WaffleRelated", {scripts: ["packages/library/related-parts.js"], deps: []}, ["related-components"]);
  register("WaffleFieldSolver", {scripts: ["packages/impedance/field-solver.js"], deps: ["WaffleWorkerPool", "WaffleImpedance"]});
  register("WaffleStress", {scripts: ["packages/stress/stress.js"], css: ["shell/ui/analysis-panels.css", "packages/stress/stress.css"], deps: ["WaffleNetIntent", "WaffleVariants", "WaffleUIKit", "WaffleElectricalMaterial"]}, ["component-stress"]);
  // Long calculations as jobs, and the trace of what ran; loaded with their first user.
  register("WaffleTrace", {scripts: ["kernel/trace/trace.js"], deps: []});
  register("WaffleJobs", {scripts: ["kernel/jobs/jobs.js"], deps: ["WaffleTrace"]});
  register("WaffleFaults", {scripts: ["kernel/faults/faults.js"]});
  register("WaffleHoldings", {scripts: ["kernel/holdings/holdings.js"]});
  register("WaffleHoldingsHost", {scripts: ["shell/loader-workers/holdings-host.js"], deps: ["WaffleHoldings"]});
  register("WaffleFaultNotice", {scripts: ["shell/problems-diagnostics/fault-notice.js"], deps: ["WaffleUIKit", "WaffleFaults"]});
  register("WaffleJobHost", {scripts: ["shell/loader-workers/job-host.js"], deps: ["WaffleWorkerPool", "WaffleJobs", "WaffleFaults", "WaffleHoldingsHost"]});
  register("WaffleDesignSession", {scripts: ["shell/project-io-staging/design-copy.js", "shell/project-io-staging/design-session.js"], deps: ["WaffleJobHost", "WaffleTranslatorClient", "WaffleJournal", "WaffleRules", "WaffleSignals", "WafflePartModels"]});
  // The engine calls of WaffleAPI: what each package registers, and their worker.
  register("WaffleAPICalls", {scripts: ["kernel/runtime/api-calls.js", ...["drc/drc", "erc/erc", "bom/bom", "annotate/annotate", "connectivity/connectivity", "fab-outputs/output", "pcb-routing/length",
    "pcb-stackup/stackup", "pcb-pours/pour", "pcb-autorouter/autorouter", "pcb-placement/plan", "si/channel", "slides-views/slides", "impedance/field-solver"].map(name => "packages/" + name + "-calls.js")], deps: ["WaffleJobs"]});
  register("WaffleExtensionTurns", {scripts: ["shell/extension-host/turns.js"], deps: []});
  register("WaffleEngineCalls", {scripts: ["shell/extension-host/engine-calls.js"], deps: ["WaffleAPICalls", "WaffleDesignSession", "WaffleExtensionTurns"]});
  register("WaffleExtensionJobs", {scripts: ["shell/extension-host/extension-jobs.js"], deps: ["WaffleAPICalls", "WaffleDesignSession", "WaffleExtensionTurns"]});
  // PDN Analyzer & Thermal (copper-solver.js shared base + independent pdn / thermal packages).
  register("WaffleCopperSolver", {scripts: ["shared/geometry-graphics/copper-solver.js"], deps: ["WaffleElectricalMaterial"]});
  register("WafflePDN", {scripts: ["packages/pdn/pdn.js"], deps: ["WaffleJobs", "WaffleCopperSolver", "WaffleLandContours", "WaffleNetIntent", "WaffleVariants", "WaffleSignals"]});
  register("WafflePDNView", {scripts: ["packages/pdn/pdn-view.js"], css: ["shell/ui/analysis-panels.css", "packages/pdn/pdn.css"], deps: ["WafflePDN", "WaffleJobHost", "WaffleStackup", "WaffleMessages", "WaffleUIKit"]}, ["pdn-analysis"]);
  register("WafflePEEC", {scripts: ["packages/peec/peec.js"], deps: ["WaffleCopperSolver", "WaffleStackup"]});
  register("WafflePEECView", {scripts: ["packages/peec/peec-view.js"], css: ["shell/ui/analysis-panels.css", "packages/peec/peec.css"], deps: ["WafflePEEC", "WaffleUIKit"]}, ["peec-parasitics"]);
  register("WaffleEMC", {scripts: ["packages/emc/emc.js"], deps: ["WaffleStackup", "WaffleNetIntent", "WaffleRules", "WaffleBoardShapeAuthoring", "WafflePCBPours", "WaffleVariants"]});
  register("WaffleEMCView", {scripts: ["packages/emc/emc-view.js"], css: ["shell/ui/analysis-panels.css", "packages/emc/emc.css"], deps: ["WaffleEMC", "WaffleFindings", "WaffleMessages", "WaffleUIKit"]}, ["emc-screen"]);
  // Impedance plan (app/packages/impedance/impedance-plan.js): the layout transplant's width adaptation reads it.
  // plan() reads the stack (WaffleStackup) and solves it (WaffleImpedance); it reads nothing at load.
  register("WaffleImpedancePlan", {scripts: ["packages/impedance/impedance-plan.js"], deps: ["WaffleStackup", "WaffleImpedance"]});
  // Thermal (docs/thermal.md).
  register("WaffleIPC2152", {scripts: ["packages/thermal/ipc2152.js"], deps: ["WaffleRules", "WaffleJobs", "WaffleCopperSolver", "WafflePDN"]});
  register("WaffleThermal", {scripts: ["packages/thermal/thermal.js"], deps: ["WaffleJobs", "WaffleCopperSolver", "WafflePDN", "WaffleStackup", "WaffleVariants"]});
  register("WaffleThermalView", {scripts: ["packages/thermal/thermal-view.js"], css: ["shell/ui/analysis-panels.css", "packages/thermal/thermal.css"], deps: ["WaffleIPC2152", "WaffleThermal", "WaffleJobHost", "WaffleMessages", "WaffleMotion", "WaffleUIKit"]}, ["thermal-current-check", "thermal-map", "rules-current-capacity"]);
  // File › Import › Altium project or document… (altium-bridge.js) and schematic Find Similar
  // (sch-similar.js plus packages/editor-tools/find-similar-dialog.js; boards still match in pcb-edit.js,
  // so the schematic module loads only for the action on a sheet).
  register("WaffleImportReports", {scripts: ["shell/project-io-staging/import-reports.js"], css: ["shell/project-io-staging/import-reports.css"], deps: ["WaffleDocViews","WaffleTranslatorRegistry"]}, ["import-report"]);
  register("WaffleAltiumBridge", {scripts: ["packages/import-export-altium/altium-bridge.js"], deps:["WaffleTranslatorRegistry"]}, ["import-altium"]);
  register("WaffleAltiumExport", {scripts: ["shared/encoding-crypto/vendor/cfb.min.js", "packages/import-export-altium/altium-library-export.js", "packages/import-export-altium/net-case.js", "packages/import-export-altium/altium-export.js"], deps: ["WafflePartBody", "WaffleFlexTransfer", "WaffleRigidFlex", "WaffleBase64", "WaffleSourceFile", "WaffleAltiumRecords", "WaffleSchematicOutput", "WaffleSchCurves", "WaffleSchHarness", "WaffleZip", "WaffleZipDeflate", "WaffleRules", "WaffleAltiumRuleConversion", "WafflePCBDraw"]});
  register("WaffleAltiumProjectExport", {scripts: ["packages/import-export-altium/altium-project-export.js"], deps: ["WaffleTranslatorClient", "WaffleZip", "WaffleSchematicOutput"]}, ["export-altium", "export-schlib", "export-pcblib"]);
  register("WaffleKiCadLibraryUI", {scripts: ["packages/import-export-kicad/kicad-library-ui.js"], deps: ["WaffleTranslatorClient", "WaffleZip"]}, ["export-kicad-sym", "export-kicad-mod"]);
  // Design review comments (review-comments.js, and its panel and composer review-comments-ui.js).
  register("WaffleSchNoteInk", {scripts:["packages/notebook-authoring/sch-note-ink.js"]});
  register("WaffleSchNoteLeader", {scripts:["packages/notebook-authoring/sch-note-leader.js"]});
  register("WaffleSchNoteLayer", {scripts:["packages/notebook-authoring/sch-note-layer.js"]});
  register("WaffleSchNoteMarkup", {scripts:["packages/notebook-authoring/sch-note-markup.js"], deps:["WaffleSchNoteInk","WaffleSchNoteLayer"]});
  register("WaffleMarkup", {scripts:["packages/review/review-notes-model.js"], deps:["WaffleRichText","WaffleReviewComments","WaffleSheetWidgets","WaffleSchNoteInk","WaffleSchNoteLeader","WaffleSchNoteLayer"]});
  register("WaffleSketchShapes", {scripts:["packages/notebook-authoring/sketch-shapes.js"]});
  register("WaffleReviewNotes", {scripts:["packages/review/review-notes.js"], css:["packages/review/review-notes.css"], deps:["WaffleMarkup","WaffleCanvasInput","WaffleSheetWidgetRuntime","WaffleReviewCommentsUI"]}, ["review-notes"]);
  register("WaffleReviewComments", {scripts: ["packages/review/review-comments.js"], deps: ["WaffleMentionsParse"]});
  register("WaffleReviewCommentsUI", {scripts: ["packages/review/review-comments-ui.js"], css: ["shell/ui/history-panels.css", "packages/review/review.css"], deps: ["WaffleReviewComments", "WaffleMentions", "WaffleUIKit"]}, ["comments-panel", "comment-add", "comment-add-area", "comments-show"]);
  // Annotate mode (review-annotate.js): click or drag to comment; C M, right-click › Add comment.
  register("WaffleReviewAnnotate", {scripts: ["packages/review/review-annotate.js"], css: ["packages/review/review.css"], deps: ["WaffleReviewCommentsUI", "WaffleCounterparts", "WaffleMentions"]}, ["comment-mode"]);
  // The design-diff engine (diff.js; diff-worker.js runs it off the UI thread).
  register("WaffleDiff", {scripts: ["packages/history-diff-merge/diff.js"], deps: ["WaffleWorkerPool", "WaffleBase64", "WaffleWaivers", "WaffleSignals", "WaffleComponentMatch"]}); // worker-pool.js starts diff-worker.js
  /* diff-ui */// Visual diff: diff-model.js reads WaffleDiff (diff.js); diff-view.js is the UI,
  // diff-props.js its property tables; diff-export.js the PDF/HTML report.
  register("WaffleDiffModel", {scripts: ["packages/history-diff-merge/diff-model.js"], deps: ["WaffleDiff"]});
  register("WaffleDiffView", {scripts: ["packages/history-diff-merge/diff-props.js", "packages/history-diff-merge/diff-view.js"], css: ["packages/history-diff-merge/diff-props.css", "packages/history-diff-merge/diff-view.css"], deps: ["WaffleGeometryCurves", "WaffleDiffModel", "WaffleCamera", "WafflePCBText", "WaffleLayer"]}, ["diff-compare", "diff-compare-with"]);
  register("WaffleDiffExport", {scripts: ["packages/history-diff-merge/diff-export.js"], deps: ["WaffleDiffView", "WafflePrintUI"]});
  register("WaffleGerberParser", {scripts: ["packages/fab-outputs/gerber-parse.js"]});
  register("WaffleGerberJobs", {scripts: ["packages/fab-outputs/gerber-jobs.js"], deps: ["WaffleGerberParser", "WaffleJobHost"]});
  register("WaffleGerberViewer", {scripts: ["packages/fab-outputs/gerber-view.js"], css: ["packages/fab-outputs/gerber-view.css"], deps: ["WaffleGerberParser", "WaffleDocViews", "WaffleCamera", "WaffleCanvasInput", "WaffleFabOutputs", "WaffleUIKit", "WaffleCanvasGPU"]}, ["gerber-viewer"]);
  register("WaffleGerberOverlay", {scripts: ["packages/fab-outputs/gerber-overlay.js"], css: ["packages/fab-outputs/gerber-view.css"], deps: ["WaffleGerberParser", "WaffleFabOutputs", "WaffleUIKit"]}, ["gerber-overlay"]);
  register("WaffleGerberDiff", {scripts: ["packages/fab-outputs/gerber-diff.js"], css: ["packages/history-diff-merge/diff-view.css", "packages/fab-outputs/gerber-view.css"], deps: ["WaffleGerberJobs", "WaffleDocViews", "WaffleCamera", "WaffleCanvasInput", "WaffleFabOutputs", "WaffleUIKit", "WaffleCanvasGPU"]}, ["gerber-diff"]);
  register("WaffleSchSimilar", {scripts: ["packages/schematic-authoring/sch-similar.js"], deps: ["WaffleFindSimilarDialog"]});
  register("WaffleCollabLock", {scripts: ["packages/collab-ui/collab-lock.js"]});
  register("WaffleCollabAccessPolicy", {scripts: ["packages/collab-ui/collab-access-policy.js"]});
  register("WaffleCollabPresence", {scripts: ["packages/collab-ui/collab-presence.js"], css: ["packages/collab-ui/collab.css"], deps: ["WaffleCollabLock", "WaffleCollabAccessPolicy", "WafflePCBTextRich", "WaffleUIKit"]},
    ["collab-status", "collab-live", "collab-ask", "collab-release"]);
  register("WaffleCollabCRDT", {scripts: ["packages/collab-ui/collab-crdt.js"], deps: ["WaffleOrderKeys"]});
  register("WaffleCollabTransport", {scripts: ["packages/collab-ui/collab-transport.js"], deps: ["WaffleBase64", "WaffleCollabAccessPolicy"]});
  // WaffleDeflateRaw is loaded here for collab-transport.js's v6 rawFraming compression path.
  register("WaffleCollabCryptoPQ", {scripts: ["packages/collab-ui/collab-crypto-pq.js"], deps: ["WaffleNoble", "WaffleDeflateRaw", "WaffleCollabTransport"]});
  // Clipboard history (clip-history.js): Window › Panels › Clipboard and the Mod+Alt+V picker. selection-clipboard.js
  // records successful copies on demand. The visual panels mount only when opened.
  register("WaffleClipboardMedia",{scripts:["packages/editor-tools/clipboard-media.js"]});
  register("WaffleHistoryArtwork", {scripts:["packages/history-diff-merge/history-artwork.js"],css:["packages/history-diff-merge/history-artwork.css"],deps:["WaffleGeometryCurves", "WafflePCBText"]});
  register("WaffleClipHistory", {scripts: ["packages/editor-tools/clip-history.js"], css: ["shell/ui/history-panels.css", "packages/editor-tools/clip-history.css"], deps:["WaffleHistoryArtwork"]}, ["clipboard-panel", "clipboard-picker"]);
  // The change journal and the undo steps kept from it. They come together: a journal that no undo store has in front
  // hears of no edit, so a reader must find both or neither.
  // History panel (history-panel.js): undo steps, branches and the local history timeline.
  register("WaffleUndoStore", {scripts: ["kernel/journal/fixed-journal.js", "kernel/journal/journal-diff.js", "kernel/journal/journal.js", "kernel/transactions/undo-store.js"]});
  // What the edits between two journal positions changed, shared by every reader of the journal
  // (each names it as a module it needs, and hands it the journal it reads).
  register("WaffleEditSummary", {scripts: ["kernel/transactions/edit-summary.js"]});
  register("WaffleConnectivityLive", {scripts: ["packages/connectivity/connectivity-live.js"], deps: ["WaffleConnectivity"]});
  register("WaffleHistoryPanel", {scripts:["packages/history-diff-merge/history-panel.js"], css:["shell/ui/history-panels.css", "packages/history-diff-merge/history-panel.css"], deps:["WaffleUndoStore", "WaffleUIKit"]}, ["history-panel"]);
  register("WaffleVisualHistory", {scripts:["packages/history-diff-merge/history-edits.js","packages/history-diff-merge/visual-history.js"], deps:["WaffleHistoryArtwork"]});
  register("WaffleHistorySession", {scripts:["packages/history-diff-merge/history-session.js"], deps:["WaffleHistoryPanel","WaffleVisualHistory","WaffleClipHistory","WafflePastePlan","WaffleProposal"]});
  // Git for designs: the revision picker and WaffleGit (git-picker.js), file history,
  // semantic blame, and the visual three-way merge of project revisions.
  register("WaffleGitPicker", {scripts: ["packages/history-diff-merge/git-picker.js"], css: ["packages/history-diff-merge/git.css"]}, ["compare-branches", "changes-since-opened", "git-merge-driver", "git-commit", "review-changes"]);
  register("WaffleProjectHistoryData", {scripts: ["packages/history-diff-merge/project-history-summary.js", "packages/history-diff-merge/project-history-data.js"], deps: ["WaffleWorkerPool"]});
  register("WaffleCommitGraph", {scripts: ["shell/ui/commit-graph.js"]});
  register("WaffleHistoryEntry", {scripts: ["packages/history-diff-merge/history-entry.js"], css: ["packages/history-diff-merge/history.css"]},
    ["history", "history-working", "history-object", "project-history", "file-history", "object-history"]);
  register("WaffleSourceHistory", {scripts: ["packages/history-diff-merge/source-history.js"], deps: ["WaffleGitPicker", "WaffleProjectHistoryData"]});
  register("WaffleHistoryView", {scripts: ["packages/history-diff-merge/history-view.js"], deps: ["WaffleHistoryEntry", "WaffleCommitGraph", "WaffleDocViews", "WaffleSourceHistory", "WaffleUndoStore", "WaffleUIKit"]});
  register("WaffleFileHistory", {scripts: ["packages/history-diff-merge/file-history.js"], deps: ["WaffleSourceHistory", "WaffleUIKit"]});
  register("WaffleBlame", {scripts: ["packages/history-diff-merge/blame.js"], css: ["packages/history-diff-merge/git.css"], deps: ["WaffleGitPicker"]});
  register("WaffleMerge3", {scripts: ["packages/history-diff-merge/merge3.js"]});
  register("WaffleMergeUI", {scripts: ["packages/history-diff-merge/merge-ui.js"], css: ["packages/history-diff-merge/git.css"], deps: ["WaffleMerge3", "WaffleGitPicker"]}, ["merge-conflicts", "merge-files"]);
  on({schematic: ["WaffleSchSimilar"]}, "find-similar");
  on(["WaffleExtensions"], "extensions", "scripting-console");
  // Browse Extensions (extension-registry.js), opened from the Extensions manager. Off until the user
  // sets a registry URL or opens an index file: loading it makes no request.
  register("WaffleExtensionRegistry", {scripts: ["shell/extension-host/extension-registry.js"], css: ["shell/extension-host/extension-registry.css"], deps: ["WaffleExtensions"]});
  // Extension developer tools (extension-dev.js): the Preferences page for developer mode, New Extension…
  // (scaffold zip) and Load unpacked…; WaffleExtensions loads only when used.
  register("WaffleExtensionDev", {scripts: ["extension-template.js", "shell/extension-host/extension-dev.js"], css: ["shell/extension-host/extension-dev.css"]});
  on(["WaffleFabOutputs", "WaffleIPC356", "WaffleGerberComponents"], "fab", "fab-outputs");
  on(["WaffleIPC356"], "export-ipc356");
  on(["WaffleSTEP"], "step");
  register("Waffle3D", {scripts:["packages/view3d/view3d.js"], deps:["WaffleCamera", "WaffleStackup"]});
  register("WaffleView3DEdit", {scripts:["packages/view3d/view3d-edit.js"], deps:["Waffle3D","WaffleSTEP","WafflePCBEdit","WaffleContextMenu"]});
  register("WaffleView3DDraft", {scripts:["packages/view3d/view3d-draft.js"], deps:["WaffleView3DEdit"]});
  register("WaffleView3DMeasureLayers", {scripts:["packages/view3d/view3d-measure-layers.js"], deps:["WaffleGeometryMaterial","WaffleStackup","WaffleViaStack"]});
  on({pcb: ["Waffle3D", "WaffleSTEP", "WaffleFlexFold", "WaffleView3DMeasureLayers"]}, "view-3d");
  on(["WaffleFabProfilesUI"], "fabProfiles", "fab-preset");
  on(["WaffleViaFenceUI"], "via-fence", "fence-selected", "fence-edge", "fence-area", "fence-return", "fence-regenerate", "fence-remove");
  on(["WaffleLengthUI"], "length", "length-tune", "length-tune-pair", "length-tune-skew", "length-tune-phase", "phase-tune-static", "meander-retune", "meander-regenerate", "meander-remove");
  on(["WaffleLogo"], "logo", "waffle-icon", "waffle-typemark", "waffle-lockup", "waffle-icon-copper");
  on(["WaffleLength"], "timing-vision", "timing-vision-live");
  on(["WaffleChecks"], "drc-markers");
  on(["WaffleDRCInspector"], "drc-next", "drc-prev");
  on(["WaffleLasso"], "lasso-select");
  on(["WaffleGuides"], "align-left", "align-right", "align-top", "align-bottom", "align-hcenter", "align-vcenter", "distribute-h", "distribute-v",
    "align-grid", "make-row", "make-column");
  on({pcb: ["WaffleDesignatorPlan"]}, "designators-place");
  on(["WafflePalette"], "command-palette", "goto-object", "goto-location");
  on(["WafflePaletteActions"], "insert-palette");
  on(["WaffleKeymapEditor"], "keyboard-shortcuts");
  on(["WaffleAltiumKeys"], "net-click", "highlight-filter-clear", "select-net-pick", "move-selection", "drag-object", "board-properties",
    "layer-signal-next", "delete-pick", "select-inside", "select-outside", "delete-net-copper", "unroute-all", "unroute-connection", "unroute-component", "unroute-room", "route-width-pick", "route-via-pick");
  // Altium chords part 2, split-pane tab strips (loaded on split), Design › Simulate.
  register("WaffleAltiumTools", {scripts: ["packages/schematic-authoring/altium-tools.js"], css: ["packages/schematic-authoring/altium-tools.css"], deps: ["WaffleAltiumKeys", "WaffleGuides"]},
    ["select-touching", "select-connection", "select-physical", "align-dialog", "spacing-h-more", "spacing-h-less", "spacing-v-more", "spacing-v-less",
      "autoroute-room", "layer-next", "layer-prev", "move-corner-mode", "move-properties"]);
  register("WaffleSplitTabs", {scripts: ["shell/navigation/split-tabs.js"], deps: ["WaffleSpatialMotion"]}, ["focus-pane-next", "focus-pane-prev", "focus-pane-other"]);
  // Schematic | Board split with Follow (split-follow.js), loaded with a split.
  register("WaffleSplitFollow", {scripts: ["shell/navigation/split-follow.js"], css: ["shell/navigation/split-follow.css"], deps: ["WaffleCamera", "WaffleCounterparts", "WaffleCrossProbe"]}, ["split-counterpart", "split-follow"]);
  register("WaffleSimMenu", {scripts: ["packages/spice/sim-menu.js"], css: ["packages/schematic-authoring/altium-tools.css"], deps: ["WaffleExtensions"]}, ["simulate", "simulate-op", "simulate-dc", "simulate-ac", "simulate-tran", "simulate-noise"]);
  register("WaffleSpiceImportUI", {scripts: ["packages/spice/spice-import-ui.js"], css: ["packages/spice/spice-import-ui.css"], deps: ["WaffleLibrary", "WaffleExtensions", "WaffleUIKit"]}, ["import-spice-model"]);
  // Netlists (netlist.js), multi-routing and bus routing (multi-route.js, bus-route.js; Route menu).
  register("WaffleRuleLint", {scripts: ["packages/drc/rule-lint.js"], deps: ["WaffleRules"]});
  register("WaffleNetlistText", {scripts: ["packages/eco-netlist/netlist-text.js"], deps: ["WaffleNetlist", "WaffleSignals", "WaffleERC"]});
  register("WaffleNetlistView", {scripts: ["packages/eco-netlist/netlist-view.js"], css: ["packages/eco-netlist/netlist-view.css"], deps: ["WaffleNetlistText", "WaffleDocViews", "WaffleCounterparts"]}, ["netlist-view"]);
  register("WaffleSheetOverviewModel", {scripts: ["packages/notebook-authoring/sheet-overview-model.js"]});
  register("WaffleSheetOverview", {scripts: ["packages/notebook-authoring/sheet-overview.js"], css: ["packages/notebook-authoring/sheet-overview.css"],
    deps: ["WaffleDocViews", "WaffleSheetOverviewModel", "WaffleSheetConnections", "WaffleConnectionPreview", "WaffleCamera"]}, ["sheet-overview"]);
  register("WaffleNetlist", {scripts: ["packages/eco-netlist/netlist.js"], deps: ["WaffleECO"]}, ["import-netlist", "export-netlist-kicad", "export-netlist-protel", "export-netlist-csv"]);
  // ECAD-MCAD (docs/mcad.md)
  register("WaffleXML", {scripts: ["shared/parsers/mcad-xml.js"]});
  register("WaffleMCAD", {scripts: ["packages/mcad-dxf/mcad.js", "packages/mcad-dxf/mcad-idx.js", "packages/mcad-dxf/mcad-idf.js"], deps: ["WaffleXML", "WaffleSHA256", "WaffleSTEP", "WaffleBoardEdit"]});
  register("WaffleMCADStep", {scripts: ["packages/mcad-dxf/mcad-step.js"], deps: ["WaffleMCAD", "WaffleSTEPImport", "WaffleCollision3D"]});
  register("WaffleMCADEnclosure", {scripts: ["packages/mcad-dxf/mcad-enclosure.js"], deps: ["WaffleMCADStep"]});
  register("WaffleMCADPanel", {scripts: ["packages/mcad-dxf/mcad-panel.js"], css: ["packages/mcad-dxf/mcad.css"], deps: ["WaffleMCADEnclosure", "WaffleMotion", "WafflePartModels", "WaffleSTEPJobs", "WaffleUIKit"]}, ["export-idx-baseline", "export-idx-changes",
    "export-idx-response", "export-idf", "import-idx", "import-enclosure", "import-step-outline", "mcad-panel"]);
  register("WaffleMultiRoute", {scripts: ["packages/pcb-routing/multi-route.js", "packages/pcb-routing/bus-route.js"], css: ["packages/pcb-routing/bus-route.css"], deps: ["WaffleRouter"]}, ["route-multi", "route-bus", "bus-tune-group"]);
  // Help › Your first board tutorial (tutorial.js): the docked coach card.
  /* perf-ui: design authoring (sch-author.js) is lazy; only the tutorial uses it in the app */ register("WaffleSchAuthor", {scripts: ["packages/schematic-authoring/sch-author.js"], deps: ["WaffleWireEdit", "WafflePCBEdit"]});
  register("WaffleTutorial", {scripts: ["packages/onboarding-compat/tutorial.js"], css: ["packages/onboarding-compat/tutorial.css"], deps: ["WaffleSchAuthor", "WaffleConnectivity"]}, ["tutorial"]);
  // Get set up (welcome.js): the first-launch walkthrough.
  register("WaffleWelcome", {scripts: ["packages/onboarding-compat/welcome.js"], css: ["packages/onboarding-compat/welcome.css"]}, ["customise-waffle"]);
  // Camera and mouse (camera.js; Preferences › Mouse): wheel presets, view history, saved views, fly-to, arrow/WASD pan,
  // edge scroll and jump to the last alert. Selection memory (Mod/Alt+1…9) and the minimap build on it.
  // The camera loads when the editor is first idle, so the wheel preset applies from then on.
  register("WaffleCamera", {scripts: ["shell/canvas-host/camera.js"], css: ["shell/canvas-host/camera.css"], deps:["WaffleMotion"]}, ["view-back", "view-forward", "jump-alert",
    "camera-zoom-selection", "camera-turn-left", "camera-turn-right", "camera-turn-reset",
    ...["left", "right", "up", "down"].flatMap(d => ["camera-pan-" + d, "camera-pan-" + d + "-fast"]),
    ...[..."123456789"].flatMap(n => ["camera-store-" + n, "camera-recall-" + n])]);
  register("WaffleSelectionMemory", {scripts: ["packages/editor-tools/selection-memory.js"], css: ["shell/canvas-host/camera.css"], deps: ["WaffleCamera"]},
    ["selection-memory", ...[..."123456789"].flatMap(n => ["selmem-store-" + n, "selmem-add-" + n, "selmem-recall-" + n])]);
  register("WaffleMinimap", {scripts: ["shell/canvas-host/minimap.js"], css: ["shell/canvas-host/camera.css"], deps: ["WaffleCamera", "WaffleSchClusters"]}, ["minimap"]);
  register("WaffleMotionUI", {scripts: ["shell/ui/motion.js"]});
  register("WaffleSpatialMotion", {scripts: ["shell/ui/spatial-motion.js"], css: ["shell/ui/spatial-motion.css"], deps: ["WaffleMotionUI"]});
  // What the tooltip owner (shell/ui/tooltip.js) reads, defined once here so the first pointer can wake it
  // without loading it. Hosts hold text the library cuts short with an ellipsis: a control's label, a list row's
  // title and detail, the window's status message, a status line, a property row, a table cell, a section title, a
  // stat, a panel's hint, a command's name in the shortcut reference. [data-no-cut-tooltip] on a surface keeps its
  // cut text quiet; a touch hold shows cut text only in `held` (dock tabs, a dialog's status line, property rows, and the
  // Library rows, Constraint Manager cells and channel override rows marked [data-cut-tooltip-hold]).
  const tooltipInteractive = "button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=img], img";
  const tooltipControls = tooltipInteractive + ", [role=menuitemcheckbox], [role=menuitemradio], [role=treeitem], [role=option]";
  const TOOLTIP_TARGETS = Object.freeze({interactive: tooltipInteractive, controls: tooltipControls,
    hosts: tooltipControls + ", .ui-row, #status, .ui-status-line, .ui-dialog-status, .ui-prop-row, td, th, .ui-section-title, .ui-stat-cell, .msg-hint, .fe-hint, .lib-ws-hint, .calc-board, .kcs-row dt",
    quiet: "[data-no-cut-tooltip]", held: "[data-dock-tab], .ui-status-line, .ui-dialog-status, .ui-prop-row, [data-cut-tooltip-hold]"});
  register("WaffleTooltip", {scripts:["shell/ui/tooltip.js"],deps:["WaffleMotionUI","WaffleCanvasHover"]});
  register("WaffleSurfaceMotion", {scripts:["shell/ui/surface-motion.js"], deps:["WaffleMotionUI"]});
  register("WaffleMotion", {scripts: ["shell/workbench/editor-motion.js"], deps:["WaffleSurfaceMotion"]});
  register("WaffleMotionDiagnostics", {scripts:["packages/editor-tools/motion-service.js"], deps:["WaffleMotion","WaffleButter","WaffleButterCatalog"]});
  // Colour themes (docs/themes.md): the theme library (schema, built-in themes, registry), the picker
  // (Ctrl/⌘+K Ctrl/⌘+T) with the Appearance gallery, and the theme editor. theme.js stays eager and tiny.
  register("WaffleThemes", {scripts: ["shell/prefs-theme-i18n/theme-library.js"]});
  register("WaffleThemePicker", {scripts: ["shell/prefs-theme-i18n/theme-picker.js"], css: ["shell/palette-search/search.css", "shell/prefs-theme-i18n/theme-ui.css"], deps: ["WaffleThemes", "WaffleUIKit"]}, ["theme-picker"]);
  register("WaffleThemeEditor", {scripts: ["shell/prefs-theme-i18n/theme-editor.js"], css: ["shell/prefs-theme-i18n/theme-ui.css"], deps: ["WaffleThemes", "WaffleThemePicker"]}, ["theme-editor"]);
  register("WaffleCommandBar", {scripts: ["packages/editor-tools/command-bar.js"], deps: ["WaffleUIKit"]}, ["command-bar", "escape-done", "escape-cancel"]);
  // VS Code keys (vscode-keys.js): quick open, the Ctrl+Tab switcher, close/reopen document, focus, F2 rename and
  // the shortcut reference. Prefetched when idle so the document history starts with the session.
  register("WaffleVSKeys", {scripts: ["packages/onboarding-compat/vscode-keys.js"], css: ["packages/onboarding-compat/vscode-keys.css"], deps: ["WaffleUIKit"]}, ["quick-open", "doc-next", "doc-prev", "close-document",
    "reopen-document", "focus-projects", "rename-object", "shortcuts"]);
  // Closing document tabs (doc-tabs.js): the tab menu's Close commands and the unsaved-changes prompt; idle-prefetched
  // (editor-demand.js) so each document's saved state is known.
  register("WaffleDocTabs", {scripts: ["shell/navigation/doc-tabs.js"], deps: ["WaffleVSKeys", "WaffleSpatialMotion"]});
  on(["WafflePinSwap"], "pin-swap", "gate-swap", "swap-optimise");
  on(["WafflePanel"], "panelize");
  on(["WaffleAI"], "mcp");
  on(["WaffleAskUI"], "agent-toggle", "agent-mode-toggle", "agent-new-thread", "agent-snip-region");
  on(["WaffleMessages"], "messages");
  on(["WaffleChecks", "WaffleMessages"], "show-problems");
  on(["WaffleRulesEditor", "WaffleImpedance", "WaffleQueryView"], "rules", "import-rules");
  on(["WaffleStackupUI", "WaffleImpedance"], "stackup");
  on(["WaffleAltiumStackup", "WaffleStackupUI", "WaffleImpedance"], "import-stackup");
  on(["WaffleViaStackUI"], "viaStack", "viaTemplates");
  on(["WaffleComponentClassesUI"], "component-classes");
  on(["WaffleQueryView"], "query-panel", "query-clear");
  on(["WaffleNavigatorPanel"], "navigator-panel");
  on(["WaffleLayerSets"], "layer-sets");
  on(["WaffleDynamicSymbol"], "dynamic-connector", "dynamic-connector-pins");
  register("WaffleGenericPartsUI", {scripts: ["packages/library/generic-parts.js", "packages/library/connector-gen.js", "packages/library/placeholder-parts.js", "packages/library/generic-parts-ui.js", "packages/library/placeholder-ui.js"], css: ["packages/library/generic-parts.css"], deps: ["WaffleLibrary", "WaffleDynamicSymbol", "WaffleSymbolWizard"]}, [..."resistor capacitor polarised electrolytic inductor ferrite diode led crystal fuse testpoint jumper part connector bind placeholder".split(" ").map(a => "generic-" + a), "placeholder-resolve", "dynamic-connector-finalise", "dynamic-connector-add-part"]); // generic parts
  on(["WaffleRooms"], "room-move", "rooms-fit", "rooms-lock", "rooms-show", "room-delete");
  on(["WaffleMultichannelUI"], "mc-sync", "multichannel");
  on(["WaffleMultichannelUI", "WafflePCBEdit", "WaffleStackup", "WaffleRules", "WaffleConnectivity"], "room-replicate"); // a side change flips parts (board-edit.js); a mirror reads the stack; copies keep clearance (rules.js) of copper islands (connectivity.js)
  on(["WaffleSchChannels"], "sch-repeat-channels");
  on(["WaffleECOView", "WaffleRooms"], "eco");
  // Lazy-dispatch audit (round 3, bug 4): every action whose handler reaches a lazy module is
  // listed here, so the editor's gate loads it before the handler runs. scripts/click-through.sh
  // runs each action in a fresh page and fails on any "unavailable in this build".
  on(["WaffleECOView", "WaffleRooms"], "eco-reverse");
  on(["WaffleArrange"], "arrange-board", "arrange-rect");
  on(["WaffleArrange", "WaffleRooms"], "arrange-room");
  on(["WaffleSupportPlaceUI"], "place-decoupling", "place-terminations", "place-support");
  on(["WaffleLibrary"], "component-new");
  on(["WaffleECOView"], "sync-settings");
  on(["WaffleRules"], "repour");
  on(["WaffleRules", "WafflePolygonPourUI"], "repour-selected");
  on(["WafflePolygonPour"], "pour-live");
  on(["WaffleDFA"], "dfa-live");
  on(["WaffleChecks"], "check-design");
  on({pcb: ["WaffleViaStack","WaffleRules"]}, "via");
  on(["WaffleLibrary"], "library-panel", "library-workspace", "library-sources", "footprint-wizard", "footprint-editor", "symbol-editor", "edit-footprint", "edit-symbol");
  // Symbol Wizard (symbol-wizard.js, and its dialog symbol-wizard-ui.js): a symbol from a datasheet pin table.
  register("WaffleSymbolWizard", {scripts: ["packages/library/symbol-wizard.js"], deps: ["WaffleLibrary"]});
  register("WaffleSymbolWizardUI", {scripts: ["packages/library/symbol-wizard-ui.js"], css: ["packages/library/symbol-wizard.css"], deps: ["WaffleSymbolWizard", "WaffleWindowedTable"]}, ["symbol-wizard"]);
  register("WaffleLibraryHarvestUI", {scripts: ["packages/library/library-harvest.js", "packages/library/library-harvest-ui.js"], deps: ["WaffleLibrarySourcesUI", "WaffleImportReports", "WaffleProjectArchiveUI", "WaffleTranslatorClient", "WaffleUIKit"]}, ["library-harvest"]);
  on(["WaffleSwap"], "swap-components", "swap-components-origin", "swap-library", "swap-variant", "swap-variant-back", "swap-variant-pick");
  on(["WaffleSymbols"], "symbols");
  on(["WafflePCBEdit", "WaffleTeardrops"], "teardrops");
  on({pcb: ["WafflePCBEdit"]}, "rotate-cw", "rotate-ccw");
  on(["WafflePCBEdit"], "flip-side", "flip-board", "lock", "unlock", "union-create", "union-break", "union-add", "snap-object", "snap-options", "hud");
  on({pcb: ["WafflePCBLayerBar"]}, "layer-controls");
  on({pcb: ["WafflePCBLayerBar", "WaffleViewConfig"]}, "view-config");
  register("WaffleRouteSuggest", {scripts: ["packages/pcb-routing/route-suggest-engine.js", "packages/pcb-routing/route-habits.js", "packages/pcb-routing/route-suggest.js"], deps: ["WaffleRouter", "WaffleWorkerPool"]}, ["accept", "next", "prev", "word", "dismiss", "toggle"].map(a => "route-suggest-" + a).concat("route-habits")); // route suggestions
  on(["WafflePCBDrawUI", "WaffleCanvasInput"], "view-planning", "split-region", "add-bend-line", "add-stiffener");
  // Schematic roadmap section 6 (#239 / #331): authoring, hierarchy, channels, annotation and signal harnesses.
  register("WaffleSchHarness", {scripts: ["packages/schematic-authoring/sch-harness.js"]});
  register("WaffleSheetSync", {scripts: ["packages/schematic-authoring/sheet-sync.js"], deps: ["WaffleUIKit","WaffleWireEdit"]});
  register("WafflePCBAnnotate", {scripts: ["packages/annotate/pcb-annotate.js"], css: ["packages/annotate/pcb-annotate.css"], deps: ["WaffleAnnotate", "WaffleMultichannel", "WaffleUIKit"]}, ["pcb-annotate", "board-channel-overrides"]);
  register("WaffleChannelTabs", {scripts: ["packages/schematic-authoring/channel-tabs.js"], css: ["packages/schematic-authoring/channel-tabs.css"], deps: ["WaffleSheetConnections", "WaffleTabOverflow"]}, ["sch-cross-refs", "sch-update-cross-refs", "sch-clear-cross-refs"]);
  on(["WaffleSchHarness", "WaffleSchObjectTools"], "sch-harness-connector", "sch-harness-entry", "sch-signal-harness");
  on(["WaffleSheetSync", "WaffleSchObjectTools"], "sch-sync-entries");
  register("WaffleParameterManager", {scripts: ["packages/schematic-authoring/parameter-manager.js"], css: ["shell/ui/spreadsheet.css", "packages/schematic-authoring/parameter-manager.css"], deps: ["WaffleUIKit", "WaffleWindowedTable"]}, ["sch-parameter-manager"]);
  register("WaffleAutoWire", {scripts: ["packages/schematic-authoring/auto-wire.js"], deps: ["WaffleWireEdit"]}, ["sch-auto-wire"]);
  register("WaffleSchTemplates", {scripts: ["packages/schematic-authoring/sch-templates.js"], css: ["shell/ui/spreadsheet.css"], deps: ["WaffleUIKit"]}, ["sch-sheet-template"]);
  register("WaffleSchPlace", {scripts: ["packages/schematic-authoring/sch-place.js"], css: ["packages/schematic-authoring/sch-place.css"], deps: ["WaffleAutoWire"]});
  register("WafflePasteSpecial", {scripts: ["packages/editor-tools/paste-special.js"], css: ["packages/schematic-authoring/sch-place.css"], deps: ["WaffleSchPlace"]}, ["sch-smart-paste"]);
  on(["WaffleAltiumKeys"], "sch-move-detach");

  registeringBuiltins = false;
  // Use existing command metadata and a few shared-menu exceptions. Never report the action ID.
  const diagnosticModules = new Set(["WafflePerformanceDiagnostics","WaffleTrace","WaffleInputDiagnostics","WaffleFrameMonitor","WaffleMotionDiagnostics"]);
  const diagnosticActions = new Set(["frame-monitor","crash-diagnostics","input-diagnostics"]);
  const isDiagnosticAction = action => diagnosticActions.has(action);
  const commandCategories = {Project:"project",Routing:"routing",Reports:"manufacturing",Window:"ui",Help:"ui",Extensions:"extensions"};
  const commandFamilies = {
    "save":"save","save-all":"save","save-as":"save","save-project-zip":"save",
    "open":"project","new":"project","drc":"drc","erc":"erc","connectivity":"connectivity","review-changes":"history",
    "import-altium":"import","import-dxf":"import","import-stackup":"import","import-rules":"import","export-dxf":"export","export":"export",
    "repour":"pours","repour-selected":"pours","polygon-pour":"pours","pcb-pour-cutout":"pours","polygon-slice":"pours","polygon-combine":"pours","polygon-subtract":"pours","undo":"history","redo":"history",
    "view-3d":"3d","view-2d":"3d","panelize":"panel","mcp":"automation","preferences":"settings","preferences-page":"settings"
  };
  function diagnosticAction(action,kind) {
    if (typeof action !== "string" || isDiagnosticAction(action)) return null;
    if (Object.hasOwn(commandFamilies,action)) return commandFamilies[action];
    const command = globalThis.WaffleKeymap?.command?.(action);
    if (!command?.builtin && !builtinEntries.has(ACTIONS[action])) return null;
    if (action === "route" && kind === "pcb") return "routing";
    if (command?.builtin && Object.hasOwn(commandCategories,command.category)) return commandCategories[command.category];
    return kind === "pcb" || kind === "schematic" || kind === "drawing" || kind === "panel" || kind === "3d" ? kind : "editor";
  }

  const scripts = new Map(), sheets = new Map(), loads = new Map(), lost = new Set(); // lost: modules whose last load failed
  const doc = () => globalThis.document;
  const canonical = name => ALIAS[name] || name;
  const list = names => (Array.isArray(names) ? names : [names]).filter(Boolean);
  // Loaded with its dependencies: the gate in editor.js runs an action at once only then.
  const has = names => list(names).every(n => globalThis[n] != null && (n !== "WaffleEngine" || globalThis[n].settled !== false)) && closure(names).every(n => !MODULES[n] || !loads.has(n) && !missing(MODULES[n]).length);

  // Modules in dependency order, each once.
  function closure(names, out = [], seen = new Set()) {
    for (const raw of list(names)) {
      const n = canonical(raw);
      if (seen.has(n)) continue;
      seen.add(n);
      if (MODULES[n]?.deps) closure(MODULES[n].deps, out, seen);
      out.push(n);
    }
    return out;
  }
  // A script that failed is let go and runs again at the next need(). So does one that read its global while it ran: it
  // stopped, or holds nothing of it. broken: file -> the scripts that read its global since, null when that is not known.
  const broken = new Map();
  function letGo(src, s) {
    const name = DEFINES[src], readers = name ? new Set() : null, own = {configurable: true, enumerable: true};
    scripts.delete(src); done.delete(src); s.remove?.(); broken.set(src, readers);
    // (A library's own var cannot be let go, and stays.)
    if (name) Reflect.defineProperty(globalThis, name, {...own, get() { readers.add(doc()?.currentScript); },
      set(value) { Reflect.defineProperty(globalThis, name, {...own, value, writable: true}); }});
  }
  // Whether a script ran without a failed one. Not so where a module that lists it does not load the failed one before it.
  const without = (src, s) => [...broken].some(([file, readers]) => (!readers || readers.has(s)) &&
    Object.keys(MODULES).filter(n => MODULES[n].scripts.includes(src)).every(n => {
      const all = closure(n).flatMap(d => MODULES[d]?.scripts || []), at = all.indexOf(file);
      return at >= 0 && at < all.indexOf(src);
    }));
  // Said as a person reads it; `part`, and the console, name the script or the module.
  const unloaded = (part, unknown) => {
    globalThis.console?.warn("Not loaded: " + part);
    return Object.assign(Error("Part of Waffle " + (unknown ? "is not available in this build." : "did not load. Try again, or restart Waffle.")), {part});
  };
  function script(src) {
    if (scripts.has(src)) return scripts.get(src);
    const p = new Promise((resolve, reject) => {
      const d = doc(), s = d.createElement("script");
      s.src = src; s.async = false; // async=false: injected scripts run in insertion order.
      // One that stopped before it defined its global runs again at the next need() too.
      s.onload = () => {
        if (without(src, s) || DEFINES[src] && globalThis[DEFINES[src]] == null) letGo(src, s);
        else { done.add(src); broken.delete(src); }
        resolve();
      };
      s.onerror = () => { letGo(src, s); reject(unloaded(src)); };
      (d.head || d.body).append(s);
    });
    scripts.set(src, p);
    return p;
  }
  function sheet(href) {
    if (sheets.has(href)) return sheets.get(href);
    const d = doc();
    const there = [...(d.querySelectorAll?.('link[rel="stylesheet"]') || [])].some(l => l.getAttribute("href") === href);
    // A missing stylesheet must not stop the feature: resolve on error too.
    const p = there ? Promise.resolve() : new Promise(resolve => {
      const l = d.createElement("link");
      l.rel = "stylesheet"; l.href = href; l.onload = l.onerror = () => resolve();
      // A deferred editor stylesheet keeps its original place in the cascade.
      const slot = d.getElementById?.("lazy-style:" + href);
      if (slot) slot.before(l);
      else (d.head || d.body).append(l);
    });
    sheets.set(href, p);
    return p;
  }
  // A module is loaded when every one of its files has defined its global.
  // A file with no known global (a registered module's second and later files) counts once its
  // script has loaded.
  const done = new Set();
  const missing = m => m.scripts.filter(src => DEFINES[src] ? globalThis[DEFINES[src]] == null : !done.has(src));
  function beginLoad(n) {
    const perf = globalThis.WaffleDiagnostics?.performance;
    return perf && !diagnosticModules.has(n) ? perf.begin("ui","load") : null;
  }
  function load(n, measure = true) {
    const m = MODULES[n];
    if (!m) return globalThis[n] != null ? Promise.resolve(globalThis[n]) : Promise.reject(unloaded(n, true));
    const pending = loads.get(n);
    if (pending) {
      // If ordinary demand joins a diagnostics request, measure only the ordinary demand's wait.
      if (measure && pending.passive) {
        pending.passive = false;
        pending.span = beginLoad(n);
      }
      return pending.promise;
    }
    const wireUndo = u => { if (u?.scheduler && !u.scheduler()) u.scheduler(globalThis.WaffleIdle); };
    const files = missing(m);
    if (!files.length) {
      if (n === "WaffleUndoStore") wireUndo(globalThis[n]);
      return Promise.resolve(globalThis[n]);
    }
    if (!doc()?.createElement) return Promise.reject(unloaded(n));
    const flight = {passive:!measure, span:measure ? beginLoad(n) : null, promise:null};
    // Told when all of its files have ended, so that a request made then starts afresh.
    flight.promise = Promise.allSettled([...files.map(script), ...(m.css || []).map(sheet)]).then(ends => {
      loads.delete(n);
      if (missing(m).length) {
        lost.add(n);
        flight.span?.end("failed");
        throw ends.find(end => end.status === "rejected")?.reason || unloaded(n);
      }
      lost.delete(n);
      if (n === "WaffleUndoStore") wireUndo(globalThis[n]);
      loaded(n);
      flight.span?.ready();
      flight.span?.end("completed");
      return globalThis[n];
    });
    loads.set(n, flight);
    return flight.promise;
  }
  // A module that only holds data, such as a worker's source text, can be let go once it is used: its global and
  // script element go, and the next need() runs its script again (from the browser's cache).
  function release(n) {
    const m = MODULES[n];
    if (!m || loads.has(n) || globalThis[n] == null) return false;
    for (const src of m.scripts) {
      scripts.delete(src); done.delete(src);
      for (const s of doc()?.querySelectorAll?.("script[src]") || []) if (s.getAttribute("src") === src) s.remove();
    }
    delete globalThis[n];
    return true;
  }
  let engineMissing = false;
  const loadEngine = measure => load("WaffleEngine", measure).then(e => e.loadBrowser?.());
  const withoutEngine = error => {
    if (globalThis.ATRIUM_ENGINE === "wasm") throw error;
    engineMissing = true; // Board work can still run its JS kernels if the bridge itself is missing.
  };
  const engineAllowed = () => !engineMissing && doc()?.visibilityState !== "hidden" && globalThis.WafflePower?.visible?.() !== false;
  // The engine for a live refill with stale pours, by the rule of forAction: what loads it, else null (it
  // has loaded, is missing or may not load now). Asking loads nothing: opening a board leaves it unloaded.
  const engine = () => engineAllowed() && !has("WaffleEngine") ? () => loadEngine().catch(withoutEngine) : null;
  function need(names, options) {
    const wanted = list(names), measure = options?.measure !== false;
    // Dependencies are requested first; async=false keeps their execution order.
    // A failure is told when all have ended, as in load().
    return Promise.allSettled(closure(wanted).map(n => {
      // A name with no module of its own may be defined by another module of the same request
      // (WaffleProjectRules comes with WaffleRules): it is looked for once those have loaded.
      if (!MODULES[n] && wanted.length > 1) return null;
      if (n !== "WaffleEngine") return load(n,measure);
      return loadEngine(measure).catch(error => {
        if (wanted.length === 1) throw error;
        withoutEngine(error);
      });
    })).then(ends => {
      const failed = ends.find(end => end.status === "rejected");
      if (failed) throw failed.reason;
      const out = wanted.map(n => { if (globalThis[n] == null && !(n === "WaffleEngine" && engineMissing)) throw unloaded(n, !MODULES[n]); return globalThis[n]; });
      return Array.isArray(names) ? out : out[0];
    });
  }
  // Keep first-use controls in their original position and preserve any field being edited.
  // Reselecting or replacing the panel while the script loads discards its old insertion point.
  function appendOnLoad(name, parent, build, info) {
    const d = parent.ownerDocument, wasConnected = parent.isConnected;
    const marker = d.createComment(name);
    parent.append(marker);
    // A control can request another control while the outer fragment is being assembled.
    // Its marker moves into the live section when the outer fragment is inserted (or into its body).
    const current = () => parent.nodeType === 11 && marker.isConnected || parent.contains(marker) && (!wasConnected || parent.isConnected);
    need(name).then(ui => {
      if (!current()) return;
      const fields = d.createDocumentFragment();
      build(ui, fields);
      marker.replaceWith(fields);
    }, e => {if (current()) info?.(e.message);});
  }
  const pending = names => closure(names).some(n => loads.has(n));

  const idle = cb => (globalThis.WaffleIdle ? WaffleIdle.idle(cb, {timeout: 2000}) : globalThis.requestIdleCallback ? requestIdleCallback(cb, {timeout: 2000}) : setTimeout(cb, 50));
  const cancelIdle = id => globalThis.WaffleIdle ? WaffleIdle.cancel(id) : globalThis.cancelIdleCallback ? globalThis.cancelIdleCallback(id) : clearTimeout(id);
  const visible = () => doc()?.visibilityState !== "hidden" && globalThis.WafflePower?.visible?.() !== false;
  const mayPrepare = () => visible() && !globalThis.WafflePower?.efficient?.();
  const preparations = new Set();
  function cancelPreparations() { for (const stop of preparations) stop(); }
  function prefetch(names) {
    let ticket = null, stopped = false;
    function stop() {
      stopped = true;
      if (ticket != null) cancelIdle(ticket);
      preparations.delete(stop);
    }
    if (!mayPrepare()) return stop;
    const queue = closure(names).filter(n => MODULES[n] && missing(MODULES[n]).length);
    function next() {
      if (stopped || !queue.length || !mayPrepare()) { stop(); return; }
      ticket = idle(() => {
        ticket = null;
        if (stopped || !mayPrepare()) { stop(); return; }
        load(queue.shift()).then(next, stop);
      });
    }
    preparations.add(stop);
    next();
    return stop;
  }
  function forAction(action, kind) {
    const v = ACTIONS[action];
    if (!v) return null;
    const names = Array.isArray(v) ? v : v[kind];
    // Board commands that use these kernels opt in. Interactive routing uses its own JS search.
    if (kind === "pcb" && ["repour", "repour-selected", "drc", "connectivity"].includes(action) && engineAllowed()) return [...(names || []), "WaffleEngine"];
    return names?.length ? names : null;
  }
  // Modules model.validate() consults for project fields, so opened files validate fully.
  // Sheet symbols make a project hierarchical; repeated sheets need WaffleMultichannel.
  const hierarchical = project => !!project?.documents?.some?.(d => d?.kind === "schematic" && d.items?.some?.(i => i?.kind === "sheetsymbol"));
  // TrueType, barcode or knockout text on a board, in its imported annotations or in a footprint.
  const richText = t => t?.font === "truetype" || t?.font === "barcode" || t?.inverted === true;
  const richShapes = f => f?.shapes?.some?.(richText);
  const richBoard = project => !!project?.documents?.some?.(d => d?.kind === "pcb" && (d.items?.some?.(i => richText(i) || richShapes(i?.footprint)) ||
    Object.values(d.pcbDrawing?.annotations || {}).some(rows => Array.isArray(rows) && rows.some(richText)))) || !!project?.library?.some?.(def => richShapes(def?.footprint));
  // What Timing vision and the problem markers have stored: their menu entries show it before the tool loads.
  function toolSettings(key) {
    try { return JSON.parse(globalThis.localStorage?.getItem(key) || "null") || {}; }
    catch { return {}; } // silent: probe: storage is off, or the text is the tool's to report
  }
  const timingVision = () => toolSettings("atrium-timing-vision");
  function boardRenderers(project) {
    const out = [];
    // Reference-only board rows need no geometry. Materialized owners can inspect
    // copper synchronously on their first frame, including after a folder reload.
    if ((!globalThis.WaffleGeometryCurves || !globalThis.WaffleConnectivity) && project?.documents?.some?.(d =>
      d?.kind === "pcb" && (Array.isArray(d.items) || d.boardShape?.cutouts?.length))) {
      if (!globalThis.WaffleGeometryCurves) out.push("WaffleGeometryCurves");
      if (!globalThis.WaffleConnectivity) out.push("WaffleConnectivity");
    }
    if (!globalThis.WaffleNetsPanel && (project?.netColors || project?.documents?.some?.(d => d.kind === "pcb" && Object.keys(d.netColors || {}).length)))
      out.push("WaffleNetsPanel");
    if ((!globalThis.WafflePCBPours || !globalThis.WafflePourPaint) && project?.documents?.some?.(d => d.kind === "pcb" && d.pcbDrawing?.pours?.length))
      out.push("WafflePourPaint");
    if (!globalThis.WafflePCBText && project?.documents?.some?.(d => d.kind === "pcb" && d.items?.length))
      out.push("WafflePCBText");
    if (!globalThis.WafflePCBNetLabels && project?.documents?.some?.(d => d.kind === "pcb" && d.items?.length))
      out.push("WafflePCBNetLabels");
    if (!globalThis.WafflePCBTextRich && richBoard(project)) out.push("WafflePCBTextRich");
    if (!globalThis.WaffleDesignators && project?.documents?.some?.(d => d.kind === "pcb" && d.items?.some(i => i.designator)))
      out.push("WaffleDesignators");
    const boards = project?.documents?.filter?.(d => d?.kind === "pcb") || [];
    // Which lands a hole has on a board of several stacks: every reader of its copper asks, the first frame included.
    if (!globalThis.WaffleRigidFlex && boards.some(d => WaffleLayers.splitStack(d))) out.push("WaffleRigidFlex");
    if (!globalThis.WaffleLengthUI && boards.some(d => d.lengthTuning?.meanders?.length)) out.push("WaffleLengthUI");
    else if (!globalThis.WaffleLength && boards.length && timingVision().always) out.push("WaffleLength");
    if (!globalThis.WaffleCanvasBoardBatches && project?.documents?.some?.(d => globalThis.WaffleCanvas?.needsBoardBatches?.(d)))
      out.push("WaffleCanvasBoardBatches");
    return out;
  }
  function validatorsFor(project) {
    const documents = Array.isArray(project?.documents) ? project.documents : [];
    const out = [];
    if (documents.some(d=>d?.items?.some?.(i=>i?.widget))) out.push("WaffleWidgetCatalogue");
    if (documents.some(d=>d?.kind==="schematic" && d.items?.some?.(i=>i?.sticky || i?.callout || i?.ink))) out.push("WaffleReviewNotes");
    if (documents.some(d=>d?.items?.some?.(i=>i?.widget?.state?.tableVersion===1))) out.push("WaffleTableData","WaffleNotebook");
    if (project?.bomViews != null) out.push("WaffleBOM");
    if (project?.layoutBlocks != null) out.push("WaffleBlocks");
    if (project?.ruleSets != null) out.push("WaffleRuleSets");
    if (documents.some(d => d?.kind === "panel")) out.push("WafflePanel");
    if (documents.some(d => d?.kind === "drawing")) out.push("WaffleDrawingUI");
    if (project?.variants != null) out.push("WaffleVariants");
    if (documents.some(d => d.kind === "schematic" &&
        d.items?.some?.(i => i?.kind === "calculation" || i?.kind === "textframe" && i.calculation != null))) out.push("WaffleCalculationRecords");
    if (project?.revision != null || project?.revisions != null || project?.revisionStore != null) out.push("WaffleRevisions");
    if (project?.multichannel != null || hierarchical(project)) out.push("WaffleMultichannel");
    if (documents.some(d => d?.kind === "schematic" && d.items?.some?.(i => i?.kind === "harnessconnector" || i?.kind === "signalharness" || i?.harnessType || i?.entries?.some?.(e => e?.harnessType)))) out.push("WaffleSchHarness");
    // A restored Altium appearance paints a symbol only while its fingerprint (a SHA-256) still matches.
    if (documents.some(d => d?.kind === "schematic" && Object.keys(d.schRestored?.definitions || {}).length)) out.push("WaffleSourceFile");
    // Rule sets are validated by WaffleRules; boards also want the rest of the board core.
    if (project?.rules != null || documents.some(d => d?.kind === "pcb" || d?.rules != null)) out.push("WaffleRules");
    if (WaffleRuleScopeDemand(project?.rules) || documents.some(d=>WaffleRuleScopeDemand(d?.rules))) out.push("WaffleDesignQuery");
    if (project?.signals != null) out.push("WaffleSignals");
    if (documents.some(d => d?.items?.some?.(i => i?.url))) out.push("WaffleSchObjectInspector");
    if (documents.some(d => d?.kind === "schematic" && d.items?.some?.(i => i?.kind === "textframe" && i.math === true))) out.push("WaffleMath");
    if (documents.some(d => d.items?.some(i => i.richText))) out.push("WaffleNotebook");
    if (documents.some(d => d.items?.some(i => i.kind === "imageMarkup"))) out.push("WaffleSchNoteMarkup", "WaffleNotebookImages");
    else if (documents.some(d => d.items?.some(i => i.kind === "image" && i.asset))) out.push("WaffleNotebookImages");
    return out.concat(boardRenderers(project));
  }
  // The code of what follows an edit (WaffleCommit) loads with the content: a project before it is shown (forProject),
  // what an edit is about to bring in before the edit ({documents, library}: a promise, or null when all is here), and all
  // of it before other people edit along (forContent()). A file that does not load holds nobody up: `failed` tells the
  // commit, which makes the edit without it and says so.
  const failed = name => globalThis[name] == null && lost.has(name);
  function forContent(project, brought) {
    const names = WaffleCommit.needs(project, brought).filter(name => MODULES[name]);
    return names.length ? Promise.allSettled(names.map(name => need(name))) : null;
  }
  const forProject = project => Promise.all([need(validatorsFor(project)), Array.isArray(project.documents) && Array.isArray(project.library) ? forContent(project) : null]);
  const forPart = (project, kind, def) => forContent(project, {documents: [{kind, items: [{def: def.id}]}], library: [def]});
  function register(name, spec, actions = []) {
    MODULES[name] = {scripts: [...spec.scripts], css: spec.css ? [...spec.css] : undefined, deps: spec.deps ? [...spec.deps] : undefined};
    if (spec.scripts.length === 1) DEFINES[spec.scripts[0]] ??= name;
    if (registeringBuiltins) on([name], ...actions);
    else for (const a of actions) ACTIONS[a] = [name];
  }
  // Files in dependency order, for runners that load them without a DOM.
  function files(names = Object.keys(MODULES)) {
    const out = [];
    for (const n of closure(names)) {
      if (!MODULES[n]) throw Error(n + " is not a module.");
      for (const s of MODULES[n].scripts) if (!out.includes(s)) out.push(s);
    }
    return out;
  }
  // The app scripts this page has run, eager and lazy.
  const loadedFiles = () => [...doc().querySelectorAll("script[src]")].map(s => s.getAttribute("src"));
  const stylesheets = () => [...new Set(Object.values(MODULES).flatMap(m => m.css || []))];

  // ---- stubs for lazy modules that register things at load time --------------------------
  function stubCommands() {
    const K = globalThis.WaffleKeymap;
    if (!K?.registerCommand) return;
    // Keymap commands of lazy modules, registered here and nowhere else: [id, action, title, category, key, when, edits, needs, short]
    // (keymap.js has the last two). Each dispatches its editor action, which loads the module through the editor's gate
    // (editor.js lazyGate). A module that is not loaded has no bus and no channel of its own.
    const COMMANDS = {
      WaffleLibrary: [["library-panel", "Library panel", "Window", "T L", "Library"], ["library-workspace", "Library workspace tab", "Window", null, "Library tab"],
        ["footprint-wizard", "IPC footprint wizard…", "Tools", "T F"],
        ["footprint-editor", "New footprint / edit selected footprint…", "Tools", null, "New / edit footprint"], ["symbol-editor", "New symbol / edit selected symbol…", "Tools", "T Y", "New / edit symbol"],
        ["library-sources", "Library sources…", "Tools", null]].map(([id, t, c, k, short]) => ["library:" + id, id, t, c, k, "", "", undefined, short]),
      WaffleMultichannelUI: [["multichannel:multichannel", "multichannel", "Multichannel…", "Project", null], ["multichannel:mc-sync", "mc-sync", "Update board from channels", "Design", "D M U"],
        ["multichannel:room-replicate", "room-replicate", "Copy room formats…", "Design", "D M C", "pcb"]],
      WaffleSchChannels: [["channels:repeat", "sch-repeat-channels", "Repeat selection as channels…", "Edit", null, "schematic", "", undefined, "Repeat as channels"],
        ["channels:toggle-collapse", "sch-toggle-channel-collapse", "Stack or expand channels", "View", null, "schematic", "",
          ["Select a channel of the group to stack or expand.", () => !!globalThis.WaffleSchChannels?.groupToStack()]]],
      WaffleMultiRoute: [["bus:route-bus", "route-bus", "Interactive bus routing", "Place", "P M", "pcb", "document"],
        ["bus:tune-group", "bus-tune-group", "Tune bus group", "Routing", null, "pcb", "document",
          ["Select tracks of the bus (two or more nets), or route a bus first.", f => globalThis.WaffleBusRoute?.netsToTune(f.items).length > 1 ||
            new Set(f.items.filter(i => i.net && (i.kind === "track" || i.kind === "via")).map(i => i.net)).size > 1]],
        ["bus:reroute", "bus-reroute", "Re-route bus", "Routing", null, "pcb", "document",
          ["Select a track of a bus routed in this session (Route › Interactive bus routing).", f => f.items.some(i => globalThis.WaffleBusRoute?.owns(i.id))]]],
      WaffleRooms: [["room-move", "Move room", "D M M"], ["rooms-fit", "Fit rooms to components", "D M F", "document"], ["rooms-lock", "Lock or unlock rooms", null, "document"],
        ["rooms-show", "Show rooms", null], ["room-delete", "Delete room", null, "document"]].map(([id, t, k, edits]) => ["rooms:" + id, id, t, "Design", k, "pcb", edits]),
      WafflePCBAnnotate: [["pcb-annotate", "pcb-annotate", "Positional re-annotate PCB…", "Tools", null, "pcb"],
        ["board-channel-overrides", "board-channel-overrides", "Board-level channel designators…", "Tools", null]]
    };
    // Keys of focused lists in lazy modules (registerCommand `focus`): [id, title, category, keys, focus, extra].
    // The list runs them through WaffleKeymap.focusBinding, so they need no module code and are
    // registered whether or not the module has loaded. Library: library-ui.js and library-workspace.js;
    // views and slides: packages/slides-views/views-panel.js.
    /** @type {[string, string, string, string[], string, {repeatable?: boolean}?][]} */
    const LIST_COMMANDS = [["library-edit-symbol", "Library: edit symbol", "Edit", ["E"], "library"],
      ["library-edit-footprint", "Library: edit footprint", "Edit", ["Shift+E"], "library"],
      ["library-duplicate", "Library: duplicate component", "Edit", ["Mod+D"], "library"],
      ["library-delete", "Library: delete component", "Edit", ["Backspace", "Delete"], "library"],
      ["views-rename", "Saved views: rename view", "View", ["F2"], "views"],
      ["views-copy-link", "Saved views: copy link", "View", ["Mod+C"], "views"],
      ["views-remove", "Saved views: remove views", "View", ["Backspace", "Delete"], "views"],
      ["slides-move-earlier", "Slides: move slide earlier", "View", ["Alt+Left"], "slides", {repeatable: true}],
      ["slides-move-later", "Slides: move slide later", "View", ["Alt+Right"], "slides", {repeatable: true}],
      ["slides-remove", "Slides: remove slide", "View", ["Backspace", "Delete"], "slides"],
      ["slides-present", "Slides: present from this slide", "View", ["F5", "Mod+Enter"], "slides"]];
    for (const [id, action, title, category, key, when, edits, needs, short] of Object.values(COMMANDS).flat()) {
      try { if (!K.command?.(id)) K.registerCommand({id, title, category, action, edits, needs, short, ...(when ? {when} : {}), defaultKeys: key ? [key] : []}); } catch { /* built in */ }
    }
    for (const [id, title, category, keys, focus, extra] of LIST_COMMANDS) {
      try { if (!K.command?.(id)) K.registerCommand({id, title, category, action: id, focus, ...extra, defaultKeys: keys}); } catch { /* built in */ }
    }
    const N = globalThis.WaffleNavCommon;
    // What the menu bar's rows of modules that are not loaded show until they are (index.html has the rows).
    const show = rows => { for (const [action, on] of Object.entries(rows)) N?.setChecked?.(action, on); };
    // Those that show a preference follow it when another window changes it.
    const setting = key => globalThis.WafflePref?.legacyValue?.(key), shown = key => setting(key) !== false;
    const followed = () => show({"insights-markers": shown("insights.markers"), "return-path-live": shown("routing.liveReturnPath"),
      "route-suggest-toggle": shown("routing.suggest"), "pour-live": setting("pcb.livePours") !== "manual"});
    followed();
    show({"drc-online": globalThis.WaffleDRCView?.enabled() ?? true, "timing-vision-live": timingVision().live !== false, "drc-markers": toolSettings("atrium-drc-markers").visible !== false});
    globalThis.addEventListener?.("storage", ({key}) => {
      if (key === "atrium.prefs") followed();
      // When another window switches one of these two, the tool loads here too and shows what is stored.
      const name = {"atrium-timing-vision": "WaffleTiming", "atrium-drc-markers": "WaffleChecks"}[key], H = globalThis.WaffleNavHost;
      if (name && !has(name)) need(name).then(() => H.invalidate(), e => H.info(e.message));
    });
  }
  // Coalesce updates for newly available readers. A channel load also updates the Projects
  // tree, so it supersedes a board-only redraw in the same batch.
  let notify = 0;
  function loaded(name) {
    if (name !== "WaffleMultichannel" && (notify || !BOARD.includes(name) && !["WaffleVariants", "WafflePCBText", "WafflePCBTextRich", "WafflePCBNetLabels", "WaffleLength"].includes(name))) return;
    clearTimeout(notify);
    notify = setTimeout(() => { notify = 0; try { globalThis.WaffleNavHost?.moduleLoaded?.(name); } catch (e) { globalThis.console?.error?.(e); } }, 0);
  }
  // The visible board uses these readers for layers, objects, fills and design rules.
  const BOARD = ["WaffleStackup", "WaffleViaStack", "WafflePolygonPour", "WafflePolygonPourUI", "WaffleRooms", "WaffleRules", "WafflePCBDraw", "WafflePCBDrawUI"];
  function launchUpdateDue(version) {
    if (!version) return false;
    try {
      const store = globalThis.localStorage;
      let saved;
      try { saved = JSON.parse(store?.getItem("atrium.update") || "null"); } catch {saved = null;}
      if (saved?.format === "atrium-update" && saved.version > 1) return false;
      const state = saved?.format === "atrium-update" ? saved : {format: "atrium-update", version: 1};
      if (!state.lastVersion) {
        state.lastVersion = version;
        store?.setItem("atrium.update", JSON.stringify(state));
      }
      if (state.lastVersion !== version) return true;
      const optedIn = (globalThis.WafflePrefs || globalThis.WafflePref)?.get("general.updateCheck") === true;
      return optedIn && Date.now() - (state.lastCheck || 0) >= 86400000;
    } catch {return (globalThis.WafflePref?.get?.("general.updateCheck") === true);}
  }
  // The evaluator and the control load when a numeric entry is used. The Rules editor loads them as it opens (its
  // entry declares them), so its unsaved-changes guard sees text from the first key.
  function numericField(input, options) {
    input.waffleNumeric=options;
    const ui=globalThis.WaffleNumericFields;
    if(options.target && ui?.hasRejected?.(options)){
      queueMicrotask(()=>{if(input.isConnected && !ui.draft?.(input))ui.attach(input,options);});
      return input;
    }
    const entries=options.target && globalThis.WaffleNavHost?.project?.()?.numericExpressions;
    if(Array.isArray(entries) && entries.length)need("WaffleNumericFields").then(ui=>{if(input.isConnected)ui.attach(input,options);},err=>globalThis.WaffleNavHost?.info?.(err.message));
    return input;
  }
  function numericText(input, select = true) {
    input.dataset.numericNative="";
    input.setAttribute("role","spinbutton");
    input.type="text";
    input.inputMode="text";
    // Preserve the Preferences stepper's caret unless the numeric fields experiment is enabled.
    if (select && (!input.closest?.(".prf-stepper") || globalThis.WaffleLabs?.butterEnabled?.("numericFields"))) input.select();
  }
  function numericFocus(event) {
    const input=event.target;
    if (input?.tagName!=="INPUT" || input.disabled || input.readOnly || input.classList.contains("ui-pager-input") ||
        !(input.type==="number" || input.waffleNumeric || input.dataset?.numericUnit!=null || input.inputMode==="decimal")) return;
    // An ordinary unbound spinner keeps the browser's original synchronous commit.
    if(input.type==="number" && !input.waffleNumeric && input.dataset.unit==null && !input.waffleNativeNumber){
      const native=(input.ownerDocument || doc()).createElement("input");native.type="number";
      input.waffleNativeNumber=()=>{
        native.min=input.min;native.max=input.max;native.step=input.step || "any";native.value=input.value;
        if(!Number.isFinite(native.valueAsNumber) || !native.validity.valid)return null;
        return input.dataset.numericUnit==="mm" ? String(Math.round(native.valueAsNumber*1e6)/1e6) : native.value;
      };
    }
    const ui=globalThis.WaffleNumericFields;
    if (ui) {ui.attach(input).enter();return;}
    if (input.waffleNumericWaiting) return;
    input.waffleNumericWaiting=true;input.waffleNumericType=input.type;input.waffleNumericBefore=input.value;
    if (input.type==="number") numericText(input);
    let edited=false,commit=false,submit=false;
    const hold=e=>{
      const change=e.type==="change";
      if (change && input.closest(".prf-stepper") && Number.isFinite(Number(input.value)) && input.value.trim()) {
        edited=commit=false;queueMicrotask(()=>{input.waffleNumericBefore=input.value;});return;
      }
      const text=change && !input.waffleNumeric ? input.waffleNativeNumber?.() : null;
      if(typeof text==="string"){
        input.type="number";input.value=text;input.waffleNumericBefore=text;
        edited=commit=false;input.removeEventListener("input",hold,true);
        input.dispatchEvent(new Event("input",{bubbles:true}));input.addEventListener("input",hold,true);return;
      }
      edited=true;commit ||= e.type==="change";input.waffleNumericEdited=true;
      if(commit)numericCommits.add(input);
      if(e.type!=="input" || !input.waffleNumeric?.nativeInput?.(input.value))e.stopImmediatePropagation();
    };
    const key=e=>{if(e.key==="Enter" && edited && !e.isComposing &&
      !(input.closest(".prf-stepper") && input.value.trim() && Number.isFinite(Number(input.value)))){e.preventDefault();e.stopImmediatePropagation();commit=true;submit=true;}};
    input.addEventListener("input",hold,true);input.addEventListener("change",hold,true);input.addEventListener("keydown",key,true);
    const cleanup=()=>{input.removeEventListener("input",hold,true);input.removeEventListener("change",hold,true);input.removeEventListener("keydown",key,true);delete input.waffleNumericWaiting;delete input.waffleNumericEdited;};
    const ready=need("WaffleNumericFields").then(module=>{
      cleanup();const control=module.attach(input);
      if(edited){control.changed();if(commit)return control.commit().then(ok=>{if(ok && submit && input.isConnected)input.form?.requestSubmit?.();return ok;});}
      return true;
    },()=>{cleanup();input.type=input.waffleNumericType;return true;}).catch(()=>false);
    numericLoads.add(ready);ready.then(()=>{numericLoads.delete(ready);numericCommits.delete(input);});
  }
  // Waits for every numeric draft to commit, including one typed while numeric-fields.js was still loading.
  // Resolves false when a commit was rejected, so the caller keeps the field and its message for correction.
  // numericCommits: fields left while numeric-fields.js was loading, whose commit waits for it.
  const numericLoads=new Set(),numericCommits=new Set();
  function finishNumericEdits(host=globalThis.WaffleNavHost) {
    const finish=()=>globalThis.WaffleNumericFields?.finishEdits?.(host);
    if(!numericLoads.size)return finish();
    return Promise.all([...numericLoads]).then(async loaded=>{const ok=await finish();return loaded.every(Boolean) && ok!==false;});
  }
  // Leaving a number field by a press elsewhere (another object on the canvas, a document in the Projects
  // tree, another rule) commits it as Tab does, before the press acts, while its field, document and
  // selection are still current. A value still evaluating, or waiting for numeric-fields.js, holds the press
  // and the input after it until the value has landed. Then that input is delivered in order, so the press
  // selects, drags or opens what it pressed. A press whose value asked a question (a design rule, locked
  // objects) is dropped, so it does not act under the question. Typing in a text field is never held.
  // Holding lasts as long as the calculation, three seconds at most.
  const leavingTypes=["pointerdown","pointermove","pointerup","pointercancel","mousedown","mousemove","mouseup",
    "click","dblclick","auxclick","contextmenu","keydown","keypress","keyup","touchstart","touchmove","touchend","touchcancel",
    "wheel","gesturestart","gesturechange","gestureend"];
  const textField="input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=button],[type=submit],[type=reset],[type=file],[type=image]),textarea,[contenteditable]:not([contenteditable=false])";
  // A commit still running after the cap is abandoned: it no longer holds input.
  const leavingReplays=new WeakSet(),abandoned=new WeakSet();
  let leaving=null;
  const runningCommits=()=>[...numericCommits,...globalThis.WaffleNumericFields?.inFlight?.() || []].filter(c=>!abandoned.has(c));
  const numericBusy=()=>{
    for(const c of numericCommits)if(!abandoned.has(c))return true;
    const flying=globalThis.WaffleNumericFields?.inFlight?.();
    if(flying)for(const c of flying)if(!abandoned.has(c))return true;
    return false;
  };
  const numericDraft=input=>input?.tagName==="INPUT" && !!(globalThis.WaffleNumericFields?.draft?.(input) || input.waffleNumericWaiting && input.waffleNumericEdited);
  const eventDoc = e => e?.target?.ownerDocument || (e?.target?.nodeType === 9 ? e.target : doc());
  function openModals(d = doc()) {
    try {return new Set(d.querySelectorAll("dialog:modal"));} catch {return new Set(d.querySelectorAll("dialog[open]"));}
  }
  const askedSince=(before, d = doc())=>[...openModals(d)].find(dialog=>!before.has(dialog));
  async function numericLanded() {
    const deadline=Date.now()+3000;
    while(numericBusy() && Date.now()<deadline)
      await Promise.race([Promise.allSettled([...numericLoads,...globalThis.WaffleNumericFields?.inFlight?.() || []]),
        new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now())))]);
    for(const commit of runningCommits())abandoned.add(commit);
  }
  // A key in a form field acts on it natively (typing and its shortcuts and Undo in a text field, arrows on a
  // radio, range or select), so it is never held; a click it causes still waits. Any other key waits.
  const formField=textField+",input,select";
  const typing=e=>e.type.startsWith("key") && !!e.target?.closest?.(formField);
  function holdInput(e) {
    if(typing(e))return;
    if(leaving.dropping) {
      // A press dropped under a question: the rest of it, through its click, goes nowhere.
      const compat=/^(mouse|touch)/.test(e.type) || /click|contextmenu/.test(e.type);
      if(!(e.pointerId!=null && leaving.dropping.has(e.pointerId)) && !compat)return;
      e.preventDefault();e.stopImmediatePropagation();
      if((e.type==="pointerup" || e.type==="pointercancel") && leaving.dropping.delete(e.pointerId)){
        // Only document-level watchers hear that the press ended (the preview line under the field is released).
        const d = eventDoc(e), PE = d?.defaultView?.PointerEvent || PointerEvent;
        const end=new PE("pointercancel",{pointerId:e.pointerId,pointerType:e.pointerType,bubbles:true});
        leavingReplays.add(end);d?.dispatchEvent(end);
        const done=leaving;if(!done.dropping.size)setTimeout(()=>{if(leaving===done)leaving=null;},0);
      }
      return;
    }
    e.stopImmediatePropagation();
    // The browser must not act on input before it is delivered: a key (its replay does what the browser
    // would, see keyAction), activation (a click toggles or submits only when delivered), its own context
    // menu, autoscroll, history buttons, and scrolling, zooming or text selection on a design canvas.
    const canvas=e.target?.tagName==="CANVAS";
    if(e.type.startsWith("key") || /click|contextmenu/.test(e.type) || e.button===3 || e.button===4 ||
      e.type==="mousedown" && (e.button!==0 || canvas) || canvas && /^(wheel|gesture)/.test(e.type))e.preventDefault();
    leaving.queue.push({event:e,target:e.target,at:pressedAt(e)});
  }
  // Where a held pointer event pressed: the point on the design (the camera can move while it waits), or on
  // the element it pressed (the layout can move).
  function pressedAt(e) {
    const t=e.target;
    if(typeof e.clientX!=="number" || !t?.getBoundingClientRect)return null;
    const r=t.getBoundingClientRect(),host=globalThis.WaffleNavHost,view=host?.canvas?.()===t ? host.view?.() : null;
    return {left:r.left,top:r.top,view,world:view?.screenToWorld?.([e.clientX-r.left,e.clientY-r.top])};
  }
  // One shift per pressed element, taken before anything replays (a replayed pan or zoom moves the camera
  // again): its first held event lands on the same design point, or the same place on the element, and the
  // rest keep their offsets from it.
  function shifts(queue) {
    const out=new Map(),view=globalThis.WaffleNavHost?.view?.();
    for(const {event,target,at} of queue){
      if(!at || out.has(target) || !target.isConnected)continue;
      const r=target.getBoundingClientRect(),screen=at.world && at.view===view && view.worldToScreen?.(at.world);
      out.set(target,screen ? [r.left+screen[0]-event.clientX,r.top+screen[1]-event.clientY] : [r.left-at.left,r.top-at.top]);
    }
    return out;
  }
  function shifted(event,[dx,dy]=[0,0]) {
    if(!dx && !dy)return event;
    return new Proxy(event,{get:(e,k)=>k==="clientX" || k==="screenX" ? e[k]+dx : k==="clientY" || k==="screenY" ? e[k]+dy : e[k]});
  }
  function dropPresses(queue) {
    const down=new Set();
    for(const {event} of queue){
      if(event.type==="pointerdown")down.add(event.pointerId);
      else if(event.type==="pointerup" || event.type==="pointercancel")down.delete(event.pointerId);
    }
    const dropping=leaving=down.size ? {dropping:down} : null;
    if(dropping)setTimeout(()=>{if(leaving===dropping)leaving=null;},3000);
  }
  // A replayed key that nothing took does what the browser would have done with it outside a form field:
  // Tab moves focus in the browser's order, Enter or Space presses the focused button, Escape closes the top
  // modal dialog or popover. Other keys have no action there that the app leaves to the browser (its
  // clipboard keys, Select All and shortcuts run through the keymap).
  const pressable="button,summary,a[href]";
  /** @param {Document} [d] @returns {(HTMLDialogElement & {requestClose?: () => void}) | null} */
  function topModal(d = doc()) {
    try {return /** @type {(HTMLDialogElement & {requestClose?: () => void}) | null} */ ([...d.querySelectorAll("dialog:modal")].at(-1) || null);} catch {return null;}
  }
  function tabOrder(scope) {
    const radios=new Map(),order=[];
    for(const el of scope.querySelectorAll("a[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable]")){
      if(el.tabIndex<0 || el.disabled || el.matches(":disabled") || el.closest("[inert]") || !el.getClientRects().length)continue;
      if(el.type==="radio" && el.name){ // a radio group is one stop: its checked radio, else its first
        const group=radios.get(el.form?.id+"\u0000"+el.name);
        if(group){if(el.checked)order[group.at]=el;continue;}
        radios.set(el.form?.id+"\u0000"+el.name,{at:order.length});
      }
      order.push(el);
    }
    // Positive tab indexes come first, in index order, then the rest in document order.
    return order.map((el,i)=>[el,i]).sort(([a,i],[b,j])=>(a.tabIndex||Infinity)-(b.tabIndex||Infinity) || i-j).map(([el])=>el);
  }
  function keyAction(key,target, d = eventDoc({target})) {
    if(key.defaultPrevented || key.type!=="keydown" || key.ctrlKey || key.metaKey || key.altKey)return;
    const focused=d.activeElement && d.activeElement!==d.body ? d.activeElement : target;
    if(key.key==="Tab"){
      const order=tabOrder(topModal(d) || d),step=key.shiftKey ? -1 : 1;
      let at=order.indexOf(focused);if(at<0)at=key.shiftKey ? order.length : -1;
      for(let i=at+step;i>=0 && i<order.length;i+=step){order[i].focus();if(d.activeElement===order[i])break;}
    } else if(key.key==="Escape"){
      const dialog=topModal(d);
      if(dialog){if(dialog.requestClose)dialog.requestClose();else if(dialog.dispatchEvent(new (d.defaultView?.Event || Event)("cancel",{cancelable:true})))dialog.close();}
      else {try {/** @type {HTMLElement | undefined} */ ([...d.querySelectorAll(":popover-open")].at(-1))?.hidePopover();} catch {/* no popovers here */}}
    } else if((key.key==="Enter" || key.key===" ") && focused.matches?.(key.key===" " ? "button,summary" : pressable) && !focused.disabled) {
      focused.click();
    }
  }
  function replay(queue,before, d = doc()) {
    const capture=new Map(),moved=shifts(queue);let quietMouse=false;
    for(const {event,target:original,at} of queue){
      if(askedSince(before, d)){dropPresses(queue.slice(queue.findIndex(q=>q.event===event)));return;}
      const pointer=event.pointerId!=null,point=typeof event.clientX==="number";
      if(quietMouse && /^mouse(down|move|up)$/.test(event.type))continue;
      let target=event.type.startsWith("key") ? d.activeElement || d.body :
        pointer && capture.get(event.pointerId)?.hasPointerCapture?.(event.pointerId) ? capture.get(event.pointerId) : original;
      if(!target?.isConnected)target=point && d.elementFromPoint(event.clientX,event.clientY) || d.body;
      let copy;
      try {copy=new event.constructor(event.type,at ? shifted(event,moved.get(original)) : event);} catch {continue;}
      leavingReplays.add(copy);target.dispatchEvent(copy);
      keyAction(copy,target,d);
      if(event.type==="pointerdown"){
        capture.set(event.pointerId,target);
        if(event.pointerType==="mouse")quietMouse=copy.defaultPrevented; // as the browser does after a cancelled pointerdown
      } else if(event.type==="pointerup" || event.type==="pointercancel"){
        if(target.hasPointerCapture?.(event.pointerId))target.releasePointerCapture(event.pointerId);
        if(event.pointerType==="mouse")quietMouse=false;
      }
    }
  }
  // A press on a scroll bar scrolls: it does not leave the field.
  function onScrollBar(e) {
    const t=e.target;
    if(t?.closest?.(".ui-scroll-thumb"))return true;
    if(!t?.getBoundingClientRect || !t.clientWidth && !t.clientHeight)return false;
    const r=t.getBoundingClientRect(),x=e.clientX-r.left-t.clientLeft,y=e.clientY-r.top-t.clientTop;
    return x>=t.clientWidth && t.scrollHeight>t.clientHeight || y>=t.clientHeight && t.scrollWidth>t.clientWidth;
  }
  function leavingInput(e) {
    if(leavingReplays.has(e))return;
    if(leaving){holdInput(e);return;}
    // A host's touch contacts arrive untrusted, from pointer id 1e6 (editor.js __waffleDirectTouch).
    if(e.type!=="pointerdown" && e.type!=="keydown" || !e.isTrusted && !(e.pointerId>=1e6))return;
    const d=eventDoc(e),active=d?.activeElement,target=e.target;
    const leaves=e.type==="pointerdown" && numericDraft(active) && target!==active && !onScrollBar(e) &&
      target?.closest?.(".numeric-field-chip")?.parentElement!==active.parentElement;
    if(!leaves && !numericBusy())return;
    const before=openModals(d);
    if(leaves){
      globalThis.WaffleNumericFields?.pressed?.(active,e);
      /** @type {HTMLElement} */ (active).blur(); // as Tab: change commits the value
    }
    if(numericBusy()){
      if(typing(e))return;
      leaving={queue:[],before};holdInput(e);
      const held=leaving;
      numericLanded().then(()=>{
        if(leaving!==held)return;
        leaving=null;
        if(askedSince(before,d))dropPresses(held.queue);else replay(held.queue,before,d);
      });
      return;
    }
    if(e.type==="pointerdown" && askedSince(before,d)){leaving={queue:[],before};holdInput(e);dropPresses(leaving.queue);}
  }
  const leavingWins=new WeakSet();
  function bindLeavingWin(w) {
    if(!w?.addEventListener || leavingWins.has(w))return;
    leavingWins.add(w);
    for(const type of leavingTypes)w.addEventListener(type,leavingInput,{capture:true,passive:type.startsWith("touch")});
  }
  function unbindLeavingWin(w) {
    if(!w?.removeEventListener || !leavingWins.has(w))return;
    leavingWins.delete(w);
    for(const type of leavingTypes)w.removeEventListener(type,leavingInput,true);
  }
  let leavingDocSubscribed=false;
  function watchLeavingPresses() {
    bindLeavingWin(globalThis);
    if(!leavingDocSubscribed && globalThis.WaffleHostDocuments?.onDocument){
      leavingDocSubscribed=true;
      globalThis.WaffleHostDocuments.onDocument(({type,win})=>{
        if(type==="attach")bindLeavingWin(win);
        else if(type==="detach" && win && win!==globalThis)unbindLeavingWin(win);
      });
    }
  }
  function watchNumericInputs() {
    const resubmitting=new WeakSet();
    const onSubmit=e=>{
      const form=/** @type {HTMLFormElement} */(e.target),ui=globalThis.WaffleNumericFields;
      if (resubmitting.has(form) || !ui?.pending(form)) return;
      e.preventDefault();e.stopImmediatePropagation();
      const button=e.submitter;
      ui.flush(form).then(ok=>{
        if(!ok || !form.isConnected)return;
        resubmitting.add(form);
        try {form.requestSubmit(button?.isConnected ? button : undefined);}
        finally {resubmitting.delete(form);}
      });
    };
    const numericDocs=new WeakSet();
    const bindDoc=d=>{
      if(!d?.addEventListener || numericDocs.has(d))return;
      numericDocs.add(d);
      d.addEventListener("focusin",numericFocus,true);
      d.addEventListener("submit",onSubmit,true);
    };
    const unbindDoc=d=>{
      if(!d?.removeEventListener || !numericDocs.has(d))return;
      numericDocs.delete(d);
      d.removeEventListener("focusin",numericFocus,true);
      d.removeEventListener("submit",onSubmit,true);
    };
    if(globalThis.WaffleHostDocuments?.onDocument){
      globalThis.WaffleHostDocuments.onDocument(({type,doc:d})=>{
        if(type==="attach")bindDoc(d);
        else if(type==="detach")unbindDoc(d);
      });
    } else bindDoc(doc());
  }
  function watchEditor(host) {
    const live=()=>{
      const entries=host.project?.()?.numericExpressions;
      if(!Array.isArray(entries) || !entries.length)return;
      const ui=globalThis.WaffleNumericFields;
      if(ui)ui.attachHost(host);else need("WaffleNumericFields").then(module=>module.attachHost(host),err=>host.info?.(err.message));
    };
    const added=()=>{
      const entries=host.project?.()?.numericExpressions;
      if(Array.isArray(entries) && entries.length){offBinding?.();live();}
    };
    let offBinding=host.on?.("change",added);
    host.on?.("replace",()=>{
      offBinding?.();offBinding=host.on?.("change",added);added();
    });
    added();
    const d = doc(), types = ["focusin", "pointerdown", "wheel"];
    let starting = false;
    const start = event => {
      if (starting || (host.isStarter?.() && !event?.target?.closest?.(".split-pane"))) return;
      starting = true;
      need("WaffleEditorDemand").then(service => {
        service.attach(host, globalThis.WaffleLazy);
        for (const t of types) d.removeEventListener(t, start, true);
        offChange?.(); offDoc?.(); offReplace?.();
      }).catch(() => {starting = false;});
    };
    for (const t of types) d.addEventListener(t, start, {capture: true, passive: true});
    const offChange = host.on?.("change", start), offDoc = host.on?.("document", start);
    const offReplace = host.on?.("replace", () => queueMicrotask(start));
    let updateNeeded = launchUpdateDue(d.querySelector?.('meta[name="application-version"]')?.getAttribute("content")), updateTicket = null;
    const power = () => {
      if (!mayPrepare()) cancelPreparations();
      if (updateNeeded && updateTicket == null && visible()) updateTicket = idle(() => {
        updateTicket = null;
        if (!visible()) return;
        updateNeeded = false;
        need("WaffleUpdate").then(updates => updates.startup()).catch(() => {});
      });
      if (updateTicket != null && !visible()) {cancelIdle(updateTicket); updateTicket = null;}
    };
    globalThis.WafflePower?.onChange?.(power);
    d.addEventListener("visibilitychange", power);
    const lockFile = () => {
      const H = globalThis.WaffleHost, folder = host.folderProject?.();
      const current = () => !!(H === globalThis.WaffleHost && H?.collabLocks && folder?.grant && !folder.temporary && !folder.readOnly &&
        host.folderProject() === folder && H.folderGitGrant === folder.grant &&
        globalThis.WafflePref?.get?.("collab.locking",true) !== false);
      if (current()) requestAnimationFrame(() => idle(() => {
        if (current()) need("WaffleCollabLock").catch(() => {});
      }));
    };
    globalThis.addEventListener?.("atrium-git-binding", lockFile);
    host.on?.("replace", lockFile);
    d.addEventListener("visibilitychange", () => { if (visible()) lockFile(); });
    lockFile();
    requestAnimationFrame(() => idle(() => {
      need("WaffleHistoryEntry").catch(() => {});
      // Exact schematic curves: sheets drawn before it loaded show their points until this redraw.
      need("WaffleSchCurves").then(() => globalThis.WaffleNavHost?.redraw?.(true), () => {});
    }));
    if (/^#atrium(-host)?=1&/.test(globalThis.location?.hash || "")) need("WaffleCollabPresence").catch(() => {}); // invitation link
    start();
    power();
  }
  // Before the editor's own listeners, so a press that leaves a number field waits for its value first.
  if (doc()?.addEventListener && globalThis.addEventListener) watchLeavingPresses();
  if (doc()?.addEventListener) {
    const start = () => {
      stubCommands();
      watchLeavingPresses();
      watchNumericInputs();
      globalThis.WaffleNavCommon?.ready?.(watchEditor);
      const surface = doc();
      const searchFocus = event => {
        if (!event.target?.matches?.(".ui-search > input")) return;
        need("WaffleUIKit").then(() => surface.removeEventListener("focusin", searchFocus, true), () => {});
      };
      surface.addEventListener("focusin", searchFocus, true);
      prefetch(["WaffleUIKit", "WaffleMotionUI"]); // the kit adopts .ui-search and slides .ui-segmented
      const hintEvents = ["pointerover","pointerout","pointerdown","pointerup","pointercancel","focusin","focusout"];
      let firstHint, loadingHint = false;
      const loadHint = () => {
        if (loadingHint) return;
        loadingHint = true;
        need("WaffleTooltip").then(service=>{
          for (const name of hintEvents) surface.removeEventListener(name,hint,true);
          if (firstHint) service.begin(firstHint);
        }).catch(()=>{loadingHint=false;});
      };
      const hint = event => {
        if (has("WaffleTooltip") || event.type === "pointerover" && event.pointerType === "touch") return;
        if (event.type === "pointerup" || event.type === "pointercancel") {
          if (firstHint?.pointerId === event.pointerId) firstHint = null;
          return;
        }
        if (event.type === "pointerout" || event.type === "focusout") {
          if (firstHint?.target === event.target) firstHint = null;
          return;
        }
        // A tooltip of its own, or text cut short in a host the owner reads (layout is read only for a host).
        const target = event.target;
        if (!target?.closest?.("[title],[data-tooltip],[data-tooltip-label]") &&
            !(target?.closest?.(TOOLTIP_TARGETS.hosts) && !target.closest(TOOLTIP_TARGETS.quiet) && target.scrollWidth > target.clientWidth + 1)) return;
        firstHint = event;
        loadHint();
      };
      for (const name of hintEvents) surface.addEventListener(name,hint,{capture:true,passive:true});
      const prepareScroll = event => {
        if (!event.target?.closest?.("dialog, [role=tree], [role=listbox], #inspector, .dock-body")) return;
        surface.removeEventListener("pointerover", prepareScroll, true);
        prefetch(["WaffleOverlayScroll"]);
      };
      surface.addEventListener("pointerover", prepareScroll, {capture:true, passive:true});
      surface.addEventListener("scroll",event=>{
        const scroller = event.target === surface ? surface.scrollingElement : /** @type {Element | null} */ (event.target);
        need("WaffleOverlayScroll").then(service => { if (scroller?.isConnected) service.show(scroller); }).catch(() => {});
      },{capture:true,passive:true,once:true});
      if (globalThis.location?.hash === "#ui-gallery") need("WaffleUIGallery").then(g => g.mount());
    };
    if (doc().readyState === "loading") doc().addEventListener("DOMContentLoaded", start, {once: true}); else setTimeout(start, 0);
  }
  function queryFilter(input, opts = {}) {
    if (!input) return () => {};
    input.dataset.queryFilter = "pending";
    let handle = null, disposed = false, loading = false;
    const mount = () => {
      if (disposed || handle) return;
      const QF = globalThis.WaffleQueryFilter;
      if (QF?.attach) {
        handle = QF.attach(input, opts);
        if (input.value) opts.onReady?.();
        return;
      }
      if (loading) return;
      loading = true;
      need("WaffleQueryFilter").then(() => { loading = false; if (!disposed) mount(); }, () => { loading = false; });
    };
    const onFocus = () => mount();
    if (globalThis.WaffleQueryFilter?.attach || input.value) mount();
    else input.addEventListener("focus", onFocus, {once: true});
    return () => {
      disposed = true;
      input.removeEventListener("focus", onFocus);
      handle?.dispose?.();
      delete input.dataset.queryFilter;
    };
  }
  // Strictly assembly.* rows — never interface.* alone (child boards publish interfaces without loading assembly modules).
  const hasAssemblyRows = project => !!project && typeof project === "object" && Object.keys(project).some(k => k.startsWith("assembly."));
  const checkEngineFor = (domain, project) => domain === "assembly" && hasAssemblyRows(project) ? "WaffleAssemblyLive" : null;
  const checkEngines = (project, domains) => hasAssemblyRows(project) && (!domains || domains.includes("assembly")) ? ["WaffleChecks", "WaffleAssemblyLive"] : ["WaffleChecks"];
  // Before a check: the saved enclosures of the boards that have one, read again from the project (mcad-enclosure.js).
  const enclosures = async docs => { const own = docs.filter(d => d.mcad?.enclosure); if (own.length) await (await need("WaffleMCADEnclosure")).ready(own); };
  return Object.freeze({tooltipTargets: TOOLTIP_TARGETS, need, enclosures, hasAssemblyRows, checkEngineFor, checkEngines, numericField, numericText, finishNumericEdits, queryFilter, isReplay: event => leavingReplays.has(event), numericPresentation: () => sheet("packages/calculations/numeric-fields.css"), appendOnLoad, has, pending, release, prefetch, cancelPrefetch: cancelPreparations, forAction, engine, isDiagnosticAction, diagnosticAction, needsRuleQuery:globalThis.WaffleRuleScopeDemand, validatorsFor, forProject, forContent, forPart, failed, boardRenderers, register, files, loadedFiles, stylesheets,
    modules: () => Object.keys(MODULES), actions: () => Object.keys(ACTIONS), board: () => [...BOARD]});
})();
