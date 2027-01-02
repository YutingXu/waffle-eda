#!/usr/bin/env python3
"""Guard shared code ownership and retired call sites."""
import argparse
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CURVES = "app/kernel/geometry/resolved-geometry-curves.js"
MODEL = "app/kernel/model/model.js"
FAB = "app/packages/fab-outputs/fab-outputs.js"
KICAD = "app/packages/import-export-kicad/import-kicad.js"
RESOLVED_LAND = "app/kernel/geometry/resolved-land.js"
LAYERS = "app/kernel/model/layers.js"
CONNECTIVITY = "app/packages/connectivity/connectivity.js"
G02 = {
    "app/kernel/geometry/resolved-geometry.js": [(("graphic",), "region(toLines(shape.points,true))")],
    "app/packages/drc/rules.js": [(("legendInk",), "elsefill(points);"), (("extract","silk"), "Math.PI/12")],
    "app/packages/fab-outputs/fab-outputs.js": [(("analyse", "graphic"), "if(s.fill&&pts.length>=3)")],
    "app/packages/pcb-editing/pcb-draw.js": [(("graphicFeatures",), "filled=!!i.fill&&pts.length>2")],
    CONNECTIVITY: [(("builder", "graphic"), "s.fill&&s.points?.length>2")],
    "app/packages/dfm-dfa/dfm.js": [(("silkShape",), "Math.PI/12")],
    "app/packages/review/revision-geometry.js": [(("project", "artwork"), "A.world(p,parent)")],
}
G03 = {
    "app/packages/drc/rules.js": "legendArcPoints",
    "app/kernel/model/model.js": "",
    "app/packages/mcad-dxf/dxf.js": "arcSamples",
    "app/packages/fab-outputs/fab-outputs.js": "",
    "app/packages/import-export-eagle-easyeda/import-easyeda.js": "",
    "app/packages/import-export-eagle-easyeda/import-easyeda-pro.js": "",
    "app/packages/import-export-kicad/import-kicad.js": "",
    "app/packages/mcad-dxf/mcad-idf.js": "",
    "app/packages/mcad-dxf/mcad-idx.js": "",
    "app/packages/import-export-altium/pcb-import.js": "",
    "app/packages/translator-worker/import-formats.js": "arcPoints",
    "app/packages/mcad-dxf/step-export.js": "arcSteps",
    "app/kernel/geometry/board-shape-core.js": "",
    "app/packages/pcb-editing/board-shape-editing.js": "",
    "app/packages/pcb-editing/pcb-draw.js": "arcPoints",
    "app/packages/pcb-pours/polygon-pour.js": "circleTemplate",
    "app/packages/pcb-routing/router.js": "",
}
T01 = {f"tests/pcb/{path}.cjs": "pointSeg segSeg" for path in (
    "bus-route", "diffpair", "dp-entry", "drag-reroute", "multi-route", "route-drag", "router"
)}
T01.update({
    "tests/pcb/autorouter.cjs": "pointSeg crosses", "tests/pcb/length-tuning.cjs": "segDist",
    "tests/pcb/polygon-pour.cjs": "segDist segSeg",
})
T02 = {f"tests/pcb/{path}.cjs": "prims inside audit" for path in ("drag-reroute", "route-drag")}
HISTORY_PANEL = "app/packages/history-diff-merge/history-panel.js"
GIT_PICKER = "app/packages/history-diff-merge/git-picker.js"
MCAD_PANEL = "app/packages/mcad-dxf/mcad-panel.js"
FILE_HISTORY = "app/packages/history-diff-merge/file-history.js"
MOTION_INSPECTOR = "extensions/developer/motion-inspector"
REMOVED = {
    "SUI07": ("app/editor/motion-inspector.js", "app/editor/motion-inspector.css",
              "app/shell/workbench/motion-inspector.js", "app/shell/workbench/motion-inspector.css"),
    "SUI04": ("app/history/review-diff.js", "app/packages/history-diff-merge/review-diff.js"),
    "SUI05": ("app/history/project-history.js", "app/history/project-history.css",
              "app/packages/history-diff-merge/project-history.js", "app/packages/history-diff-merge/project-history.css"),
    "M3": (
        "tests/canvas/browser-frame-pour-composition.js",
        *(f"tests/canvas/browser-view3d-{case}.js" for case in ("demand", "folder", "navigation")),
        *(f"tests/canvas/browser-zoom-{case}.js" for case in ("settle", "surfaces")),
        *(f"tests/pcb/{suite}.cjs" for suite in (
            "pour-fade-hold", "pour-idle-solve", "pour-tiles-live", "repour-pooled", "repour-speculate")),
    ),
}
HISTORY_SHELLS = {
    FILE_HISTORY: "open",
    HISTORY_PANEL: "",
    "app/packages/history-diff-merge/blame.js": "showHistory",
    "app/packages/history-diff-merge/git.css": "",
    "app/lazy.js": "",
}
REVIEW_CALLERS = {
    GIT_PICKER: ("compare", "reviewChanges"),
    MCAD_PANEL: ("review",),
    HISTORY_PANEL: ("compare", "reviewRestore"),
}
FILM = "app/kernel/geometry/mask-openings.js"
DELEGATES = {
    "G05": {CONNECTIVITY: (("builder",), "padPlanes"), "app/packages/pcb-editing/pcb-draw.js": (("padFeatures",), "padPlanes"),
            "app/packages/dfm-dfa/dfm.js": (("itemFeatures",), "padPlanes"),
            "app/kernel/geometry/land-contours.js": (("placedCopper",), "padPlanes"),
            "app/packages/pcb-routing/length-tuning.js": (("padRecord",), "padPlanes"),
            "app/packages/pcb-routing/router.js": (("addItem",), "padPlanes"),
            "app/packages/pcb-autorouter/autorouter.js": (("eachCopper", "pad"), "padPlanes"),
            "app/shell/canvas-host/canvas-board-batches.js": (("batchPad",), "hasPadRows"),
            "app/shell/canvas-host/canvas-gpu.js": (("stacked",), "hasPadRows")},
    "G09": {"app/packages/dfm-dfa/dfm.js": (("maskCandidates",), "seedsIn"), FAB: (("analyse",), "seedsIn")},
}
ROWS = {
    "G01": {MODEL: "", "app/packages/pcb-routing/router.js": "triangulate", "app/shell/canvas-host/canvas-gpu.js": "triangulate", CONNECTIVITY: "", "app/packages/drc/rules.js": ""},
    "G02": dict.fromkeys((CURVES, *G02), ""),
    "G03": G03,
    "G05": dict.fromkeys((RESOLVED_LAND, *DELEGATES["G05"]), ""),
    "G09": dict.fromkeys((FILM, *DELEGATES["G09"]), ""),
    "G17": {**{f"app/packages/{pkg}.js": "segSeg2 segSeg" for pkg in ("pcb-routing/router", "pcb-autorouter/autorouter", "pcb-routing/length-tuning", "pcb-pours/polygon-pour")},
            "app/shell/canvas-host/canvas.js": "inside", "app/packages/drc/rules.js": "insidePolygon"},
    "G08": {LAYERS: "", CONNECTIVITY: "layerIndex", "app/packages/pcb-routing/length-tuning.js": "layerIndex"},
    "T01": T01, "T02": T02,
    "T03": {"tests/formats/fab-outputs.cjs": "gerber excellon"},
    "T04": {f"tests/formats/{path}.cjs": "check" for path in ("step-export", "step-fold")},
    "SUI01": {"app/shell/prefs-theme-i18n/theme-picker.js": "openDialog", "app/shell/prefs-theme-i18n/theme.css": ""},
    "SUI02": {
        "app/shell/commands-keymap/editor-key-dialogs.js": "help", "app/shell/commands-keymap/editor-keys.js": "help",
        "app/shell/commands-keymap/editor-keys.css": "", "app/shell/workbench/editor.js": "", "app/index.html": "",
    },
    "SUI03": dict.fromkeys(("app/shell/prefs-theme-i18n/prefs.js", "app/shell/workbench/editor.js", "app/packages/drc/drc-inspector.js", "app/packages/drc/drc-view.js"), ""),
    "SUI04": dict.fromkeys((*REMOVED["SUI04"], *REVIEW_CALLERS, "app/packages/review/review.css", "app/lazy.js"), ""),
    "SUI05": {**HISTORY_SHELLS, **dict.fromkeys(REMOVED["SUI05"], "")},
    "SUI07": dict.fromkeys((*REMOVED["SUI07"], "app/shell/commands-keymap/editor-command-host.js", "app/shell/prefs-theme-i18n/theme-picker.js",
                            "app/lazy.js", MOTION_INSPECTOR + "/main.js", MOTION_INSPECTOR + "/waffle-extension.json"), ""),
    "M3": dict.fromkeys(REMOVED["M3"], ""),
    "F03": {HISTORY_PANEL: "paintLegacy"},
    "D04": {"app/packages/drc/drc.js": "openDialog", "app/packages/drc/drc-view.js": "", "app/packages/drc/rules-editor.css": ""},
}


# The shared call must remain, and the retired body must stay out of each caller.
def adapter_sites(owner, retired, paths):
    return dict.fromkeys(paths.split(), (owner, re.compile(retired, re.MULTILINE)))


SOLVER_LISTENER = r"\bWaffleThermalServe\b|\.\s*on(?:message|error)\s*="
COPPER_SOLVER = "app/shared/geometry-graphics/copper-solver.js"
PDN = "app/packages/pdn/pdn.js"
ADAPTER_OWNERS = {("BR01", COPPER_SOLVER): ("WaffleSolverServe",)}
ADAPTER_OWNERS["LA04", "app/packages/tables/table-visual.js"] = ("projectedCell",)

KEYMAP = "app/shell/commands-keymap/keymap.js"
LIBRARY_PANEL = "app/packages/library/library-panel.js"
LIBRARY_PANEL_UI = "app/packages/library/library-panel-ui.js"
RELEASE = "app/packages/release/release.js"
PORTABLE_PROJECTION = r"\b(?:inflate|portableModels|portableSource)\s*\(|\bmirrorSig\b"
ADAPTER_SCOPES = {
    ("PF02", RELEASE): ("previewAsync", "releaseAsync"),
    ("LA02", LIBRARY_PANEL_UI): ("openLibraryFile", "reloadLibraryFile"),
    ("LA03", LIBRARY_PANEL): ("libraryFile", "saveToLibrary"),
    ("LA03", "app/packages/library/library-sources.js"): ("saveOne",),
    ("LA03", "app/packages/group-library/group-library.js"): ("propose",),
    ("LA03", "app/packages/translator-worker/translator-exports.js"): ("exportLibrary",),
}


ADAPTERS = {
    "M2STEP": {**adapter_sites("WaffleGeometry.inFlatRing(", r"\bfunction\s+(?:inPoly|segDist|boxXform)\b|\bconst x(?:form|dir)\s*=|const P = a => \[c\[0\] \+ r \* Math\.cos", "app/packages/mcad-dxf/step-export.js"), **adapter_sites("WaffleGeometry.affine3D", r"\bfunction boxXform\b|\bconst x(?:form|dir)\s*=|\bget boxXform\b|for \(let c = 0; c < 8;", "app/packages/view3d/view3d.js app/packages/view3d/collision-3d.js"), **adapter_sites("C.enclosureCheck(", r"\bconst hull = \[\]|hull\.push\(M\[0\]", "app/packages/mcad-dxf/mcad-step.js")},
    "M2Panel": adapter_sites("WaffleGeometry.segmentDistance(", r"\bfunction\s+(?:polyArea|inPoly|cross|b64)\b|const\s+(?:segDist|segSeg|POUR_UNIT)\s*=", "app/packages/panelize/panel.js"),
    "M2IPC": adapter_sites('shapeLoop(outer, "Polygon")', r'xy\(outer\[0\]\.a\)|outer\.map\(edge\s*=>', "app/packages/fab-outputs/ipc2581.js"),
    "M2Bounds": {**adapter_sites("C.edgeBounds(", r"\bfunction edgeBounds\b|\bconst mapArea\b", "app/kernel/geometry/resolved-geometry.js"), **adapter_sites("placeArea(ink.aperture", r"\bfunction (?:edgeBounds|placedArea|inside)\b|let winding = 0;", "app/kernel/geometry/geometry-material.js")},
    "M2ODB": adapter_sites("orient(e.a,e.b,b.a)", r"\bconst turn=\(a,b,c\)=>", "app/packages/fab-outputs/odb.js"),
    "M2STEPFaces": {**adapter_sites("triangulateFace(rings)", r"\bfunction earcut\b|if \(left >= 3\)", "app/packages/mcad-dxf/step-import.js"), **adapter_sites("{triangulate, TriangulationError} = reader", r"\bfunction triangulate\b", "app/packages/mcad-dxf/step-export.js")},
    "M2Path": adapter_sites(".pathPoints(", r"\bcurves\.flatten\(\[curves\.arcEdge\(|\binsidePolygon\s*\(", "app/shell/canvas-host/canvas-gpu.js app/packages/connectivity/connectivity.js app/packages/dfm-dfa/dfm.js app/packages/drc/rules.js app/packages/pcb-autorouter/autorouter.js app/packages/pcb-routing/router.js"),
    "M2Print": adapter_sites("WaffleStackup.copperLayers(doc,", r"\bfunction innerLayers\b", "app/packages/fab-outputs/print.js"),
    "M2PrintCopper": adapter_sites("M.clip(stock,cutters,z)", r"\bfunction\s+(?:hiddenFor|layersOf)\b", "app/packages/fab-outputs/print.js"),
    "M2Captions": {**adapter_sites("opts.netNames", r"\bopts\.padNets\b", "app/shell/canvas-host/canvas.js app/shell/canvas-host/canvas-gpu.js app/packages/pcb-editing/pcb-appearance.js"), **adapter_sites("netNames:false", r"\bpadNets\s*:", "app/packages/fab-outputs/print.js app/packages/history-diff-merge/history-artwork.js")},
    "M2Assembly": adapter_sites("S.placeContour(contour, place", r"\bA\.transformArc\((?:g, place|arc, p => A\.world)|bodyPts\.push\(A\.world", "app/packages/fab-outputs/fab-outputs.js"),
    "M2PadCaptionPose": {**adapter_sites("WaffleResolvedLand.place(g,parent)", r"\blocalAngle\b", "app/shell/canvas-host/canvas.js"), **adapter_sites("WaffleResolvedLand.place(g, parent)", r"parent\?\.mirror\s*\?\s*g\s*:\s*p\b|\bPCB\.padTurn\(p,parent\)", "app/shell/canvas-host/canvas-gpu.js")},
    "M2PourPath": {**adapter_sites(".arcRuns(", r"\bfunction (?:base64|unbase64|rings|encode|edgeIndex)\b", "app/packages/pcb-pours/polygon-pour.js"), **adapter_sites("P().edgeBands(", r"\bfunction bandsOf\b", "app/packages/drc/drc-pours.js")},
    "M2Drill": adapter_sites("material.visitPad(pad, parent, stack", r"\bdrillOperations\([vp], parent, \(member, bore,", "app/packages/fab-outputs/fab-outputs.js"),
    "PF01": adapter_sites("createPreparation(",
        r"\b(?:ctx|scope)\.(?:writers|panelPreparation)\b|\bscope\.(?:boards|panel)\b|\bmodelWithoutIsolatedLands\b|\.\s*(?:analyse|prepare)\(\s*(?:ctx\.)?project\b",
        "app/packages/release/output-jobs.js app/packages/translator-worker/translator-manufacturing.js"),
    "PF02": adapter_sites("settled(",
        r"\bJ\(\)\.(?:run|settle)\s*(?:\?\.)?\(|\bWaffleProjectSession\.capture\(",
        RELEASE),
    "LA03": {
        **adapter_sites("portableDefinition(", PORTABLE_PROJECTION, LIBRARY_PANEL),
        **adapter_sites(".portableDefinition(", r"\bmirrorSig\b|\b(?:inflate|portableSource)\s*\(",
            "app/packages/library/library-sources.js app/packages/group-library/group-library.js"),
        **adapter_sites("WaffleLibrary.libraryFile(", r"\bWaffleLibraryStore\.(?:inflate|hoisted)\s*\(",
            "app/packages/translator-worker/translator-exports.js"),
    },
    "XF01": adapter_sites("readWriter(",
        r"\bfunction\s+(?:splitData|parseBody)\s*\(|\.search\s*\(\s*/\\bDATA\\s\*;|\b(?:Bad enumeration at|Unterminated string)\b",
        "app/packages/mcad-dxf/step-export.js"),
    "XF05": adapter_sites("projectCam(", r"\b(?:ox|oy)\b|\b(?:origin|datum)\[\s*1\s*\]\s*-|\bpickPlaceJLC\b",
        FAB + " app/packages/fab-outputs/odb.js app/packages/fab-outputs/ipc2581.js"),
    "XF03": adapter_sites("xml.parse(",
        r"""\.indexOf\s*\(\s*["']<["']|\b(?:duplicate attribute|unterminated start tag)\b""",
        "app/packages/fab-outputs/ipc2581.js"),
    "BR01": {
        **adapter_sites("WaffleSolverServe(", SOLVER_LISTENER, COPPER_SOLVER),
        **adapter_sites("WaffleCopperSolver.step(", SOLVER_LISTENER, "app/packages/thermal/thermal.js"),
        **adapter_sites("CS.step(", SOLVER_LISTENER, PDN),
        **adapter_sites('WaffleSolverServe(self, {"pdn.solve": WafflePDNCore', SOLVER_LISTENER, "app/packages/pdn/pdn-worker.js"),
        **adapter_sites('WaffleSolverServe(self, {"pdn.solve": WafflePDNCore(raster), "thermal.solve": WaffleThermalCore', SOLVER_LISTENER, "app/packages/thermal/thermal-worker.js"),
    },
    "MH04": adapter_sites("hoverStatus(", r"(?<![\w-])(?:status-drc-hover|drc-hovering)(?![\w-])",
        "app/packages/drc/drc-markers.js app/packages/schematic-authoring/sch-markers.js"),
    "BR03": adapter_sites("pipe-frames.js", r'\b(?:readSync|writeSync|writevSync)\s*\(',
        """mcp/board-runner.js mcp/headless.js"""),
    "CQ01": {**adapter_sites("sharedGroups", r"""\[\s*["']P W["']\s*,\s*["']route["']""", "app/shell/commands-keymap/keymap-presets.js"),
             **adapter_sites("sharedGroups:G", r"\bDEFAULTS\s*\.\s*slice\b", KEYMAP)},
    "HS06": adapter_sites("labelTranslator", r'\bfunction\s+t\s*\(', "app/shell/prefs-theme-i18n/theme-editor.js"),
    "QA01": adapter_sites("chrome_cdp", r'Sec-WebSocket-Key|\b0x81\b',
        """scripts/collab-demo.py scripts/gpu-pixels.sh scripts/perf-canvas.sh scripts/perf-gpu.sh
           scripts/perf-pour.sh scripts/perf-route.py scripts/perf-sch.sh scripts/perf-ui.sh
           tests/workers/worker-start.py"""),
    "QA02": adapter_sites("standalone-chromium.cjs", r'\bchromium\s*\.\s*launch\s*\(',
        """tests/canvas/browser-zoom-geometry.js tests/canvas/browser-gpu-pour-lod.cjs tests/pcb/browser-pour-open-connectivity.js
           tests/editor/browser-accessibility.js tests/editor/browser-appbar-contrast.js
           tests/editor/browser-canvas-hover.js tests/editor/browser-editor-chrome.js
           tests/editor/browser-focus-rings.js tests/editor/browser-inline-stack.js
           tests/editor/browser-menu-toggle.js tests/editor/browser-messages-fonts.js
           tests/editor/browser-motion-contract.js tests/editor/browser-no-quirks.js
           tests/editor/browser-palette-view.js tests/editor/browser-panel-chrome.js
           tests/editor/browser-panels-menu.js tests/editor/browser-preferences-layout.js
           tests/editor/browser-rare-motion.js tests/editor/browser-search-keys.js
           tests/editor/browser-status-bar.js tests/editor/browser-workbench-tree.js
           tests/history/browser-history-refs.js tests/project/browser-split-controls.js
           tests/ui/browser-ui-gallery.cjs tests/ui/browser-ui-kit.js tests/ui/browser-ui-snapshots.cjs"""),
    "QA03": adapter_sites("browser-app-server.cjs", r'\bhttp\s*\.\s*createServer\s*\(',
        """scripts/perf-view3d.cjs tests/editor/browser-palette-notebook.js tests/editor/browser-preview-labs.js
           tests/formats/browser-format-2-git.cjs tests/formats/browser-import-source-picker.js
           tests/history/browser-project-history.js tests/notebook/browser-calculation-sheet.js
           tests/notebook/browser-widget-bindings.js tests/notebook/browser-widget-demand.js
           tests/project/browser-project-archive.js tests/real-history/browser.cjs"""),
    "QA04": adapter_sites("native-folder-fixture.cjs", r'FolderTransactions\.swift|\bfolder\s*=\s*FolderFiles\s*\(',
        """tests/checks/browser-annular-problems.js tests/checks/browser-apricot-native-query.cjs
           tests/checks/browser-fab-rule-ids.js tests/schematic/browser-rules-netlist.js"""),
    "QA05": adapter_sites("from mcp_stdio import", r'\bselect\.select\s*\(|\bstdout\.readline\s*\(|^class Client\s*[:(]|\bM\.HeadlessToolTests\.',
        """tests/automation/mcp-authoring.py tests/automation/mcp.py tests/integration/eco-e2e.py
           tests/library/mcp-generic-parts.py tests/library/mcp-symbol-wizard.py"""),
    "QA06": adapter_sites("H.runWalk(", r'\bH\.PROFILES\.slice\s*\(',
        """tests/automation/browser-butter-ai-ui.cjs tests/automation/browser-butter-macros-ui.cjs
           tests/checks/browser-butter-query-ui.cjs tests/project/browser-butter-links-ui.cjs"""),
    "QT03": adapter_sites("sampleHistoryScroll", r'\bsamples\.push\s*\(\s*stamp\s*-\s*last\s*\)',
        """tests/history/browser-butter-history.cjs tests/history/browser-project-history.js"""),
    "UI01": adapter_sites("WaffleUI.searchField(", r'\bfunction\s+(?:searchBox|searchField)\s*\(|\badoptSearch\s*\(',
        """app/packages/drc/constraints-view.js app/packages/drc/rules-editor.js app/shell/prefs-theme-i18n/prefs.js
           app/packages/editor-tools/signals-panel-ui.js app/shell/workbench/start-page.js
           app/packages/onboarding-compat/vscode-keys.js app/packages/bom/bom-ui.js app/packages/history-diff-merge/diff-view.js app/packages/history-diff-merge/git-picker.js
           app/packages/review/review-comments-ui.js
           app/packages/calculations/calculation-sheet.js app/packages/eco-netlist/eco-view.js"""),
    "UI03": adapter_sites("WaffleUI.nativeButton(", r'\bfunction\s+button\s*\(',
        """app/packages/pdn/pdn-view.js app/packages/si/si.js app/packages/thermal/thermal-view.js
           app/shell/workbench/start-page.js app/packages/onboarding-compat/welcome.js
           app/packages/release/release-ui.js app/packages/pcb-editing/board-shape-ui.js app/packages/pcb-stackup/stackup-ui.js"""),
}

ADAPTERS["BR03"].update(adapter_sites("_frame_header(", r"""struct\.(?:unpack|pack)\(\s*["']<3I["']""", "mcp/board_runner.py"))
ADAPTERS["UI03"].update(adapter_sites("WaffleUI.nativeButton(", r"""\bel\(\s*["']button["']\s*,\s*["']ui-button["']""", "app/shell/ui/kit.js"))
# KiCad Béziers sample through the schematic curve owner, never a local cubic (u * u * u).
ADAPTERS["IO10"] = adapter_sites("WaffleSchCurves.bezierPoints(", r"\b(\w+)\s*\*\s*\1\s*\*\s*\1\b", KICAD)


ADAPTERS.update({
    "RT01": adapter_sites("inventoryFrom(", r'\bconst\s+moved\s*=', "tests/support/app-source-paths.cjs"),
    "ED01": adapter_sites("WaffleFindSimilarDialog.open(", r'\bpcb-edit-similar-grid\b',
        "app/packages/pcb-editing/pcb-selection-inspector.js app/packages/schematic-authoring/sch-similar.js"),
    "ED02": adapter_sites(".strictCrossing(", r'\bfunction\s+crosses\s*\(', "app/packages/editor-tools/lasso.js"),
    "HS02": adapter_sites(".openPrivateCopy(", r'\.replaceProject\(\s*(?:p|project)\s*,\s*\{\s*copy:\s*true,\s*dirty:\s*true',
        "app/packages/history-diff-merge/history-panel.js app/packages/history-diff-merge/source-history.js"),
    "PF05": adapter_sites("joinIslandLinks(", r'\bif\s*\(\s*copper(?:\?|)\.length\s*\)',
        "app/packages/connectivity/connectivity.js app/packages/connectivity/connectivity-live.js"),
    "PK01": adapter_sites("with staged_output(", r'\bNamedTemporaryFile\s*\(',
        "scripts/build-deb.py scripts/package-release.py"),
    "QT01": {
        **adapter_sites("docking(", r'\b(?:panelTabs|showPanel)\b', "tests/editor/browser-editing-input.js"),
        **adapter_sites("editorChrome(", r'\b(?:panelChecked|WafflePCBList)\b', "tests/editor/browser-workbench-tree.js"),
    },
    "QT02": adapter_sites("editorChrome(", r'\b(?:tabFills|splitRight)\b', "tests/editor/browser-workbench-tree.js"),
    "QT04": adapter_sites("propertiesChrome(", r"""["']Close pane 2["']""", "tests/editor/browser-editing-input.js"),
    "UI05": adapter_sites("WaffleUIKit.nullableNumber(", r'\bfunction\s+numInput\s*\(',
        "app/packages/pdn/pdn-view.js app/packages/thermal/thermal-view.js"),
})

ADAPTERS.update({
    "BR02": adapter_sites("WaffleWorkerPool.blobWorker(", r'\bURL\.revokeObjectURL\s*\(',
        "app/packages/impedance/field-solver.js app/shell/loader-workers/job-host.js"),
    "LA04": {
        **adapter_sites("V.projectedCell(", r'\bT\.merged\(\s*state\s*,\s*row\.id\s*,\s*col\.id',
            "app/packages/tables/table-editor.js"),
        **adapter_sites("projectedCell(", r'\bT\.merged\(', "app/packages/tables/table-visual.js"),
    },
    "CQ02": {
        **adapter_sites("WaffleKeymap.documentFitEntry(", r'\[\s*"Fit document"\s*,\s*"(?:fit|fit-document)"',
            "app/shell/workbench/context-menu.js"),
        **adapter_sites("WaffleKeymap.documentFitRegistration(", r'\bcommand\(view,\s*"Fit document"|appendingPathComponent\("shell/commands-keymap/keymap\.js"\)',
            "native/macos/main.swift"),
    },
    "ED04": adapter_sites("A.moveItem(", r'\b\w+\.item\.(?:points|arc|x|y)\s*=(?!=)',
        "app/shell/workbench/edit-selection.js"),
    "CQ04": adapter_sites("projectSimilar(", r'\bpropValue\s*\(|\badd\(\s*"drill"\s*,\s*"Drill"\s*,\s*item\.drill\s*\|\|\s*0',
        "app/packages/pcb-editing/pcb-edit.js"),
    "CQ06": adapter_sites("ui.probe(", r'\b(?:resolveLocal|activateInstance)\s*\(', "app/shell/palette-search/palette.js"),
    "HS01": {
        **adapter_sites(".envelope(storage)", r'JSON\.parse\(storage\?\.getItem\(STORE\)', "app/shell/prefs-theme-i18n/prefs.js"),
        **adapter_sites("?.legacyValue?.(", r"""localStorage\?\.getItem\(["']atrium\.prefs["']""", "app/packages/pcb-routing/route-feel.js"),
        **adapter_sites(".legacyValue(key, storage)", r"""storage\?\.getItem\(["']atrium\.prefs["']""", "app/packages/editor-tools/clip-history.js"),
    },
    "MH01": {
        **adapter_sites("I.exposedPanStrips(", r'vx\s*\+\s*W|\bconst top\s*=\s*ay\s*>\s*0\s*\?\s*ay',
            "app/shell/canvas-host/canvas-gpu.js"),
        **adapter_sites("I.exposedPanStrips(", r'if\s*\(ay\s*[<>]\s*0\)\s*paint\(', "app/shell/canvas-host/canvas.js"),
    },
    "MH02": {
        **adapter_sites(".firstFit(", r'\bconst horizontal\s*=\s*\[bounds\.left', "app/shell/ui/tooltip.js"),
        **adapter_sites(".firstFit(", r'\bconst sides\s*=\s*\(base, ends\)', "app/shell/problems-diagnostics/problem-hover.js"),
        **adapter_sites(".firstFit(", r'\bconst choices\s*=\s*\[\[r\s*\+\s*gap', "app/packages/schematic-authoring/connection-preview.js"),
    },
    "MH03": adapter_sites("appendMarkerInterior(", r'\bctx\.arc\(at\[0\], at\[1\], r, 0|const inner = st\.sev',
        "app/packages/drc/drc-markers.js"),
    "UI02": adapter_sites(("WaffleShell.openDialog(", "WaffleShell.dialog("), r'\bd\.showModal\s*\(',
        """app/shell/workbench/about.js app/packages/import-export-altium/altium-project-export.js app/packages/fab-outputs/fab-profiles-ui.js
           app/packages/mcad-dxf/mcad-panel.js app/packages/history-diff-merge/diff-view.js app/packages/history-diff-merge/git-picker.js app/packages/history-diff-merge/merge-ui.js"""),
    "UI04": {
        **adapter_sites("WaffleUIKit.analysisTable(", r'colspan:\s*String\(cols\.length\)',
            "app/packages/pdn/pdn-view.js app/packages/si/si.js app/packages/thermal/thermal-view.js"),
        **adapter_sites("WaffleUIKit.analysisTable(", r"""\bconst thead = el\(["']thead["']\)""",
            "app/packages/stress/stress.js"),
    },
    "UI06": {
        **adapter_sites("shell/ui/history-panels.css", r'ui/history-close\.css', "app/lazy.js"),
        **adapter_sites(".clip-item", r'\.ui-dock-panel\b[^{}]*\{\s*display\s*:\s*flex', "app/packages/editor-tools/clip-history.css"),
        **adapter_sites(".hist-row", r'\.ui-dock-panel\b[^{}]*\{\s*display\s*:\s*flex', "app/packages/history-diff-merge/history-panel.css"),
        **adapter_sites(".rc-thread", r'\.ui-dock-panel\b[^{}]*\{\s*display\s*:\s*flex', "app/packages/review/review.css"),
    },
    "XF02": {
        **adapter_sites("WaffleAltiumRecords.frame(", r'\bconst (?:kind = data\.getUint16|n=view\(bytes\)|header=view\.getUint32|frame=view\.getUint32|size=data\.getUint32\(pos,true\)&0xffffff)',
            "app/packages/drc/altium-rules.js app/packages/import-export-altium/pcb-import.js app/packages/import-export-altium/pcb-patch.js app/packages/import-export-altium/sch-import.js app/packages/import-export-altium/sch-patch.js"),
    },
})

ADAPTERS.update({
    "BR04": {
        **adapter_sites("publish_proposal(", r"\bNamedTemporaryFile\(", "mcp/server.py"),
        **adapter_sites("publish_proposal(self.server.path.parent", r"""folder\.temporary\(prefix, ["']\.waffle-ai["']\)""",
            "mcp/automation.py"),
    },
    "CQ03": {
        **adapter_sites(".command_rows(", r"const BUILTIN=", "scripts/headless-inventory.py"),
        **adapter_sites("INV.keymap_commands(", r"const CLASSIC=", "scripts/reachability.py"),
    },
    "CQ05": adapter_sites(".projectOwner(", r"\b(?:projection|D)\.(?:netNames|terminalSubjects)\(",
        "app/packages/query/design-query-index.js app/packages/query/query.js"),
    "HS03": adapter_sites(".reviewedRestore(", r"\.preserveLine\(", "app/packages/history-diff-merge/history-session.js app/packages/history-diff-merge/visual-history.js"),
    "HS04": adapter_sites(".recoverySnapshots?", r"titles\s*=\s*\{saved:", "app/packages/history-diff-merge/history-panel.js app/packages/history-diff-merge/history-view.js"),
    "HS05": adapter_sites("netTransition(", r"""\b(?:objects\.push|e\.objects\.push)\([^\n]*["'] joined["']""",
        "app/packages/history-diff-merge/blame.js"),
    "MH05": adapter_sites(".badgeAt", r"\.badgeUnder\s*\(", "app/shell/problems-diagnostics/problem-hover.js app/packages/schematic-authoring/sch-markers.js"),
    "MH06": adapter_sites(".paintBadges(", r"\b(?:M|P\(\))\.badge\(ctx, a, b\.at", "app/packages/cross-checks/checks-cross.js app/packages/schematic-authoring/sch-markers.js"),
    "PF03": adapter_sites(".reportInput(", r"\bconst run = globalThis\.WaffleDRC\?", "app/packages/release/output-jobs.js app/packages/release/release.js"),
    "PK03": {
        **adapter_sites("first_matching_row(", r"csv\.DictReader\(", "scripts/format-2-qa/archive.py"),
        **adapter_sites("input_table(", r"csv\.DictReader\(", "scripts/format-2-qa/prepare.py scripts/format-2-qa/reimport.py scripts/format-2-qa/sidecars.py"),
    },
    "LA11": adapter_sites(".calculatorPresets", r"""\[\[["']voltage_divider["']""", "app/packages/widgets/sheet-widget-editor.js"),
    "XF06": adapter_sites("completedDocument(", r"""countWritten\([^\n]*["'](?:KiCad|Altium)["']\)""",
        "app/packages/translator-worker/translator-exports.js"),
    "LA02": adapter_sites("projectOpenedRegistry(", r'\bif\s*\(read\.(?:componentFamilies|tombstones)\)|\.showImportReport\?\.\(',
        "app/packages/library/library-panel-ui.js"),
    "LA10": adapter_sites("WaffleElectricalMaterial.deratedPower(", r'\b(?:ambient|v\.ambient)\s*<=\s*(?:v\.)?knee',
        "app/packages/calculators/calculators.js app/packages/stress/stress.js"),
    "BR05": adapter_sites("WaffleScripting.headlessStart(", r'\bjobs\s*=\s*new Map\(',"mcp/headless.js"),
    "PF04": {
        **adapter_sites("WaffleRuleScopeDemand", r'\bconst disabled\s*=\s*new Set', "app/lazy.js"),
        **adapter_sites("WaffleRuleScopeDemand", r'\bconst simple\s*=\s*s=>!s\|\|s\.kind', "app/packages/pcb-pours/polygon-pour.js"),
    },
    "PK04": {
        **adapter_sites("package_payload.py", r'\bcp\b[^\n]*\bimport_export\.py|WaffleMcp\s+Include',
            "native/tests/macos-harness/build.sh scripts/build-mac.sh native/windows/Waffle.Windows.csproj"),
        **adapter_sites("relative_companions(", r'\bmcp\s*=\s*sorted\(', "scripts/build-deb.py"),
        **adapter_sites("check_packaged(", r'\bROOT\s*/\s*"native"\)\.glob\(', "scripts/package-release.py"),
        **adapter_sites("companion_paths(", r'\bsource\s*/\s*"native"\)\.glob\(', "scripts/release-preview.py"),
    },
    "PK05": adapter_sites('stage, cwd=source', r'\b(?:tarfile\.open|archive\.extractfile)\s*\(',
        "scripts/release-preview.py"),
    "LA01": adapter_sites("WaffleLibraryPairing.difference(", r'\b(?:noPad|noPin)\s*=\s*[^\n]*\.filter\(',
        """app/packages/import-export-altium/library-import-altium.js app/packages/import-export-kicad/library-import-kicad.js app/packages/library/library-panel.js
           app/packages/library/library-store.js app/packages/library/symbol-wizard.js"""),
    "LA05": {
        **adapter_sites(".rebaseTarget(", r'\binstanceIds\?\.forTarget\?\.\(',"app/kernel/records/notebook.js"),
        **adapter_sites(".rebaseTarget(", r'\binstances\.forTarget\(',"app/kernel/records/calculation-records.js"),
        **adapter_sites(".rebaseTarget(", r'\binstances\?\.forTarget\?\.\(',"app/packages/widgets/sheet-widgets.js"),
    },
    "ED03": adapter_sites(".hits(", r'\bout\.length\s*<\s*limit.*?\bv\.hit\(',
        "app/shell/workbench/editor.js"),
    "LA09": {
        **adapter_sites("WaffleElectricalMaterial", r'\b1\.7241e-[58]\b|\bALPHA\s*=\s*0\.00393\b',
            "app/packages/calculators/calculators.js app/shared/geometry-graphics/copper-solver.js app/packages/pdn/pdn.js app/packages/thermal/thermal.js"),
    },
    "LA07": {
        **adapter_sites(".platedBarrelArea(", r'\bPI\s*\*\s*\(drill\s*\+\s*plating', "app/packages/thermal/ipc2152.js"),
        **adapter_sites("core.platedBarrelArea(", r'\bMath\.PI\s*\*\s*\((?:p\.)?drill\s*\+\s*tp', "app/packages/pdn/pdn.js"),
        **adapter_sites(".platedBarrelArea(", r'\bMath\.PI\s*\*\s*\(v\.drill\s*\+\s*tp', "app/packages/thermal/thermal.js"),
    },
    "LA08": {
        **adapter_sites(".ipc2221Current(", r"0?\.024\s*:\s*0?\.048|current:\s*\(aMil2, dT, internal\)\s*=>\s*kOf\(internal\)",
            "app/packages/thermal/ipc2152.js"),
        **adapter_sites("ipc2221Current(areaMM2", r"0?\.048\s*\*\s*Math\.pow\(dT", "app/packages/pdn/pdn.js"),
    },
    "LA06": adapter_sites(".paletteRamp(", r'\bt\s*=\s*!\(t\s*>\s*0\)\s*\?\s*0|\bfunction ramp\(t, dark',
        "app/packages/thermal/thermal.js"),
    "PF06": adapter_sites("forwardMarkPrerequisites(ctx.list", r'(?<!\.)\bdeps\[j\]\.some\(i\s*=>\s*(?:ctx\.unavailable|held\.has|dirty\.has)',
        "app/packages/pcb-pours/polygon-pour.js"),
    "PK02": adapter_sites("materialize_choices(", r'\bchoices\.append\(\{"name":\s*name,\s*"selectedPath"',
        "scripts/format-2-qa/archive.py scripts/format-2-qa/sidecars.py"),
    "CR01": adapter_sites("WaffleSHA256", r'\b0x6a09e667\b|\bfunction\s+sha256\s*\(',
        "app/shell/extension-host/extensions.js app/shell/extension-host/extension-registry.js"),
    "CR02": {
        **adapter_sites("WaffleBase64", r'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\+/|\bfunction\s+(?:toBase64|fromBase64)\s*\(',
            "app/shell/extension-host/extensions.js app/shell/project-io-staging/external-tools.js app/packages/history-diff-merge/diff.js app/packages/datasheets/datasheet-commands.js app/packages/notebook-authoring/math-font.js app/packages/notebook-authoring/notebook-fonts.js"
            " app/shared/pdf-fonts/pdf-fonts.js app/shared/encoding-crypto/zip.js app/packages/translator-worker/import-formats.js app/kernel/format2/format-2-model.js app/kernel/geometry/pcb-pours.js app/packages/notebook-authoring/notebook-media.js"),
        **adapter_sites("WaffleBase64.pngDataUri", r'0x49484452|IHDR',
            "app/shell/palette-search/palette-view.js app/shell/workbench/start-page.js app/shell/extension-host/extension-palette-view.js"),
    },
    "M2Geom": {
        **adapter_sites("WaffleGeometry", r'\bfunction\s+(?:inside|inPoly|insidePoly|insidePolygon|segDist|segSeg|segSeg2)\s*\(',
            "app/packages/si/return-path.js app/packages/query/query.js app/packages/drc/drc-fixes.js app/packages/drc/drc-pours.js app/packages/drc/z-clearance.js app/packages/drawings/drawing-views.js app/packages/drawings/drawing.js app/packages/history-diff-merge/diff.js app/packages/review/review-annotate.js app/packages/pcb-placement/designator-plan.js app/packages/pcb-editing/teardrops.js app/packages/pcb-stackup/via-stubs.js app/packages/pcb-placement/arrange.js app/packages/pcb-placement/autoplace.js app/packages/pcb-routing/route-suggest-engine.js"),
        **adapter_sites("WaffleGeometry", r'\bfunction\s+inside\s*\(', "app/packages/si/si.js"),
        **adapter_sites("WaffleGeometry", r'\bfunction\s+segSeg\s*\(', "app/packages/insights/insights.js"),
        **adapter_sites("WaffleGeometry", r'\bfunction\s+ptSeg\s*\(|\bconst\s+segSeg\s*=', "app/packages/schematic-authoring/altium-tools.js"),
        **adapter_sites("WaffleGeometry", r'\bfunction\s+segSegDist\s*\(', "app/packages/pcb-stackup/rigid-flex.js"),
    },
    "UI07": adapter_sites("WaffleUIKit.adoptStepper(", r'\bfunction\s+stepNumber\s*\(',
        "app/shell/prefs-theme-i18n/prefs-controls.js"),
})

# What an edit changed (an object's nets and boxes as it was and as it is, and what changed outside
# the objects) is read from the change summary (app/kernel/transactions/edit-summary.js). These
# readers kept their own copies of it; a copy, or a reading of the journal of their own, must not
# come back. (signals.js keeps its own table of a part's nets for the branch without a journal.)
OWN_FACTS = r"\b(?:function\s*\*?\s+(?:netsOf|boxOf|entry)\b|(?:const|let|var)\s+(?:netsOf|boxOf|entry)\s*=(?!=))"
OWN_JOURNAL = r"\bWaffleJournal\s*(?:\?\.|\.)\s*changed\b"
ADAPTERS["ES04"] = {
    **adapter_sites("WaffleEditSummary", OWN_FACTS + r"|\bremember\s*[:(]|\bremembers\b|\brulesSig\b|" + OWN_JOURNAL, "app/packages/insights/insights.js"),
    **adapter_sites("alsoNets", r"\bremember\s*[:(]", "app/packages/insights/insights-pcb.js"),
    **adapter_sites("WaffleEditSummary", OWN_FACTS + "|" + OWN_JOURNAL, "app/packages/drc/drc-fixes.js"),
    **adapter_sites("WaffleEditSummary", r"\bnetsByOwner\b|" + OWN_JOURNAL, "app/packages/query/design-query-index.js"),
    **adapter_sites("WaffleEditSummary", OWN_JOURNAL, "app/kernel/model/signals.js"),
}

# The tools that move parts of a board go through WaffleBoardEdit.place, so what a part carries and what hangs off it
# follow as in a drag.
ADAPTERS["ED08"] = adapter_sites("WaffleBoardEdit.place", r"\b(?:transformPart|moveItem)\b|\bObject\.assign\(\s*(?:i|it|item|part)\s*,|\b(?:i|it|item|part)\.(?:x|y|angle|layer)\s*[-+*/]?=(?!=)",
    "app/packages/mcad-dxf/mcad.js app/packages/pcb-placement/arrange.js app/packages/pcb-placement/autoplace.js "
    "app/packages/pcb-placement/support-placement.js app/shell/navigation/sync-status.js")

ROWS.update({row: dict.fromkeys(sites, "") for row, sites in ADAPTERS.items()})
# Project switches (#378). The editor's announceChange is the one place a "change" leaves: an edit's (applyChange),
# and one for every project shown (a workspace tab, an open, a window's refresh) or put back as it was. A switch
# that emits only "replace" leaves the modules that refresh on "change" on the old project.
# ED05: one announceChange, and no "change" or "documentChanged" emitted anywhere else in the editor.
# ED06: each path that changes or shows the project calls it.
# ED07: a module that works only after edits subscribes with the host's onEdit, which leaves out the changes that
# show a project. A raw "change" listener that tells them apart itself (reads shown or SHOWN, also when it is
# subscribed in a loop over event names or destructures its detail) copies that filter. An edit-only listener that filters nothing still passes: a review question, not one for a text check.
# These are text checks: they keep the owner and its calls in place, not that a call is reached.
EDITOR = "app/shell/workbench/editor.js"
ANNOUNCED = ("applyChange", "restoreProjectEntry", "showProject", "undo")
RAW_CHANGE = re.compile(r"""\bnavEmit\s*\(\s*["'`]change["'`]|\bnotify\s*(?:\?\.\s*)?\(\s*["'`]documentChanged["'`]""")
CHANGE_LISTENER = re.compile(r"""\.\s*on\s*(?:\?\.\s*)?(?P<call>\()\s*["'`]change["'`]\s*,\s*"""
                             r"""|for\s*\(\s*(?:const|let|var)\s+(?P<v>[A-Za-z_$][\w$]*)\s+of\s*\[[^\]]*["'`]change["'`][^\]]*\]\s*\)"""
                             r"""[^;{]*?\.\s*on\s*(?:\?\.\s*)?(?P<loop>\()\s*(?P=v)\s*,\s*""")
EDIT_FILTER = re.compile(r"\.\s*shown\b|\bSHOWN\b|\{[^{}]*\bshown\b[^{}]*\}\s*\)\s*=>")
ROWS["ED05"] = ROWS["ED06"] = {EDITOR: ""}
SCRIPTS = (path.relative_to(ROOT).as_posix() for path in (ROOT / "app").rglob("*.js") if not path.name.endswith("-source.js"))
ROWS["ED07"] = dict.fromkeys(sorted(path for path in SCRIPTS if path != EDITOR and not path.startswith("app/extensions/packages/")), "")
# Session selections carry IDs. A user-facing lookup may also accept names, so
# passing activeVariant to it can silently select an unrelated variant.
PROJECT_READS = (
    (re.compile(r"\b(?:find|findVariant|current|byName)\s*(?:\?\.\s*)?\(\s*(?:[\w.]+(?:\(\))?\s*,\s*)?[\w.]+(?:\(\))?\??\.(?:activeVariant|variantApplied\??\.id)\s*\)"),
     "resolve active IDs with Waffle.variants.current(project) or pass the applied record"),
    (re.compile(r"\bfind\s*\(\s*\w+\s*,\s*\w+\??\.letter\s*\)"),
     "use the revision record or WaffleRevisionRecord.workingCopies for the open release"),
    (re.compile(r"\bWaffleRevisions\s*(?:\?\.\s*(?:locked|guard)\b|\.\s*(?:locked|guard)\s*\?\.)"),
     "enforce the lock with WaffleRevisionRecord even before the history package loads"),
)
MCP_SCRIPTS = sorted(p.relative_to(ROOT).as_posix() for p in (ROOT / "mcp").rglob("*.js"))
ROWS["PR01"] = dict.fromkeys([*ROWS["ED07"], EDITOR, *MCP_SCRIPTS], "")
# Folder-indexable and droppable library extensions and byte caps are owned by app/translators.json
# ("folderLibraries"). Consumers read them from the translator registry instead of repeating allowlists.
_LIB_EXT_A = r"(?<![A-Za-z0-9_])\.?(?:atrlib|schlib|pcblib|intlib)(?![A-Za-z0-9_])"
_LIB_EXT_B = r"(?<![A-Za-z0-9_])\.?(?:kicad_sym|kicad_mod|lbr|olb)(?![A-Za-z0-9_])"
_LIB_SEP = r"""(?:[\s,|:;\[\]()'"]|case\b|application/octet-stream|kicad-(?:sym|mod)|[a-z]+lib)*"""
FOLDER_LIBRARY_ALLOWLIST = re.compile(
    rf"(?:{_LIB_EXT_A}{_LIB_SEP}{_LIB_EXT_B}|{_LIB_EXT_B}{_LIB_SEP}{_LIB_EXT_A})",
    re.IGNORECASE,
)
FOLDER_LIBRARY_SINGLE_CAP = re.compile(
    r"""ext\s*==\s*"(?:kicad_mod|intlib)"|\.endswith\(\s*["']\.(?:kicad_mod|intlib)["']\s*\)|\bEnds\(\s*"\.(?:kicad_mod|intlib)"\s*\)""",
    re.IGNORECASE,
)
FOLDER_LIBRARY_OWNERS = {
    "app/packages/library/library-sources.js": "WaffleTranslatorRegistry",
    "app/packages/library/library-sources-ui.js": "WaffleTranslatorRegistry",
    "app/packages/library/library-import-dblib.js": "WaffleTranslatorRegistry",
    "app/packages/translator-worker/translator-adapters.js": "WaffleTranslatorRegistry",
    "app/shell/project-io-staging/drop-receiver.js": "WaffleTranslatorRegistry",
    "mcp/library_sources.py": "folderLibraries",
    "native/macos/HostState.swift": "folderLibraryCaps",
    "native/macos/main.swift": "folderLibraryCaps",
    "native/linux/waffle.py": "folder_library_caps",
    "native/windows/src/Core/LibraryFolders.cs": "FolderLibraryCap(",
    "native/windows/src/Core/NotebookDrop.cs": "IsFolderLibrary(",
}
ROWS["LA12"] = dict.fromkeys(FOLDER_LIBRARY_OWNERS, "")
# Codex enables each row or exact path in the integration commit that retires its copies.
# Review settings here only. The migration worktree cannot grant itself an exception.
ENFORCED = {row: tuple(ROWS[row]) for row in (
    "T01", "T02", "T03", "T04", "G01", "G02", "G05", "G08", "G09", "G17", "SUI03", "SUI01", "SUI02", "D04", "SUI05", "F03", "M3"
)}
ENFORCED.update({row: tuple(sites) for row, sites in ADAPTERS.items()})
ENFORCED.update({row: tuple(ROWS[row]) for row in ("ED05", "ED06", "ED07", "PR01", "LA12")})
ENFORCED["SUI04"] = tuple(ROWS["SUI04"])
ENFORCED["SUI07"] = tuple(ROWS["SUI07"])
ENFORCED["G03"] = (
    "app/packages/drc/rules.js",
    MODEL,
    "app/packages/mcad-dxf/dxf.js",
    FAB,
    "app/packages/import-export-eagle-easyeda/import-easyeda.js",
    "app/packages/import-export-eagle-easyeda/import-easyeda-pro.js",
    KICAD,
    "app/packages/mcad-dxf/mcad-idf.js",
    "app/packages/mcad-dxf/mcad-idx.js",
    "app/packages/import-export-altium/pcb-import.js",
    "app/packages/translator-worker/import-formats.js",
    "app/packages/mcad-dxf/step-export.js",
    "app/kernel/geometry/board-shape-core.js",
    "app/packages/pcb-editing/board-shape-editing.js",
    "app/packages/pcb-editing/pcb-draw.js",
    "app/packages/pcb-pours/polygon-pour.js",
    "app/packages/pcb-routing/router.js",
)

# WaffleGeometry's primitives have one owner each. Every other copy in app/ is counted by file: a new copy,
# in a new file or beside a known one, fails, and so does a known count that fell (retired copies leave the
# table). The known copies wait for their areas (pours, routing, DRC, connectivity, packages) to delegate.
# This is a census of the spellings below, not a guarantee: a copy written another way (other operators,
# a helper, other names) is not seen, so review still has to catch it.
KIT_FAMILIES = {
    "KIT01": ("even-odd edge crossing", "WaffleGeometry.crosses / inRingAt / inFlatRing", re.compile(r'\(\s*[\w$.\[\]]+\s*[<>]=?\s*[\w$.\[\]]+\s*\)\s*!==?\s*\(\s*[\w$.\[\]]+\s*[<>]=?\s*[\w$.\[\]]+\s*\)'), {
        "kernel/model/model.js": 1, "kernel/runtime/atrium-api.js": 1, "packages/drc/creepage.js": 1, "packages/drc/z-clearance.js": 1,
        "packages/fab-outputs/fab-outputs.js": 1, "packages/fab-outputs/gerber-parse.js": 2, "packages/insights/insights-pcb.js": 1,
        "packages/library/footprint-editor.js": 1, "packages/library/library-panel.js": 1, "packages/mcad-dxf/mcad-step.js": 2,
        "packages/onboarding-compat/tutorial.js": 1, "packages/pcb-autorouter/autorouter.js": 2,
        "packages/pcb-editing/rooms.js": 1, "packages/pcb-editing/via-fence.js": 2, "packages/pcb-placement/arrange.js": 1,
        "packages/pcb-placement/support-placement.js": 1, "packages/pcb-pours/polygon-pour.js": 5,
        "packages/pcb-pours/pour-preview.js": 2, "packages/pcb-routing/length-tuning.js": 1, "packages/pcb-routing/router.js": 2,
        "packages/schematic-authoring/sch-fields.js": 1, "packages/schematic-authoring/sch-objects.js": 1, "packages/si/si.js": 4,
        "packages/translator-worker/board-shape-sources.js": 1, "shared/geometry-graphics/copper-solver.js": 1,
        "shared/geometry-graphics/geometry.js": 1, "shared/geometry-graphics/polygon-overlay.js": 2, "shell/canvas-host/canvas-gpu.js": 2, "shell/canvas-host/pcb-net-labels.js": 1,
        "shell/navigation/sync-status.js": 1,
    }),
    "KIT02": ("disjoint-set find loop", "WaffleGeometry.unionFind / keyedUnionFind", re.compile(r'\b(\w+)\[\w+\]\s*=\s*\1\[\1\[\w+\]\]|while\s*\(\s*(\w+)\[(\w+)\]\s*!==?\s*\3\s*\)|while\s*\(\s*\w+\.has\(\w+\)\)\s*\w+\s*=\s*\w+\.get\('), {
        "packages/connectivity/connectivity-live.js": 1, "packages/connectivity/connectivity.js": 1,
        "packages/import-export-eagle-easyeda/import-eagle.js": 2, "packages/insights/insights-pcb.js": 2, "packages/pcb-autorouter/autorouter.js": 2,
        "packages/pcb-pours/polygon-pour.js": 2, "packages/pcb-pours/pour-preview.js": 2, "packages/pcb-routing/length-tuning.js": 2,
        "packages/pdn/pdn.js": 2, "packages/schematic-authoring/sch-clusters.js": 2,
        "packages/schematic-authoring/wire-edit.js": 1,
        "packages/si/si.js": 2, "packages/translator-worker/board-shape-sources.js": 2, "shared/geometry-graphics/geometry.js": 2,
    }),
    "KIT04": ("FNV constants", "WaffleGeometry.fnv1a / fnvDjb2 / textDigest", re.compile(r'(?i)\b(?:16777619|0x0?1000193|2166136261|0x811c9dc5)\b'), {
        "kernel/model/signals.js": 1, "kernel/journal/journal.js": 2, "packages/bom/bom-optimiser.js": 2,
        "packages/collab-ui/collab-lock.js": 2, "packages/connectivity/connectivity-live.js": 2, "packages/drawings/drawing.js": 2,
        "packages/drc/rules.js": 2, "packages/eco-netlist/eco.js": 2, "packages/fab-outputs/fab-presets.js": 3, "packages/fab-outputs/ipc2581.js": 2,
        "packages/history-diff-merge/history-view.js": 2, "kernel/model/revision-store.js": 2,
        "packages/import-export-altium/pcb-import.js": 2, "packages/insights/insights.js": 2, "packages/insights/net-intent-index.js": 4,
        "packages/library/generic-definitions.js": 2, "packages/library/library-panel.js": 3, "packages/mcad-dxf/mcad-step.js": 3,
        "packages/mcad-dxf/mcad.js": 2, "packages/pcb-editing/via-fence.js": 2,
        "kernel/geometry/pcb-pours.js": 10, "packages/pcb-pours/polygon-pour.js": 23, "packages/pcb-routing/length-tuning.js": 2,
        "packages/si/si.js": 4, "packages/thermal/ipc2152.js": 2, "shared/geometry-graphics/geometry.js": 7,
        "shared/parsers/altium-records.js": 1, "shared/pdf-fonts/pdf.js": 3, "shell/canvas-host/canvas.js": 5, "shell/navigation/sync-status.js": 7,
    }),
    "KIT05": ("CRC-32 polynomial", "WaffleZip.crc32", re.compile(r'(?i)\b0xedb88320\b'), {
        "packages/datasheets/datasheet-document.mjs": 1, "packages/import-export-altium/altium-library-export.js": 1, "shared/encoding-crypto/zip.js":
        1,
    }),
    "KIT06": ("fixed-offset grid cell key", "WaffleGeometry.boxGrid / boxPairs", re.compile(r'\bOFF\s*\)\s*\*\s*SPAN\b'), {
        "packages/connectivity/connectivity.js": 2, "packages/drc/drc-certs.js": 1, "packages/drc/rules.js": 2, "packages/insights/insights.js": 1,
    }),
    "KIT07": ("clamped segment projection", "WaffleGeometry.pointSegmentDistance / projectPointOnSegment / closestSegments",
              re.compile(r'Math\.(?:max\(\s*0\s*,\s*Math\.min\(\s*1|min\(\s*1\s*,\s*Math\.max\(\s*0)\s*,[^;]{0,24}?\*[^;]{0,40}?\+[^;]{0,40}?\*[^;]{0,30}?\)\s*/'), {
        "kernel/geometry/board-shape-core.js": 1, "kernel/model/model.js": 1, "kernel/runtime/atrium-api.js": 1, "packages/drc/creepage.js": 1,
        "packages/drc/drc-fixes.js": 2, "packages/drc/drc-pours.js": 1, "packages/fab-outputs/gerber-parse.js": 1,
        "packages/history-diff-merge/diff.js": 2, "packages/impedance/field-solver.js": 1,
        "packages/insights/insights.js": 1, "packages/notebook-authoring/sch-note-markup.js": 1, "packages/pcb-pours/polygon-pour.js": 1,
        "packages/pcb-routing/length-tuning.js": 3, "packages/pcb-routing/route-feel.js": 1, "packages/pcb-routing/router.js": 1,
        "packages/pdn/pdn-view.js": 1, "packages/schematic-authoring/wire-edit.js": 2, "packages/si/si.js": 1,
        "packages/view3d/view3d-measure-layers.js": 1, "shared/geometry-graphics/geometry.js": 1,
    }),
    # JavaScriptCore's optimizing compiler (the macOS app's WKWebView; JavaScriptCore 22626.1.17.11.6 on macOS 27.3)
    # answers true for every input, 1e16, Infinity and NaN included, once the code is hot. Reproduction (run with
    # /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc):
    #   const check = v => Number.isSafeInteger(Math.floor(v));
    #   for (let i = 0; i < 300000; i++) check(i % 97 + .5);
    #   print(check(1e16), check(Infinity), check(NaN));   // true true true; Node and a cold run: false false false
    #   print(Number.isSafeInteger(1e16));                 // false: the bare check is right
    # Math.round, Math.ceil, Math.trunc and Number.isInteger go the same way. So does the two-step form
    # (const c = Math.floor(v); return Number.isSafeInteger(c);) when the check is the rounded value's only use,
    # which this census cannot see; a value that is also used again (returned, divided, compared) was answered
    # correctly in every probe.
    "KIT08": ("integer check of a rounded value",
              "WaffleGeometry.safeCell, which compares Math.abs(n) with Number.MAX_SAFE_INTEGER: JavaScriptCore's "
              "optimizing compiler answers Number.isSafeInteger(Math.floor(x)) and Number.isInteger(Math.floor(x)) "
              "with true for every x once the code is hot",
              re.compile(r'\bNumber\.is(?:Safe)?Integer\(\s*Math\.(?:floor|round|ceil|trunc)\('), {}),
}
# The roots a family is counted in, beyond app/.
KIT_ROOTS = {"KIT08": ("app", "mcp", "native/bridge.js")}


def kit_counts(pattern, root, roots=("app",)):
    """Matches per file, keyed by the path below app/ (other roots keep their repo path)."""
    listed = subprocess.run(["git", "-C", str(root), "ls-files", "-z", *roots], capture_output=True, text=True, check=True).stdout.split("\0")
    counts = {}
    for path in listed:
        if path.endswith((".js", ".mjs")) and "/vendor/" not in path:
            found = len(pattern.findall((root / path).read_text(encoding="utf-8")))
            if found:
                counts[path.removeprefix("app/")] = found
    return counts


def kit_findings(root):
    for row, (what, owner, pattern, known) in KIT_FAMILIES.items():
        roots = KIT_ROOTS.get(row, ("app",))
        counts = kit_counts(pattern, root, roots)
        for path in sorted(set(counts) | set(known)):
            have, allowed = counts.get(path, 0), known.get(path, 0)
            shown = path if any(path == r or path.startswith(r + "/") for r in roots if r != "app") else "app/" + path
            if have > allowed:
                yield f"{shown}: {row}: {have - allowed} new private {what}; use {owner}"
            elif have < allowed:
                yield f"{shown}: {row}: {allowed - have} {what} retired; lower its count in KIT_FAMILIES"

# Exact expression boundaries. These loops author native vertices, independent
# hole placements or a fixed lattice. Winding, import grammar and output
# opcodes remain free to use trig for analytic parameters without sampling.
OTHER_BOUNDARIES = {
    "app/packages/import-export-eagle-easyeda/import-easyeda.js": (
        "Array.from({length:49},(_,i)=>[c[0]+rx*Math.cos(i*Math.PI/24),c[1]+ry*Math.sin(i*Math.PI/24)])",  # schematic only
    ),
    "app/packages/pcb-editing/board-shape-editing.js": (
        "holes.push({x:c[0]+rr*Math.cos(a),y:c[1]-rr*Math.sin(a),d:+o.holeDiameter||3.2})",
    ),
    "app/packages/fab-outputs/fab-outputs.js": (
        "for(letk=0;k<=n;k++){consta=(start+360*k/n)*Math.PI/180;pts.push([Math.cos(a),-Math.sin(a)]);}",  # drill symbol polygon
    ),
    "app/packages/pcb-pours/polygon-pour.js": (
        "consta=(base+k*90)*Math.PI/180,u=[Math.cos(a),Math.sin(a)];",  # authored thermal spoke directions
        # An integer-grid template for neck removal and outline morphology.
        "x=Math.round(R*Math.cos(a)),y=Math.round(R*Math.sin(a));t[2*i]=x;t[2*i+1]=y;t[2*(i+h)]=-x;t[2*(i+h)+1]=-y;",
    ),
    "app/packages/pcb-routing/router.js": ("c[i]=Math.cos(2*Math.PI*i/k);s[i]=Math.sin(2*Math.PI*i/k);",),
}
# Source Copy for a pre-versioned Altium archive reproduces its originally
# authored track vertices. Require the exact legacy branch as well as its
# expression, so copying this sampler into the normal import path still fails.
MODEL_VERTICES = "Array.from({length:n+1},(_,i)=>arcPoint(s,s.start+sweep*i/n))"
ALTIUM_ARCHIVE = "if(legacy){constw=sweep(start,end),n=Math.max(2,Math.ceil(w/6));returnpath("
ALTIUM_VERTICES = "Array.from({length:n+1},(_,i)=>A.arcPoint({c,r},start+w*i/n))"
LITERALS = (
    r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60"""
    r"""|(?:(?<=[=(,:;!?\[{])|(?<=\breturn))[ \t]*/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+/[dgimsuvy]*"""
)
IGNORED = re.compile(LITERALS)
LOOP = re.compile(r"\b(for|while|Array\s*\.\s*from)\s*\(")
CALC = re.compile(r"\b(sin|cos|arcPoint|arcAt|pointOnArc)\s*\(")
ASSIGN = re.compile(r"\b(\w+)\s*=(?!=|>)\s*([^;,\n]+)")
INDEXED_LOOKUP = re.compile(r"\[[^\[\]]*\]")
SAGITTA = re.compile(r"\bMath\.acos\(\s*(?:Math\.max\([^,]+,\s*)?1\s*-\s*[^;\n)]+/")
DECLARATION = r"\b(?:function\s*\*?|const|let|var)\s+(%s)\b(?=\s*[=(])"
PAD_ROW_COPY = re.compile(
    r"\b(\w+)\.padStack\s*&&[^;{}]{0,90}\b\1\.stackMode\b"
    r"|\b(\w+)\.stackMode\s*&&[^;{}]{0,90}\b\2\.padStack\b"
)
space = re.compile(r"\s+")
blank = lambda text: "".join("\n" if c == "\n" else " " for c in text)


def end_of(source, start, close):
    opening = source[start]
    level = 0
    for i in range(start, len(source)):
        level += (source[i] == opening) - (source[i] == close)
        if level == 0:
            return i + 1
    return len(source)


def function_scope(source, names):
    offset = 0
    for name in names:
        matches = list(re.finditer(rf"\bfunction\s+{name}\s*\(", source))
        if len(matches) != 1:
            raise ValueError(f"expected one {' › '.join(names)} function")
        start = end_of(source, matches[0].end() - 1, ")")
        start += re.match(r"\s*", source[start:]).end()
        if source[start:start + 1] != "{":
            raise ValueError(f"could not locate the {name} function body")
        offset += start
        source = source[start:end_of(source, start, "}")]
    return offset, source


def piece_owner(path, source):
    if path == MODEL:
        function_scope(source, ("triangulateRing",))
    elif path in ("app/packages/pcb-routing/router.js", "app/shell/canvas-host/canvas-gpu.js"):
        if "Waffle.triangulateRing(" not in space.sub("", source):
            yield 0, "route obstacles and GPU fills must use the shared polygon triangulation"
    else:
        at, body = function_scope(source, ("fillPieces",))
        if "A.triangulateRing(" not in space.sub("", body) or ".splice(" in body:
            yield at, "copper contour decomposition must delegate ear clipping"


def ink_owner(path, source):
    if path == CURVES:
        function_scope(source, ("artworkInk",))
        if re.search(r"\bfunction\s+(?:analyticInk|polygonalInk)\s*\(", source):
            yield 0, "fragmented artwork classifiers were restored"
        return
    for names, retired in G02[path]:
        at, body = function_scope(source, names)
        if len(re.findall(r"\bartworkInk\s*\(", body)) != 1:
            yield at, "physical graphic artwork must come from artworkInk"
        if retired in space.sub("", body) or re.search(r"\b(?:analyticInk|polygonalInk|pathArc|regionOf|transformArc|placeContour)\s*\(", body):
            yield at, "restored local graphic artwork decision"


def span_owner(path, source):
    if path == LAYERS:
        function_scope(source, ("copperSpan",))
    if path != CONNECTIVITY: return
    at, body = function_scope(source, ("copperSpan",))
    if not re.search(r"\bWaffleLayers\s*\.\s*copperSpan\s*\(", body):
        yield at, "connectivity physical span must delegate to WaffleLayers"
    compact = space.sub("", body)
    if "return[0,127]" in compact or "[Math.min(a,b),Math.max(a,b)]" in compact:
        yield at, "restored local connectivity physical span"
    at, body = function_scope(source, ("builder", "addEntity"))
    if not re.search(r"\bpadLayer\s*\(\s*parent\s*,\s*i\s*\)", body) or "constdeclared=i.layer||" in space.sub("", body):
        yield at, "connectivity layer declaration must use the shared padLayer"


def indexed_angle(body, index):
    names = {index}
    for assignment in ASSIGN.finditer(body):
        expression = INDEXED_LOOKUP.sub("", assignment[2])
        if names.intersection(re.findall(r"\b\w+\b", expression)):
            names.add(assignment[1])
    sample = set()
    for call in CALC.finditer(body):
        end = end_of(body, call.end() - 1, ")")
        arguments = body[call.end():end - 1]
        if names.intersection(re.findall(r"\b\w+\b", arguments)):
            sample.add(call[1])
    return {"sin", "cos"} <= sample or bool(sample - {"sin", "cos"})


def samplers(path, source, authored=None):
    for loop in LOOP.finditer(source):
        end = end_of(source, loop.end() - 1, ")")
        header = source[loop.end():end - 1]
        if loop[1] == "for":
            index = re.match(r"\s*(?:(?:let|var)\s+)?(\w+)\s*=(?!=)", header)
        elif loop[1] == "while":
            index = re.match(r"\s*(\w+)", header)
        else:
            index = re.search(r",\s*\(\s*\w+,\s*(\w+)\s*\)\s*=>", header)
        if not index:
            continue
        at = re.match(r"\s*", source[end:]).end() + end
        if loop[1].startswith("Array"):
            body = header[index.end():]
        elif source[at:at + 1] == "{":
            body = source[at:end_of(source, at, "}")]
        else:
            body = re.split(r"[;\n]", source[at:], 1)[0]
        if not indexed_angle(body, index[1]):
            continue
        compact = space.sub("", source[loop.start():end] + body)
        if any(exception in compact for exception in OTHER_BOUNDARIES.get(path, ())):
            continue
        if authored and authored[0] <= loop.start() < authored[1] and compact.startswith(MODEL_VERTICES):
            continue
        if path == "app/packages/import-export-altium/pcb-import.js" and compact.startswith(ALTIUM_VERTICES):
            preceding = space.sub("", source[max(0, loop.start() - 160):loop.start()])
            if preceding.endswith(ALTIUM_ARCHIVE):
                continue
        yield loop.start(), "local curve sampling; use resolved geometry with a model-space tolerance"


def ui_findings(row, path, source, uncommented):
    if row == "SUI01":
        patterns = {"retired standalone Appearance dialog": r"(?<![\w-])thp-dialog(?![\w-])"}
    elif row == "SUI02":
        if path == "app/index.html":
            uncommented = re.sub(r"<!--[\s\S]*?-->", lambda m: blank(m[0]), uncommented)
            patterns = {"retired second Help shortcut reference": r"""\bdata-action\s*=\s*(['"])cheatsheet\1"""}
        else:
            patterns = {
                "retired shortcut reference dialog": r"(?<![\w-])keys-dialog(?![\w-])",
                "retired shortcut reference route": r"\bWaffleEditorKeys\s*(?:\?\.|\.)\s*help\b",
            }
    elif row == "SUI03":
        patterns = {"retired violation-details policy": r"\bviolationDetails\b"}
    elif row == "SUI05":
        patterns = {
            "retired history dialog class": r"(?<![\w-])(?:fh-dialog|blame-dialog)(?![\w-])",
            "retired file history dialog route": r"""\bWaffleFileHistory\s*(?:(?:\?\.)?\[\s*['"]open['"]\s*\]|(?:\?\.|\.)\s*open\b)""",
            "retired direct Blame route": r"""\bWaffleBlame\s*(?:(?:\?\.)?\[\s*['"]showHistory['"]\s*\]|(?:\?\.|\.)\s*showHistory\b)""",
            "retired project history asset": r"\bhistory/project-history\.(?:js|css)\b",
        }
    elif row == "SUI07":
        if path == MOTION_INSPECTOR + "/waffle-extension.json":
            try:
                manifest = json.loads(uncommented)
            except ValueError:
                yield 0, "Motion Inspector must have an extension manifest"
                return
            if not isinstance(manifest, dict) or manifest.get("enabledByDefault") is not False or manifest.get("main") != "main.js":
                yield 0, "Motion Inspector must remain an optional extension with its own presentation"
            return
        if path == MOTION_INSPECTOR + "/main.js":
            return
        patterns = {"retired built-in Motion Inspector": r"\bWaffleMotionInspector\b|\beditor/motion-inspector\.(?:js|css)\b"}
    elif row == "F03":
        patterns = {
            "retired plain Undo dispatcher": r"\bpaintLegacy\s*(?:\?\.)?\s*\(",
            "retired Visual History renderer switch": r"""\bbutterEnabled(?:\?\.)?\s*\(\s*['"]visualHistory['"]|\.on(?:\?\.)?\s*\(\s*['"]butter\.visualHistory['"]""",
            "retired plain undo row": r"(?<![\w-])hist-opt-",
        }
    elif row == "D04":
        patterns = {
            "retired standalone DRC results panel": r"(?<![\w-])drc-panel(?![\w-])",
            "retired standalone DRC results route": r"\bWaffleDRC\s*(?:\?\.|\.)\s*openDialog\b",
        }
    elif row == "SUI04":
        patterns = {
            "retired review dialog or overlay": r"(?<![\w-])rd-(?:bar|chips?|current|dialog|form|intro|nav|note|range|status|title)(?![\w-])",
            "retired inline review module": r"\bhistory/review-diff\.js\b|\bWaffleReviewDiff\b",
            "retired inline review fallback": r"\bstartInline\b",
        }
        if path == GIT_PICKER and len(re.findall(r"\bfunction\s+openComparison\s*\(", source)) != 1:
            yield 0, "expected one openComparison launch/retry owner"
        for name in REVIEW_CALLERS.get(path, ()):
            headers = list(re.finditer(rf"\bfunction\s+{name}\s*\(", source))
            if len(headers) != 1:
                yield 0, f"could not identify the single {name} route"
                continue
            start = end_of(source, headers[0].end() - 1, ")")
            start += re.match(r"\s*", source[start:]).end()
            if source[start:start + 1] != "{":
                yield headers[0].start(), f"could not identify the {name} route body"
                continue
            end = end_of(source, start, "}")
            body = source[start:end]
            with_literals = uncommented[start:end]
            if path == GIT_PICKER:
                calls = list(re.finditer(r"\bopenComparison\s*\(", body))
                if len(calls) != 1:
                    yield headers[0].start(), f"{name} must delegate to the one openComparison launcher"
                else:
                    # The viewer passed into the launcher can start the comparison.
                    # A viewer launch elsewhere bypasses the common retry/current check.
                    first = calls[0].start()
                    last = end_of(body, calls[0].end() - 1, ")")
                    body = body[:first] + blank(body[first:last]) + body[last:]
                    with_literals = with_literals[:first] + blank(with_literals[first:last]) + with_literals[last:]
            elif not re.search(r"\bWaffleGit\s*(?:\?\.|\.)\s*compare\s*(?:\?\.)?\s*\(", body):
                yield headers[0].start(), f"{name} must delegate to WaffleGit.compare"
            if re.search(r"\bWaffleDiffView\b", uncommented[start:end]) or re.search(
                r"(?:\.|\?\.)\s*(?:start|sinceSave)\s*(?:\?\.)?\s*\(", body
            ) or re.search(r"""\[\s*(['"])(?:start|sinceSave)\1\s*\]\s*(?:\?\.)?\s*\(""", with_literals):
                yield headers[0].start(), f"{name} bypasses git-picker.openComparison"
    else:
        return
    for reason, pattern in patterns.items():
        for hit in re.finditer(pattern, uncommented):
            yield hit.start(), reason


def curve_findings(path, source):
    authored = None
    try:
        if path == MODEL:
            at, body = function_scope(source, ("arcProjection",))
            authored = (at, at + len(body))
            if MODEL_VERTICES not in space.sub("", body):
                yield at, "native authored arc vertices require the stored equal-angle projection"
        elif path == KICAD:
            at, body = function_scope(source, ("trackArc",))
            if len(re.findall(r"\barcProjection\b", body)) != 1 or not re.search(
                r"\bA\s*\.\s*arcProjection\s*\(", body
            ):
                yield at, "KiCad native track must retain its authored arc projection"
            for hit in re.finditer(r"\barcProjection\b", source):
                if not at <= hit.start() < at + len(body):
                    yield hit.start(), "authored KiCad track projection used outside trackArc"
            at, body = function_scope(source, ("pts",))
            if not re.search(r"\bG\s*\(\s*\)\s*\.\s*arc3\s*\(", body):
                yield at, "KiCad polygon arcs must use the shared S-expression projection"
        elif path == FAB:
            for hit in re.finditer(r"\barcProjection\b", source):
                yield hit.start(), "fabrication must project grid-collapse arcs through GeometryCurves"
            at, body = function_scope(source, ("gerber", "arcStroke"))
            if not re.search(r"\b(?:C|WaffleGeometryCurves)\s*\.\s*project\s*\(", body):
                yield at, "Gerber grid-collapse fallback must use the shared projector"
            if not re.search(r"\bdrawArc\s*\(", body):
                yield at, "representable Gerber arcs must retain exact opcodes"
    except ValueError as error:
        yield 0, str(error)
    for step in SAGITTA.finditer(source):
        yield step.start(), "local sagitta subdivision; use resolved geometry"
    yield from samplers(path, source, authored)


def finds(row, path, raw):
    if row in ADAPTERS:
        owner, retired = ADAPTERS[row][path]
        # Preserve quoted module names and embedded Python in the test harnesses.
        code = IGNORED.sub(lambda m: blank(m[0]) if m[0].startswith(("//", "/*")) else m[0], raw)
        if path == "mcp/board_runner.py" and row == "BR03":
            # The header codec is the Python owner. All other functions must delegate.
            definitions = list(re.finditer(r"(?ms)^def _frame_header\(.*?(?=^\S|\Z)", code))
            if len(definitions) != 1:
                yield 0, "expected one three-slot Python frame codec"
            elif sorted(re.findall(r"""struct\.(pack|unpack)\(\s*["']<3I["']""", definitions[0][0])) != ["pack", "unpack"]:
                yield definitions[0].start(), "the frame owner must encode and decode the header"
            code = re.sub(r"(?ms)^def _frame_header\(.*?(?=^\S|\Z)", lambda m: blank(m[0]), code)
        if scopes := ADAPTER_SCOPES.get((row, path)):
            source = IGNORED.sub(lambda m: blank(m[0]), code)
            for name in scopes:
                try:
                    at, body = function_scope(source, (name,))
                except ValueError as error:
                    yield 0, str(error)
                    continue
                if owner not in body:
                    yield at, f"{name} must delegate to {owner}"
                duplicate = retired.search(body)
                if duplicate:
                    yield at + duplicate.start(), f"restored local implementation of {owner}"
            return
        for name in ADAPTER_OWNERS.get((row, path), ()):
            try:
                at, body = function_scope(IGNORED.sub(lambda m: blank(m[0]), code), (name,))
            except ValueError as error:
                yield 0, str(error)
                continue
            end = at + len(body)
            code = code[:at] + blank(code[at:end]) + code[end:]
        # A tuple names owners that are one: the shared dialog adopted (openDialog) or built (dialog).
        owners = (owner,) if isinstance(owner, str) else owner
        if not any(o in code for o in owners):
            yield 0, f"missing delegation to {' or '.join(owners)}"
        duplicate = retired.search(code)
        if duplicate:
            yield duplicate.start(), f"restored local implementation of {' or '.join(owners)}"
        return
    source = IGNORED.sub(lambda m: blank(m[0]), raw)
    if row == "PR01":
        for pattern, reason in PROJECT_READS:
            for match in pattern.finditer(source):
                yield match.start(), reason
        return
    if row == "LA12":
        code = IGNORED.sub(lambda m: blank(m[0]) if m[0].startswith(("//", "/*")) else m[0], raw)
        if path.endswith(".py"):
            code = re.sub(r"(?m)^\s*#[^\n]*", lambda m: blank(m[0]), code)
        owner = FOLDER_LIBRARY_OWNERS[path]
        if owner and owner not in code:
            yield 0, f"missing delegation to {owner} from app/translators.json"
        for match in FOLDER_LIBRARY_ALLOWLIST.finditer(code):
            yield match.start(), "hardcoded library-extension allowlist; read folderLibraries from app/translators.json"
        if path in ("mcp/library_sources.py", "native/macos/HostState.swift", "native/linux/waffle.py", "native/windows/src/Core/LibraryFolders.cs"):
            for match in FOLDER_LIBRARY_SINGLE_CAP.finditer(code):
                yield match.start(), "hardcoded library cap; read folderLibraries from app/translators.json"
        return
    names = ROWS[row][path].split()
    if names:
        for item in re.finditer(DECLARATION % "|".join(names), source):
            yield item.start(), f"restore of retired {item[1]}"
    if row in DELEGATES:
        if path in DELEGATES[row]:
            scope, name = DELEGATES[row][path]
            try:
                at, body = function_scope(source, scope)
                if not re.search(rf"\b{name}\s*\(", body) or (
                    row == "G09" and re.search(r"\bM\.(?:padLand|pad|via)\(", body)
                ):
                    yield at, f"{path} must use the shared {name} decision"
                if row == "G05":
                    for hit in PAD_ROW_COPY.finditer(source):
                        yield hit.start(), f"{path} restores a local pad row decision"
            except ValueError as error:
                yield 0, str(error)
        else:
            owner = "padPlanes" if row == "G05" else "maskSeeds"
            if len(re.findall(rf"\bfunction\s*\*?\s+{owner}\s*\(", source)) != 1:
                yield 0, f"expected one shared {owner} decision"
            if row == "G05" and len(re.findall(DECLARATION % "hasPadRows", source)) != 1:
                yield 0, "expected one shared hasPadRows decision"
    geometry = {"G01": piece_owner, "G02": ink_owner, "G08": span_owner}
    if row in geometry:
        try:
            yield from geometry[row](path, source)
        except ValueError as error:
            yield 0, str(error)
    if row in ("SUI01", "SUI02", "SUI03", "SUI04", "SUI05", "SUI07", "F03", "D04"):
        uncommented = IGNORED.sub(lambda m: blank(m[0]) if m[0].startswith(("//", "/*")) else m[0], raw)
        yield from ui_findings(row, path, source, uncommented)
    if row == "G03":
        yield from curve_findings(path, source)
    if row in ("ED05", "ED06", "ED07"):
        yield from change_findings(row, path, source, IGNORED.sub(lambda m: blank(m[0]) if m[0].startswith(("//", "/*")) else m[0], raw))


def change_findings(row, path, source, uncommented):
    if row == "ED07":
        for hit in CHANGE_LISTENER.finditer(uncommented):
            start, call = hit.end(), hit.start("call") if hit["call"] else hit.start("loop")
            name = re.match(r"[A-Za-z_$][\w$]*(?=\s*[,)])", source[start:])
            try:
                at, body = function_scope(source, (name[0],)) if name else (start, source[start:end_of(source, call, ")")])
            except ValueError:
                continue  # a listener defined some other way
            if filtered := EDIT_FILTER.search(body):
                yield at + filtered.start(), "an edit-only \"change\" listener subscribes with onEdit"
        return
    try:
        at, body = function_scope(source, ("announceChange",))
    except ValueError as error:
        yield 0, str(error)
        return
    if row == "ED05":
        rest = uncommented[:at] + blank(uncommented[at:at + len(body)]) + uncommented[at + len(body):]
        for hit in RAW_CHANGE.finditer(rest):
            yield hit.start(), "the editor emits \"change\" from announceChange only"
        return
    for name in ANNOUNCED:
        try:
            at, body = function_scope(source, (name,))
        except ValueError as error:
            yield 0, str(error)
            continue
        if not re.search(r"\bannounceChange\s*\(", body):
            yield at, f"{name} must announce its change (announceChange)"


ANNOUNCER = 'function announceChange(d){G.WaffleExtensions?.notify("documentChanged");navEmit("change",d);} function applyChange(o){announceChange(o);}'
LISTENERS = "h.onEdit(d => index()); h.on?.('change', refresh); function refresh(d) { paint(d?.source); }"


# The footprint a placed part uses is its chosen alternate (part.footprintName) or the default, with a
# legacy mirror's artwork corrected: Waffle.placedFootprint(defs, part, doc), the one owner. Reading
# def.footprint for a placed part draws, exports or checks the default under a part that names another
# footprint; Waffle.resolveFootprint on the stored definition skips the legacy-mirror correction.
SCRIPT_ROOTS = ("app", "mcp")
# A stored definition looked up by a placed part: get(x.def), defOf(defs, x.def), libDef(env, x.def), defs[x.def].
PLACED_LOOKUP = r"(?:(?:\w|\.|\?\.)*\s*\(\s*(?:[\w.]+\s*,\s*)?\w+\.def\s*\)|[\w.]+\s*(?:\?\.)?\[\s*\w+\.def\s*\])"
PLACED_INLINE = re.compile(r"(?:\(\s*(?:[\w.]+\s*,\s*)?[\w.]+\.def\s*\)|\[\s*\w+\.def\s*\])\s*\??\.\s*footprint\b(?!s|Name)|"
                           r"\bresolveFootprint\s*(?:\?\.)?\(\s*" + PLACED_LOOKUP)
PLACED_ASSIGN = re.compile(r"\b(?:const|let|var)\s+(\w+)\s*=\s*" + PLACED_LOOKUP + r"|"
                           r"\b(\w+)\s*=\s*[\w.]*?(?:defs|D|defMap|lib|library|index)\w*\s*(?:\?\.)?\.get\s*(?:\?\.)?\(\s*\w+\.def\s*\)")
# A second owner: a helper outside the kernel that returns resolveFootprint of its own parameters.
PLACED_WRAPPER = re.compile(r"\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*=>[^;\n]*?\bresolveFootprint\s*\(\s*\1\s*,\s*\2\s*\)|"
                            r"\bfunction\s+\w+\s*\(\s*(\w+)\s*,\s*(\w+)[^)]*\)\s*\{\s*return\b[^;\n]*?\bresolveFootprint\s*\(\s*\3\s*,\s*\4\s*\)")
PLACED_WINDOW = 30
# A line that asks the owner may fall back to the default where the owner is not loaded.
PLACED_OWNER = re.compile(r"\bplacedFootprint\s*\(")
# Definition editors: they read or rewrite the definition itself, not one placed part's footprint.
PLACED_DEFINITION_READS = {
    "app/packages/pcb-stackup/stackup.js": ("if (def?.footprint && !seen.has(def))",),  # layer remap rewrites the library definitions
    "app/packages/library/library-harvest.js": ("if (!def?.footprint) continue;", "drawn(placed.def).footprint"),  # takes the definition itself as a component
    "app/packages/library/component-swap.js": ("isDefault=itemDef?.footprint",),  # is the target the definition's own default?
    "app/packages/pcb-placement/layout-transplant.js": (
        "collectBlobs(origDef.footprint)",  # copies the definition into the block
        "if (curDef?.footprint) {",  # looks up the definition's mirrored counterpart
    ),
    "app/packages/import-export-kicad/kicad-export.js": ("resolved===def?.footprint",),  # is the placed footprint the definition's default?
    "app/packages/import-export-altium/altium-export.js": (  # does the part select the definition's default?
        "Atr.resolveFootprint(def, i) === def?.footprint", "Atr.resolveFootprint(def, item) === def.footprint"),
    "app/packages/import-export-kicad/library-import-kicad.js": ("chosen?.def?.footprint?.name",),  # a library match, not a placed part
    "app/packages/translator-worker/source-copy.js": ("observed?.footprint", "!baseDef?.footprint||!afterDef?.footprint"),  # definition round trip
}


def placed_footprint_findings(path, source):
    """Line indexes of placed-part reads of def.footprint outside the owner."""
    allowed = PLACED_DEFINITION_READS.get(path, ())
    lines = source.split("\n")
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line) + 1)
    hits = set()
    for n, line in enumerate(lines):
        if PLACED_INLINE.search(line):
            hits.add(n)
        for match in PLACED_ASSIGN.finditer(line):
            name = match.group(1) or match.group(2)
            read = re.compile(r"\b" + re.escape(name) + r"\s*(?:\?\.|\.)\s*footprint\b(?!s|Name)|"
                              r"\bresolveFootprint\s*(?:\?\.)?\(\s*" + re.escape(name) + r"\s*,")
            for k in range(n, min(len(lines), n + PLACED_WINDOW)):
                if k > n and re.search(r"\b(?:const|let|var)\s+" + re.escape(name) + r"\b", lines[k]):
                    break
                if read.search(lines[k][match.end():] if k == n else lines[k]):
                    hits.add(k)
                    break
    if path != "app/kernel/model/model.js":
        for n, line in enumerate(lines):
            if PLACED_WRAPPER.search(line):
                hits.add(n)
    for n in sorted(hits):
        if not PLACED_OWNER.search(lines[n]) and not any(snippet in lines[n] for snippet in allowed):
            yield offsets[n], "placed part reads def.footprint; ask Waffle.placedFootprint(defs, part, doc)"


# A document is found by its ID or name through Waffle.findDocument(project, ref, kind): the ID wins, a name
# matches in any letter case, and a name that several documents share is refused. Any other lookup by name is a
# copy of that rule. This follows a list of documents through filter, sort and the like and through the
# variables that hold it. A callback that picks documents (find, filter, some) may not read a name at all; a loop
# or a map may not compare one or key a table by it. A document handed to a helper that reads its name,
# or taken by its index, is not seen.
DOCUMENT_LIST = re.compile(r"\b(?:\w*[dD]ocuments(?:\s*\(\s*\))?|docs|\w*[sS]heets|\w*[bB]oards|doc(?:ument)?sOf\s*\([^()]*\))(?![\w$(])")
LIST_END = re.compile(r"(?:\s*(?:\|\||\?\?)\s*\[\s*\])?[\s)\]]*")
LIST_CALL = re.compile(r"\??\.\s*(\w+)\s*\(")
LIST_HOLDER = re.compile(r"([\w$]+)\s*=\s*(?:Array\s*\.\s*from\s*\()?[\[(.\s]*(?:[\w$]+\s*(?:\(\s*\))?\s*\??\.\s*)*$")
LIST_LOOP = re.compile(r"\bfor\s*\(\s*(?:const|let|var)\s+(\{[^{}]*\}|[\w$]+)\s+of\s[^;{}]*$")
LIST_KEEPS = {"filter", "slice", "sort", "toSorted", "reverse", "toReversed", "concat", "values"}
LIST_PICKS = {"find", "findLast", "findIndex", "findLastIndex", "filter", "some", "every"}
LIST_WALKS = {"map", "flatMap", "forEach"}
CALLBACK = re.compile(r"\s*(?:async\s+)?(?:function\b\s*\w*\s*)?\(?\s*(?P<v>\{[^{}]*\}|[A-Za-z_$][\w$]*)[^=(){]*\)?\s*(?:=>|\{)")
NAMES_SEARCHED = re.compile(r"\s*\??\.\s*(?:indexOf|lastIndexOf|includes|find(?:Last)?(?:Index)?|some)\s*\(")
# A name beside an equality, given to a lookup, in an array that is searched, or the key of a pair or a table.
NAME_COMPARED = (r"{0}(?:[\s)]|(?:\|\||\?\?)\s*(?:\"[^\"]*\"|'[^']*')?\s*(?=\))|\??\.\s*\w+\s*\(\s*\))*[!=]==?|"
                 r"(?:[!=]==?\s*|\b(?:includes|has|get|indexOf)\s*\(\s*|^\s*\[\s*)(?:[\w.]*\(\s*)*{0}|"
                 r"\[[^\[\]]*{0}[^\[\]]*\]\s*(?:\??\.\s*(?:includes|indexOf|some)\b|(?:\?\?|\|\|)?=(?!=))")
# Lines that compare a name for another purpose, or match loosely on purpose.
DOCUMENT_NAME_READS = {
    # Queries, note fields and mentions match text someone is typing. A name that fits no document or several
    # has its own answer there, a hint or unresolved text, where Waffle.findDocument would throw.
    "app/kernel/records/note-fields.js": (
        "docsOf(project).filter(d=>d.id===query.sheet||lower(d.name)===lower(query.sheet))", "lower(d.name)!==lower(query.sheet)) continue;",
        "docsOf(project).find(d=>d.id===q.sheet || lower(d.name)===lower(q.sheet))"),
    "app/packages/query/design-query-context.js": ("(d.id === name || d.name === name)) matches.push([d,d]);",),
    "app/packages/query/query-lint.js": ("lower(d.name) === lower(parsed.sheet)",),
    "app/packages/notebook-authoring/mentions.js": ('if (lower(d.name) === key) return {kind: "sheet"',),
    "app/packages/slides-views/links.js": ("doc.name.toLowerCase() === token",),
    # Is the name taken?
    "app/packages/automation/commands-headless.js": ('fail("A document is already named "', 'if (p.documents.some(d => d !== doc && String(d.name || "").toLowerCase() === key))'),
    "app/shell/project-io-staging/editor-files.js": ("if (folder.documents().some(d => d.id !== id && d.kind === kind",),
    # Did this document's name change since it was read or drawn?
    "app/kernel/model/signals.js": ("hit.items === sheet.items && hit.name === sheet.name",),
    "app/shell/palette-search/search-index.js": ("ds.name !== d.name + SEP + d.kind",),
    "app/packages/editor-tools/navigator-panel.js": ("c.doc !== d || c.name !== d.name",),
    "app/shell/workbench/workbench.js": ("if(label.textContent!==doc.name)",),
    # Sheets that are not documents: a drawing's own and a spreadsheet's.
    "app/packages/drawings/drawing.js": ("D.sheets.find(s => s.id === ref || s.name === ref)",),
    "app/packages/library/library-import-dblib.js": ("sheets.find(s => norm(s.name) === norm(opts.sheet))", "state.xlsx.sheets.find(s => s.name === state.sheetName)"),
}


def listed_documents(source):
    """(start, end, parameter, method) of every callback and loop body that takes documents from a list."""
    lists, held = [(m.start(), m.end()) for m in DOCUMENT_LIST.finditer(source)], set()
    while lists:
        start, at = lists.pop()
        loop = LIST_LOOP.search(source, max(0, start - 200), start)
        if loop:
            body = end_of(source, source.index("(", loop.start()), ")")
            body += re.match(r"\s*", source[body:]).end()  # a block, or one statement
            end = end_of(source, body, "}") if source[body:body + 1] == "{" else source.find(";", body) % (len(source) + 1)
            yield body, end, loop[1], "for"
        while True:
            at = LIST_END.match(source, at).end()
            call = LIST_CALL.match(source, at)
            if not call:
                break
            end = end_of(source, call.end() - 1, ")")
            taken = CALLBACK.match(source, call.end(), end)
            if taken and call[1] in LIST_PICKS | LIST_WALKS:
                searched = call[1] == "map" and NAMES_SEARCHED.match(source, end)
                yield taken.end(), end - 1, taken["v"], "find" if searched else call[1]
            if call[1] not in LIST_KEEPS:
                break
            at = end
        holder = LIST_HOLDER.search(source, max(0, start - 200), start)
        if holder and not call and re.match(r"[,;}\w]|$", source[at:at + 1]) and (holder.start(), at) not in held:
            held.add((holder.start(), at))
            depth, block = 0, at  # to the end of the enclosing block
            while block < len(source) and depth >= 0:
                depth += (source[block] in "({[") - (source[block] in ")}]")
                block += 1
            uses = re.compile(r"(?<![\w$.])" + re.escape(holder[1]) + r"(?![\w$(])")
            lists += [(m.start(), m.end()) for m in uses.finditer(source, at, block)]


def document_name_findings(path, raw):
    """Offsets of a listed document's name compared outside the owner."""
    if path == MODEL or not DOCUMENT_LIST.search(raw):
        return
    allowed, source, hits = DOCUMENT_NAME_READS.get(path, ()), IGNORED.sub(lambda m: blank(m[0]), raw), set()
    for start, end, taken, method in listed_documents(source):
        if taken.startswith("{"):
            field = re.search(r"[{,]\s*name\b\s*(?::\s*([\w$]+))?", taken)
            if not field:
                continue
            name = r"(?<![\w$.])" + re.escape(field[1] or "name") + r"\b(?!\s*:)"
        else:
            name = r"(?<![\w$.])" + re.escape(taken) + r"\s*\??\.\s*name\b"
        for hit in re.finditer(name if method in LIST_PICKS else NAME_COMPARED.replace("{0}", name), source[start:end]):
            hits.add(start + hit.start())
    for at in sorted(hits):
        line = raw[raw.rfind("\n", 0, at) + 1:].split("\n", 1)[0]
        if not any(snippet in line for snippet in allowed):
            yield at, "a document looked up by name; ask Waffle.findDocument(project, ref, kind)"


CHORD = re.compile(r"(?:\*\s*16|<<\s*4)\s*[+|]")


def key_reader_findings(path, raw):
    """A key press finds its command through WaffleKeymap.nodeFor, which knows the readings of a layout."""
    if path == KEYMAP or "eventKey" not in raw:
        return
    for match in CHORD.finditer(IGNORED.sub(lambda m: blank(m[0]), raw)):
        yield match.start(), "a chord made from eventKey(); find the command with WaffleKeymap.nodeFor"


# The key map reads a key and a context for everyone. The importer turns VS Code's key names into Waffle's, and a macro
# record keeps the rule of its file format, which older versions check.
KEY_TEXT = (
    (re.compile(r"""split\(\s*(?:["']\+["']|/\\\+/\w*)\s*\)"""), "a key read by hand; ask WaffleKeymap.checkKey, or normalize",
     ("app/packages/onboarding-compat/vscode-theme.js",)),
    (re.compile(r"""split\(\s*(?:["'](?:&&|\|\|)["']|/[^/\n]*(?:&&|\\\|\\\|)[^/\n]*/\w*)\s*\)"""), "a context read by hand; ask WaffleKeymap.compileWhen",
     ("app/packages/import-export-kicad/import-kicad.js",)),  # the conditions of KiCad's own rule files
    (re.compile(r"\[[A-Za-z\\]{8,}\]\$/"), "a list of reserved keys; WaffleKeymap.RESERVED and checkKey know the keys that are taken",
     ("app/packages/macros/macro-service.js",)),
)


def key_text_findings(path, raw):
    if path == KEYMAP or ".min." in path:
        return
    for pattern, reason, allowed in KEY_TEXT:
        if path not in allowed:
            for match in pattern.finditer(raw):
                yield match.start(), reason


# A key pressed on the page or a canvas is a command, and the key map finds it: the key sets and the user change the keys.
# These listeners read a letter, a digit, Space, Delete or Backspace themselves, so many in each file. The list may only
# get shorter.
OWN_KEYS = {
    "app/packages/library/symbol-wizard-ui.js": (1, "F fits the wizard's preview, which has no other command"),
    "app/packages/onboarding-compat/welcome.js": (1, "Enter and Space press the picture as a button"),
    "app/packages/pcb-pours/polygon-pour.js": (1, "T, G warms the pour engine up and runs nothing"),
    "app/shell/navigation/docs-family.js": (1, "the slide keys, while a presentation runs"),
    "app/shell/workbench/dock.js": (1, "Delete closes the panel whose tab has the focus"),
}
KEY_LISTENER = re.compile(r"""\b(?:addEventListener\??\.?\(\s*(?:["']key(?:down|up|press)["']|(\w+))\s*,|onkey(?:down|up|press)\s*=(?!=))""")
KEY_PAGE = re.compile(r"(?:^|[^\w$.])(?:(?:[\w$]+\??\.)*(?:document|window|globalThis|win|childWin|doc|curDoc|D|G|\w*[cC]anvas\d?\w*(?:\(\))?)\)?\??\.)?$")
KEY_TYPES = re.compile(r"""\[[^\]]*["']key(?:down|up|press)["'][^\]]*\]\s*\)[^;]*$""")
FIXED_KEY = re.compile(r"""(?:[!=]==?\s*|\bcase\s*|[\[,]\s*)(["'`])(?:[A-Za-z\d ]|Space|Delete|Backspace|Key[A-Z]|Digit\d)\1"""
                       r"""|\[(?:a-z|A-Z|0-9|\\d|[A-Za-z\d]{2,})[^\]\n]*\][^\n/]*/\w*\.test\(""")


# A listener on the page hears a press on a canvas before the editor does. What it opens there is drawn over the drawing,
# and whether the overlay or the object under it takes the press is WaffleNavCommon.press()'s to say. A mode of its own
# takes every press while it is on, but the key for Pan still pans: it asks panHeld().
OWN_PRESS = {
    "app/packages/editor-tools/lasso.js": "the lasso, while its tool is on",
    "app/packages/pcb-editing/pin-swap.js": "the pin swap, while its tool is on",
    "app/packages/review/review-annotate.js": "the area of a comment being placed",
    "app/packages/schematic-authoring/connection-preview.js": "closes its card, and notes the entry the press selects",
    "app/shell/navigation/crossprobe-input.js": "notes an Alt press, for the click that may follow",
}
WATCHES_PRESS = {
    "app/packages/widgets/sheet-widget-runtime.js": "notes where the press was; the click that follows asks",
    "app/shell/navigation/split-follow.js": "notes where the press was, for the pane beside it",
    "app/shell/workbench/touch-precision.js": "tells a finger from a mouse",
}
PRESS_LISTENER = re.compile(r"(?<![\w$.])(?:(?:document|window|globalThis|doc|D|G)\.)?addEventListener\(\s*[\"']pointerdown[\"']\s*,")
ON_CANVAS = re.compile(r"CANVAS|[cC]anvas\b|\bpane(?:Of|At)\(")


def press_listener_findings(path, raw):
    if ".min." in path or path in WATCHES_PRESS or "pointerdown" not in raw:
        return
    code = IGNORED.sub(lambda m: blank(m[0]), raw)
    for match in PRESS_LISTENER.finditer(raw):
        handler = handler_text(raw, code, match.end()) if code[match.start()] != " " else None
        if handler and ON_CANVAS.search(handler) and not re.search(r"\.press\(" if path not in OWN_PRESS else r"\bpanHeld\b", handler):
            yield match.start(), "takes a press on a canvas that may be for the object there, a tool or Pan; ask WaffleNavCommon.press()"


# Keys of a composing input method never reach a listener (app/shell/ui/host-documents.js gateComposition), so a key
# listener asks nothing about it. The checks from before the gate go as their files are touched: this may only shrink.
COMPOSITION_CHECKS = 52  # the gate is one of them


def composition_findings(raw):
    if "isComposing" in raw:
        code = IGNORED.sub(lambda m: blank(m[0]), raw)
        for match in KEY_LISTENER.finditer(raw):
            if code[match.start()] != " " and not match[1] and "isComposing" in (handler_text(raw, code, match.end()) or ""):
                yield match.start()


# The text of a listener that begins at `at`, in place or as a function of the file named there; None where it is not found.
def handler_text(raw, code, at):
    name = re.match(r"\s*(\w+)\s*[,;)]", raw[at:])
    if name:
        handler = re.search(r"\bfunction\s+%s\s*\(|\b%s\s*=\s*(?:async\s*)?(?=\(|\w+\s*=>|function)" % (name[1], name[1]), code)
        if not handler:
            return None
        at = handler.end()
    brace, stop = code.find("{", at), code.find(";", at)
    if brace >= 0 and not 0 <= stop < brace:
        stop = end_of(code, brace, "}")
    return raw[at:stop if stop >= 0 else None]


def key_listener_findings(path, raw):
    if ".min." in path:
        return
    for match in re.finditer(r"\bspace(?:Held|Down)\b", raw):
        yield match.start(), "the key for Pan followed by hand; ask WaffleNavHost.panHeld()"
    if not re.search(r"key(?:down|up|press)", raw):
        return
    code, found = IGNORED.sub(lambda m: blank(m[0]), raw), []
    for match in KEY_LISTENER.finditer(raw):
        line = raw.rfind("\n", 0, match.start()) + 1
        if code[match.start()] == " " or not KEY_PAGE.search(raw[max(line, match.start() - 80):match.start()]):
            continue
        # for (const type of ["keydown", …]) addEventListener(type, …)
        if match[1] and not KEY_TYPES.search(raw[max(0, match.start() - 300):match.start()]):
            continue
        key = FIXED_KEY.search(handler_text(raw, code, match.end()) or "")
        if key:
            found.append((match.start(), "a key read by hand (" + key[0].strip() + "); name the command in the key map, or among a tool's commands (editor.js liveTools)"))
    allowed = OWN_KEYS.get(path, (0, ""))[0]
    if len(found) > allowed:
        yield from found
    elif len(found) < allowed:
        yield 0, f"reads {len(found)} keys by hand; OWN_KEYS still allows {allowed}"


def repository_scan(root):
    """The rules that hold in every script of app/ and mcp/, not at listed sites."""
    failed, composing = False, []
    for base in SCRIPT_ROOTS:
        for file in sorted(f for f in (root / base).rglob("*") if f.suffix in (".js", ".cjs", ".mjs")):
            rel = file.relative_to(root).as_posix()
            if "/vendor/" in rel or rel.startswith("app/extensions/packages/") or rel.endswith("source.js"):
                continue
            source = file.read_text(encoding="utf-8", errors="replace")
            for index, reason in (*placed_footprint_findings(rel, source), *document_name_findings(rel, source), *key_reader_findings(rel, source), *key_text_findings(rel, source), *key_listener_findings(rel, source), *press_listener_findings(rel, source)):
                print(f"{rel}:{source.count(chr(10), 0, index) + 1}: {reason}")
                failed = True
            composing += [f"{rel}:{source.count(chr(10), 0, index) + 1}" for index in composition_findings(source)]
    if len(composing) > COMPOSITION_CHECKS:
        print(f"{len(composing)} key listeners check isComposing, {COMPOSITION_CHECKS} did; host-documents.js keeps those keys from every listener: " + ", ".join(composing))
        failed = True
    return failed


def controls():
    for source, reject in (
        ("V.find(p, p?.activeVariant)", True),
        ("WaffleVariants?.find(project(), project().activeVariant)", True),
        ("find(p, p.variantApplied.id)", True),
        ("R.find(p, w.letter)", True),
        ("if (globalThis.WaffleRevisions?.guard(p)) return", True),
        ("WaffleRevisions.guard?.(p)", True),
        ("V.current(p); find(p, p.variantApplied); R.find(p, entry); WaffleRevisionRecord.blocked(p)", False),
        ("// find(p, p.activeVariant)", False),
    ):
        if bool(list(finds("PR01", EDITOR, source))) != reject:
            raise SystemExit(f"single-owner PR01 control failed: {source}")
    for path, source, reject in (
        ("app/packages/library/library-sources.js", 'const fl = WaffleTranslatorRegistry.folderLibraries();\nconst EXT_KIND = [[".kicad_sym", "kicad-sym"], [".schlib", "schlib"]];', True),
        ("app/packages/library/library-sources.js", 'const fl = WaffleTranslatorRegistry.folderLibraries();\nif (kind === "schlib" || kind === "pcblib") return altiumRows(kind, bytes, path);', False),
        ("app/packages/library/library-sources-ui.js", 'pickFiles(WaffleTranslatorRegistry.foreignLibraryAccept())', False),
        ("app/packages/library/library-sources-ui.js", 'pickFiles(".kicad_sym,.kicad_mod,.SchLib,.schlib,.lbr,.olb")', True),
        ("app/packages/library/library-import-dblib.js", 'pickFilesInput(WaffleTranslatorRegistry.foreignLibraryAccept())', False),
        ("app/packages/library/library-import-dblib.js", 'pickFilesInput(".schlib,.pcblib,.intlib,.lbr,.kicad_sym,.kicad_mod")', True),
        ("app/packages/translator-worker/translator-adapters.js", 'WaffleTranslatorRegistry.folderLibrary(f.name)', False),
        ("app/packages/translator-worker/translator-adapters.js", '/\\.(schlib|pcblib|intlib|lbr|kicad_sym|kicad_mod)$/i', True),
        ("app/shell/project-io-staging/drop-receiver.js", 'files("library", ["wlib", ...WaffleTranslatorRegistry.folderLibraries()])', False),
        ("app/shell/project-io-staging/drop-receiver.js", 'files("library", ["wlib","atrlib","schlib","pcblib","intlib","kicad_sym","kicad_mod","lbr","olb"])', True),
        ("mcp/library_sources.py", 'folder_libs = row.get("folderLibraries")\nKINDS = re.compile(r"\\.(kicad_sym|schlib|olb)$")', True),
        ("mcp/library_sources.py", 'folder_libs = row.get("folderLibraries")\nreturn LIMITS["intlib"] if path.endswith(".intlib") else LIMITS["file"]', True),
        ("mcp/library_sources.py", '"""Altium (.SchLib, .PcbLib, .IntLib), KiCad (.kicad_sym, .kicad_mod) and OrCAD (.olb)."""\nfolder_libs = row.get("folderLibraries")', False),
        ("native/macos/HostState.swift", 'let caps = translators.folderLibraryCaps\nlet altium = ["prjpcb", "schdoc", "schlib", "pcblib"]', False),
        ("native/macos/HostState.swift", 'let caps = translators.folderLibraryCaps\nif ["atrlib", "schlib", "kicad_sym"].contains(ext) { return 64 << 20 }', True),
        ("native/macos/HostState.swift", 'let caps = translators.folderLibraryCaps\nif ext == "kicad_mod" { return 8 << 20 }', True),
        ("native/macos/main.swift", 'for ext in translators.folderLibraryCaps.keys { map[ext] = "application/octet-stream" }', False),
        ("native/macos/main.swift", 'for ext in translators.folderLibraryCaps.keys {}\nlet m = ["intlib":"application/octet-stream", "kicad_sym":"application/octet-stream"]', True),
        ("native/linux/waffle.py", 'limit = self._translators().folder_library_caps.get(ext)\nALTIUM_TYPES = {".prjpcb", ".schlib", ".pcblib"}', False),
        ("native/linux/waffle.py", 'limit = self._translators().folder_library_caps.get(ext)\nif name.endswith((".atrlib", ".schlib", ".kicad_sym")): return 64 << 20', True),
        ("native/linux/waffle.py", 'limit = self._translators().folder_library_caps.get(ext)\nif name.endswith(".kicad_mod"): return 8 << 20', True),
        ("native/windows/src/Core/LibraryFolders.cs", 'var folderCap = translators.FolderLibraryCap(Policy.Extension(name));', False),
        ("native/windows/src/Core/LibraryFolders.cs", 'var folderCap = translators.FolderLibraryCap(ext);\nif (Ends(".atrlib", ".schlib", ".kicad_sym")) return 64 << 20;', True),
        ("native/windows/src/Core/LibraryFolders.cs", 'var folderCap = translators.FolderLibraryCap(ext);\nif (Ends(".kicad_mod")) return 8 << 20;', True),
        ("native/windows/src/Core/NotebookDrop.cs", 'if (translators.IsFolderLibrary(ext)) return "application/octet-stream";', False),
        ("native/windows/src/Core/NotebookDrop.cs", 'if (translators.IsFolderLibrary(ext)) {}\ncase ".intlib": case ".kicad_sym": return "application/octet-stream";', True),
    ):
        if bool(list(finds("LA12", path, source))) != reject:
            raise SystemExit(f"single-owner LA12 control failed: {path}: {source}")

    step = "app/packages/mcad-dxf/step-export.js"
    model = "function arcProjection(s) { return " + MODEL_VERTICES + "; }"
    kicad = "function trackArc() { A.arcProjection(arc); } function pts() { G().arc3(a, m, b); }"
    cases = (
        (MODEL, model, False),
        (MODEL, model + " function physicalInk() { return " + MODEL_VERTICES + "; }", True),
        (KICAD, kicad, False),
        (KICAD, kicad + " function physicalInk() { return A.arcProjection(arc); }", True),
        (KICAD, kicad.replace("G().arc3(a, m, b)", "readPolygon(a, m, b)"), True),
        (FAB, "function drillMapLayer() { return A.arcProjection(g); }", True),
        (FAB, "function drillMapLayer() { return {arc:g}; } function gerber() { function arcStroke() { C.project(edges, tol); drawArc(g); } }", False),
        (step, "function arcSteps(s, tolerance) { return 16; }", True),
        (step, "const pts = Array.from({length:24}, (_, i) => [r*Math.cos(i*.25), r*Math.sin(i*.25)]);", True),
        (step, "for (let j=0; j<=24; j++) { const t=j*.25; pts.push([Math.cos(t), Math.sin(t)]); }", True),
        ("app/packages/import-export-altium/pcb-import.js", "const {center, start, sweep} = readArc(record); return {kind:'arc', center, start, sweep};", False),
        ("app/packages/import-export-altium/pcb-import.js", "if (legacy) { const w=sweep(start,end), n=Math.max(2,Math.ceil(w/6)); return path(" + ALTIUM_VERTICES + ",l,width); }", False),
        ("app/packages/import-export-altium/pcb-import.js", "return path(" + ALTIUM_VERTICES + ",l,width);", True),
        (step, "const x = r*Math.cos(end), y = r*Math.sin(end); return encodeNativeArc(x, y);", False),
        (step, "for (let i=0; i<parts.length; i++) { const t=parts[i].angle; setFrame(Math.cos(t), Math.sin(t)); }", False),
        (step, "// function arcSteps(s, tolerance) {}\nconst word = 'function arcSteps()';", False),
    )
    for path, source, reject in cases:
        if bool(list(finds("G03", path, source))) != reject:
            raise SystemExit(f"single-owner control failed: {source}")
    print("single-owner controls: rejected restored name and anonymous loop/array samplers; accepted native arcs and import grammar")
    fab = "app/packages/fab-outputs/fab-outputs.js"
    span = "function copperSpan(i) { if (i.single) return [n,n]; return WaffleLayers.copperSpan(i); }"
    builder = "function builder() { function addEntity(i, parent) { const declared = padLayer(parent,i); } }"
    owners = (
        ("G05", CONNECTIVITY, "function builder() { padPlanes(p); }", False),
        ("G05", CONNECTIVITY, "function builder() { padPlanes(p); if (p.padStack && p.stackMode) select(); }", True),
        ("G05", "app/shell/canvas-host/canvas-gpu.js", 'function stacked(p) { return PCB.hasPadRows(p) || p.kind === "via" && p.stackMode && p.stackMode !== "simple"; }', False),
        ("G05", "app/shell/canvas-host/canvas-gpu.js", 'function stacked(p) { return PCB.hasPadRows(p) || p.stackMode && p.stackMode !== "simple" && (p.padStack || p.kind === "via"); }', True),
        ("G05", "app/packages/pcb-autorouter/autorouter.js", "function eachCopper() { function pad(p) { padPlanes(p); } } function other(q) { return q.padStack &&\n q.stackMode; }", True),
        ("G09", "app/packages/dfm-dfa/dfm.js", "function maskCandidates() { M.seedsIn(r, p); }", False),
        ("G09", "app/packages/dfm-dfa/dfm.js", "function maskCandidates() { M.seedsIn(r, p); M.padLand(p); }", True),
        ("G09", "app/packages/dfm-dfa/dfm.js", "function maskCandidates() { M.maskSeeds(p); }", True),
        ("G01", CONNECTIVITY, "function fillPieces(p) { return A.triangulateRing(p,a,true); }", False),
        ("G01", CONNECTIVITY, "function fillPieces(p) { A.triangulateRing(p,a,true); idx.splice(i,1); }", True),
        ("G01", "app/packages/pcb-routing/router.js", "function triangulate(p) { return Waffle.triangulateRing(p); }", True),
        ("G02", fab, "function analyse() { function graphic() { artworkInk(s); } }", False),
        ("G02", fab, "function analyse() { function graphic() { artworkInk(s); pathArc(s); } }", True),
        ("G02", fab, "function analyse() { function graphic() { if(s.fill&&pts.length>=3) plot(s); artworkInk(s); } }", True),
        ("G02", CURVES, "function artworkInk(s) {} function polygonalInk(s) {}", True),
        ("G02", CURVES, "function artworkInk(s) {}", False),
        ("G08", CONNECTIVITY, span + builder + "function backdrill() { return [Math.min(a,b),Math.max(a,b)]; }", False),
        ("G08", CONNECTIVITY, "function layerIndex(name) {} " + span + builder, True),
        ("G08", CONNECTIVITY, span.replace("if (i.single)", "if (!i.fromLayer) return [0,127]; if (i.single)") + builder, True),
    )
    for row, path, source, reject in owners:
        if bool(list(finds(row, path, source))) != reject:
            raise SystemExit(f"single-owner {row} control failed: {source}")
    print("single-owner controls: rejected restored polygonal ink and span decisions; accepted exact arc and backdrill policies")
    git_owner = ("function openComparison(open) { return open(WaffleDiffView); }"
                 "function reviewChanges() { return openComparison(viewer => viewer.sinceSave()); }")
    ui = (
        ("SUI01", "app/shell/prefs-theme-i18n/theme-picker.js", 'function openDialog() { return el("dialog", "thp-dialog"); }', True),
        ("SUI01", "app/shell/prefs-theme-i18n/theme-picker.js", 'attach("theme-gallery", () => Pref.show("appearance"));', False),
        ("SUI02", "app/shell/commands-keymap/editor-key-dialogs.js", 'function help() { return container("keys-dialog"); }', True),
        ("SUI02", "app/shell/workbench/editor.js", 'case "cheatsheet": return WaffleEditorKeys.help(doc.kind);', True),
        ("SUI02", "app/shell/workbench/editor.js", 'registerAction("cheatsheet", () => ShortcutReference.open());', False),
        ("SUI02", "app/index.html", '<button data-action = "cheatsheet">Keyboard Cheat Sheet</button>', True),
        ("SUI02", "app/index.html", '<!-- deleted data-action="cheatsheet" --><button data-action="shortcuts">Keyboard Shortcuts</button>', False),
        ("SUI03", "app/shell/prefs-theme-i18n/prefs.js", 'if (key === "pcb.violationDetails") return "click";', True),
        ("SUI03", "app/shell/prefs-theme-i18n/prefs.js", 'if (!(key in DEFAULTS)) return v; // keeps legacy pcb.violationDetails too', False),
        ("SUI05", FILE_HISTORY, 'function open(h) { make("dialog", "fh-dialog"); }', True),
        ("SUI05", "app/packages/history-diff-merge/blame.js", 'function run() { G.WaffleFileHistory?.["open"](host); }', True),
        ("SUI05", "app/lazy.js", 'register("history", spec, ["project-history", "file-history", "object-history"]);', False),
        ("SUI05", FILE_HISTORY, 'return {mount}; // .fh-dialog retired', False),
        ("SUI05", HISTORY_PANEL, 'return G.WaffleBlame?.showHistory(host, target);', True),
        ("SUI05", HISTORY_PANEL, 'return G.WaffleBlame.inspector(box, host, target);', False),
        ("SUI07", "app/shell/commands-keymap/editor-command-host.js", 'L.need("WaffleMotionInspector").then(M => M.open());', True),
        ("SUI07", "app/lazy.js", 'register("WaffleMotionDiagnostics", spec);', False),
        ("SUI07", MOTION_INSPECTOR + "/waffle-extension.json", '{"main":"main.js","enabledByDefault":false}', False),
        ("SUI07", MOTION_INSPECTOR + "/waffle-extension.json", '{"main":"main.js","enabledByDefault":true}', True),
        ("F03", HISTORY_PANEL, 'function paintLegacy() {}', True),
        ("F03", HISTORY_PANEL, 'function paint() { if (!visual) return paintLegacy(); }', True),
        ("F03", HISTORY_PANEL, 'function update() { if (Labs.butterEnabled("visualHistory")) return; }', True),
        ("F03", HISTORY_PANEL, 'Prefs.on("butter.clipHistory", paint); view.update(states());', False),
        ("SUI05", HISTORY_PANEL, 'view = G.WaffleFileHistory.mount(box, host);', False),
        ("D04", "app/packages/drc/drc.js", 'function openDialog() { return getDialog("drc-panel"); }', True),
        ("D04", "app/packages/drc/drc-view.js", 'if (unavailable) return G.WaffleDRC?.openDialog(ctx);', True),
        ("D04", "app/packages/drc/rules-editor.css", ".rules-editor, .drc-panel {inset:0}", True),
        ("D04", "app/packages/drc/drc.js", 'function open(ctx) { return G.WaffleDRCView.run(ctx); }', False),
        ("D04", "app/packages/drc/rules-editor.css", ".rules-editor .drc-list {gap:var(--s-2)}", False),
        ("SUI04", "app/packages/review/review.css", ".rd-bar {position:absolute}", True),
        ("SUI04", MCAD_PANEL, 'const V = G.WaffleDiffView; function review() { return V.start?.(b,a); }', True),
        ("SUI04", MCAD_PANEL, 'const V = G.WaffleDiffView; function review() { return V?.["start"](b,a); }', True),
        ("SUI04", HISTORY_PANEL, 'function compare(a,b) { return G.WaffleGit.compare(a,b); } function reviewRestore(e) { return G.WaffleGit.compare(e); } function confirmRestore() { G.WaffleDiffView.close(); }', False),
        ("SUI04", GIT_PICKER, 'async function compare(b, a, o = {}) { const V = await L.need("WaffleDiffView"); return V.start(b,a,o); }' + git_owner, True),
        ("SUI04", GIT_PICKER, 'function compare(b, a) { return openComparison(viewer => viewer.start(b,a)); } function unrelated() { return WaffleDiffView.start(a,b); }' + git_owner, False),
        ("SUI04", GIT_PICKER, 'function compare(b, a) { if (other) return V.start(b,a); return openComparison(viewer => viewer.start(b,a)); }' + git_owner, True),
    )
    for row, path, source, reject in ui:
        if bool(list(finds(row, path, source))) != reject:
            raise SystemExit(f"single-owner {row} control failed: {source}")
    print("single-owner controls: rejected retired history surfaces and comparison bypasses, preserved compatibility routes")

    behavior = (
        ("LA04", "app/packages/tables/table-editor.js", "const span=V.projectedCell(state,visibleRows,r,c,touched);",
         "const m=T.merged(state,row.id,col.id);"),
        ("LA04", "app/packages/tables/table-visual.js",
         "function projectedCell(s,rows,r,c){return T.merged(s,rows[r].id,s.columns[c].id);} function draw(){return projectedCell(s,rows,r,c);}",
         "const merge=T.merged(s,shown.rows[r].id,s.columns[c].id);"),
        ("CQ01", KEYMAP, "return {sharedGroups:G};", "const place = DEFAULTS.slice(0, 25);"),
        ("CQ02", "app/shell/workbench/context-menu.js", "WaffleKeymap.documentFitEntry()",
         '["Fit document", "fit-document"]'),
        ("CQ02", "native/macos/main.swift", 'webView.evaluateJavaScript("window.WaffleKeymap.documentFitRegistration()")',
         'command(view, "Fit document", "0", "fit")'),
        ("ED04", "app/shell/workbench/edit-selection.js", "for (const v of owned) A.moveItem(v.item,dx,dy,v);",
         "for (const v of owned) { if (v.points) v.item.points = v.points.map(move); else v.item.x = v.x + dx; }"),
        *((("ED05", EDITOR, ANNOUNCER, raw) for raw in ('function restoreProjectEntry(e){G.WaffleExtensions?.notify("documentChanged");}',
                                                          "function showProject(p){navEmit('change',{});}", "function undo(){notify ?. ( `documentChanged` );}"))),
        *((("ED07", "app/shell/palette-search/palette.js", LISTENERS, raw) for raw in ("h.on('change', d => { if (d?.shown) return; index(); });",
                                                                                      "h.on?.(`change`, note); function note(d) { if (!d.shown) index(); }",
                                                                                      'for (const t of ["change", "document"]) h.on?.(t, d => { if (d?.shown) return; index(); });',
                                                                                      "h.on('change', ({shown}) => { if (!shown) index(); });"))),
        ("CQ04", "app/packages/pcb-editing/pcb-edit.js", "return projectSimilar(doc, defs, item, fields);",
         "function propValue(doc, defs, i, key) { return read(i, key); }"),
        ("CQ04", "app/packages/pcb-editing/pcb-edit.js", "return projectSimilar(doc, defs, item, fields);",
         'function padDrill(item) { add("drill", "Drill", item.drill || 0); }'),
        ("PF01", "app/packages/release/output-jobs.js", "const preparation = F.createPreparation(); return preparation.board(ctx.project,ctx.board,options);",
         "function localModel(ctx) { return F.analyse(ctx.project,ctx.board,options); }"),
        ("XF01", step, "const parseBody = src => reader.readWriter(src, limits, true);",
         r"function findRecords(text) { return text.search(/\bDATA\s*;/); }"),
        ("XF03", "app/packages/fab-outputs/ipc2581.js", 'return xml.parse(String(text), {profile:"ipc"});',
         'function nextTag(text, i) { return text.indexOf("<", i); }'),
        ("BR01", COPPER_SOLVER, "function WaffleSolverServe(scope) { scope.onmessage = receive; } serve: WaffleSolverServe(",
         "function runLocally(worker) { worker.onmessage = receive; }"),
        ("BR01", "app/packages/thermal/thermal.js", 'const res = yield* WaffleCopperSolver.step("thermal.solve", iterJob);',
         "function useLocalWorker(active) { active.onerror = fail; }"),
        ("BR01", "app/packages/thermal/thermal-worker.js", 'WaffleSolverServe(self, {"pdn.solve": WafflePDNCore(raster), "thermal.solve": WaffleThermalCore(raster)});',
         "function WaffleThermalServe(scope) { scope.onmessage = receive; }"),
        ("MH04", "app/packages/drc/drc-markers.js", 'P.hoverStatus("drc", busy(host) ? null : statusText(item, "mm"));',
         'function writeStatus(text) { document.querySelector(".status-drc-hover").textContent = text; }'),
        ("ES04", "app/packages/insights/insights.js", "const S = E.of(doc, st.cursor, env); for (const n of G.WaffleEditSummary.netsOf(i)) add(n);",
         "const netsOf = i => i.kind === \"part\" ? Object.values(i.pinNets) : [i.net];"),
        ("ES04", "app/packages/insights/insights.js", "const S = G.WaffleEditSummary.of(doc, st.cursor, env);",
         "const rulesSig = JSON.stringify(G.WaffleRules.stored(doc, project));"),
        ("ES04", "app/packages/insights/insights-pcb.js", "R({id: \"diffPair\", alsoNets: pairAlsoNets});",
         "R({id: \"returnPlane\", remember: (i, defs) => returnRole(i, defs)});"),
        ("ES04", "app/packages/drc/drc-fixes.js", "const S = globalThis.WaffleEditSummary; index(i.id, i, S.netsOf(i), S.box(\"copper\", i, doc, defs));",
         "function boxOf(doc, defs, i) { return union(i.points); }"),
        ("ES04", "app/packages/query/design-query-index.js", "const E=G.WaffleEditSummary; for (const [id,edit] of S.objects) remove(cache,id);",
         "cache.netsByOwner.set(owner,names);"),
        ("ES04", "app/kernel/model/signals.js", "S = G.WaffleEditSummary.of(board, prev.cursor, env);",
         "ch = G.WaffleJournal.changed(board, prev.seq);"),
        *(("ED08", "app/packages/pcb-placement/arrange.js", "WaffleBoardEdit.place(doc, o.project, moves, D); if (item.x === x) n++;", raw)
          for raw in ("item.x = m.to[0];", "item.x += dx;", "Object.assign(item, change);", "A().moveItem(item, dx, dy);")),
    )
    for row, path, delegate, restored in behavior:
        if list(finds(row, path, delegate)) or not list(finds(row, path, delegate + "\n" + restored)):
            raise SystemExit(f"single-owner {row} behavior control failed: {path}")
    paths = ANNOUNCER + ' function restoreProjectEntry(e){navEmit("replace");announceChange(SHOWN);} function undo(){if(!saved)announceChange(SHOWN);}'
    shown = ' function showProject(p){navEmit("replace");if(clean)announceChange(SHOWN);else change();}'
    unannounced = shown.replace("announceChange(SHOWN)", "refresh()")
    if list(finds("ED06", EDITOR, paths + shown)) or not all(list(finds(row, EDITOR, text)) for row, text in (
            ("ED06", paths + unannounced), ("ED06", paths + unannounced.replace("refresh()", "UNDO.unchanged()")),
            ("ED05", "function applyChange(o){navEmit('change',o);}"), ("ED05", ANNOUNCER + ANNOUNCER))):
        raise SystemExit("single-owner ED05/ED06 project switch control failed")
    preview = "function previewAsync() { const {set} = settled(p, o); return opts.make(set); }"
    package = "function releaseAsync() { const {set} = settled(p, o); return opts.pack(set); }"
    restored = preview.replace("return", "J().settle?.(p, set, o); return")
    if list(finds("PF02", RELEASE, preview + package)) or not list(finds("PF02", RELEASE, restored + package)):
        raise SystemExit("single-owner PF02 release lifecycle control failed")
    save = "function saveOne(lib, def, project) { const ref = def.libraryRef; return Lib().portableDefinition(project, def); }"
    path = "app/packages/library/library-sources.js"
    restored = save.replace("const ref", "const old = Store().inflate(project, def); const ref")
    if list(finds("LA03", path, save)) or not list(finds("LA03", path, restored)):
        raise SystemExit("single-owner LA03 folder projection control failed")
    placed = "app/packages/pcb-routing/route-suggest.js"
    owned = ("const fp = Waffle.placedFootprint(defs, it, doc);\n"
             "const def = A.readDefinition(defs, i.def, doc, i); if (!def?.footprint) continue;\n"
             "const fp = A.resolveFootprint(def, i); const names = def.footprintName;")
    for leak in ("const fp = defs.get(it.def)?.footprint;", "for (const p of defOf(defs, i.def)?.footprint?.pads || []) add(p);",
                 "const def = defs.get(i.def), fp = def?.footprint;", "const d = defs?.get?.(p.def);\nif (!d) continue;\nconst pads = d.footprint.pads;",
                 "const fp = Waffle.resolveFootprint(defs.get(i.def), i);", "const d = defs.get(p.def);\nconst fp = A.resolveFootprint(d, p);",
                 "const d = defOf(it.def);\nconst pads = d.footprint.pads;", "const pads = defs[it.def]?.footprint?.pads;",
                 "const pads = A.resolveFootprint(libDef(env, i.def), i)?.pads;",
                 "const partFp = (def, item) => Waffle.resolveFootprint(def, item);",
                 "function fpOf(def, part) { return A().resolveFootprint(def, part) || def.footprint; }"):
        if list(placed_footprint_findings(placed, owned)) or not list(placed_footprint_findings(placed, owned + "\n" + leak)):
            raise SystemExit("single-owner placed footprint control failed: " + leak)
    stackup = "app/packages/pcb-stackup/stackup.js"
    if list(placed_footprint_findings(stackup, "const def = defs?.get?.(p.def);\nif (def?.footprint && !seen.has(def)) {seen.add(def); out.push(def);}")):
        raise SystemExit("single-owner placed footprint control failed: definition editor")
    asked = 'const doc = Waffle.findDocument(p, a.document_id, "pcb"); const used = new Set(p.documents.map(d => d.name)); for (const d of docs) print(d.name);'
    for copy in ("p.documents.find(d => d.id === ref || d.name === ref);", "(p.documents || []).find(d =>\n  d.kind === kind && (d.name ?? \"\").toLowerCase() === low\n);",
                 'p.documents.filter(d => d.kind === "pcb").find(function (d) { return same(d.name, ref); });', "host.documents().some(x => refs.includes(x.name));",
                 "p.documents.find(({id, name: n}) => id === ref || n === ref);", "docs.findIndex((d, i) => [d.id, d.name].includes(ref));",
                 'const all = project.documents.filter(d => d.kind === "schematic");\nuse(all); scope.map(x => all.find(d => d.id === x) || all.find(d => up(d.name) === up(x)));',
                 "p.documents.map(d => d.name).indexOf(ref);", "for (const d of project.documents) { if (d.name !== ref) continue; use(d); }",
                 "for (const {id, name} of docs) if (lower(name) === key) return id;", "const byName = new Map(docsOf(p).map(d => [d.name, d]));",
                 "for (const d of docs) byName[d.name] = d;"):
        if list(document_name_findings(EDITOR, asked)) or not list(document_name_findings(EDITOR, asked + "\n" + copy)):
            raise SystemExit("single-owner document name control failed: " + copy)
    keys = "app/shell/workbench/start-page.js"
    asked = "const n = keymap.nodeFor(keymap.table().root, e, s, true); if (keymap.eventKey(e) < 0) return;"
    for copy in ("const n = root.get(key * 16 + keymap.eventMask(e, key));", "const chord = keymap.eventKey(e) << 4 | mods;"):
        if list(key_reader_findings(keys, asked)) or not list(key_reader_findings(keys, asked + "\n" + copy)):
            raise SystemExit("single-owner key reader control failed: " + copy)
    split = 'const words = text.split(" "), key = WaffleKeymap.checkKey(text, when).key; WaffleKeymap.compileWhen(when)(state, true);'
    for copy in ("const parts = String(text).toLowerCase().split('+').map(s => s.trim());", 'return String(expr).split("&&").every(term => ctx[term]);',
                 r"if (!alt && !shift && /^[sozyxcvadmwgl\\]$/.test(key)) return null;", r"const reservedKey = /^(?:(?:Ctrl|Cmd|Mod)\+)+[SOZYXCVADMWGL]$/;"):
        if list(key_text_findings(keys, split)) or not list(key_text_findings(keys, split + "\n" + copy)):
            raise SystemExit("single-owner key text control failed: " + copy)
    listens = """addEventListener("keydown", e => { if (e.key === "Escape") close(); }); field.addEventListener("keydown", e => { if (e.key === "a") add(); });"""
    for copy in ("""document.addEventListener("keydown", e => { if (e.key === "Delete") remove(); }, true);""", """window.addEventListener("keydown", onKey, true); function onKey(e) { switch (e.key) { case "r": turn(); } }""",
                 """H.canvas().addEventListener("keydown", e => { if (["w", "a"].includes(e.key)) go(); });""", """for (const type of ["keydown", "keyup"]) addEventListener(type, e => { if (e.code === "Space") hold(e.type); });""",
                 """canvas.onkeydown = e => { if (/^[wasd]$/.test(e.key)) go(); };""", "let spaceHeld = false;"):
        if list(key_listener_findings(EDITOR, listens)) or not list(key_listener_findings(EDITOR, listens + "\n" + copy)):
            raise SystemExit("single-owner key listener control failed: " + copy)
    asks = """document.addEventListener("pointerdown", e => { const v = paneOf(e.target) && at(e); C.press(host, e, v && (() => open(v))); }, true); window.addEventListener("pointerdown", e => { if (!card.contains(e.target)) close(); });"""
    for copy in ("""document.addEventListener("pointerdown", e => { if (e.target.tagName === "CANVAS") open(e); }, true);""", """window.addEventListener("pointerdown", onDown, true); const onDown = e => { if (e.target === H.canvas()) open(e); };""",
                 """document.addEventListener("pointerdown", e => { if (e.target.tagName !== "CANVAS" || host.panHeld()) return; open(e); }, true);"""):
        if list(press_listener_findings(EDITOR, asks)) or not list(press_listener_findings(EDITOR, asks + "\n" + copy)):
            raise SystemExit("single-owner press listener control failed: " + copy)
    composes = """field.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) commit(); });"""
    if not list(composition_findings(composes)) or list(composition_findings(composes.replace("keydown", "input"))):
        raise SystemExit("single-owner composition control failed")
    if not list(key_listener_findings("app/shell/workbench/dock.js", listens)):
        raise SystemExit("single-owner key listener control failed: a list entry with nothing behind it")
    kit = {
        "KIT01": ("if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) odd = !odd;", "if (K.crosses(x, y, ax, ay, bx, by)) odd = !odd;"),
        "KIT02": ("while (parent[i] !== i) i = parent[i] = parent[parent[i]];", "const r = sets.find(i);"),
        "KIT01 <=": ("if ((a[1] <= y) !== (b[1] <= y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) odd = !odd;", "if (K.inRingAt(x, y, ring)) odd = !odd;"),
        "KIT04": ("h = Math.imul(h ^ c, 16777619);", "h = K.fnv1a(s, h);"),
        "KIT04 hex": ("h = Math.imul(h ^ c, 0x1000193);", "h = K.fnv1a(s, h);"),
        "KIT04 case": ("let h = 0x811C9DC5;", "let h = K.fnv1a(s);"),
        "KIT05": ("c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;", "const crc = WaffleZip.crc32(bytes);"),
        "KIT06": ("const key = (x + OFF) * SPAN + (y + OFF);", "grid.insert(id, x0, y0, x1, y1);"),
        "KIT07": ("const t = l ? Math.max(0, Math.min(1, (x * dx + y * dy) / l)) : 0;", "const d = K.pointSegmentDistance(p, a, b);"),
        "KIT08": ("const walkable = v => Number.isSafeInteger(Math.floor(v / size));", "const walkable = v => K.safeCell(Math.floor(v / size));"),
        "KIT08 isInteger": ("if (!Number.isInteger( Math.round(t * 1e6))) return;", "const exact = Math.round(t * 1e6); if (Number.isSafeInteger(exact) && exact / 1e6 === t) return exact;"),
        "KIT07 min": ("const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));", "const t = Math.max(0, Math.min(1, u));"),
    }
    for row, (copy, delegate) in kit.items():
        pattern = KIT_FAMILIES[row.split()[0]][2]
        if not pattern.search(copy) or pattern.search(delegate):
            raise SystemExit(f"single-owner {row} kit family control failed")
    print("single-owner controls: retained format policies, solver transfers and hover formatting; rejected local readers and lifecycle copies")



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT, help="check a different worktree")
    parser.add_argument("--row", choices=ROWS, action="append", help="check a retirement before CI enforces it")
    parser.add_argument("--path", action="append", help="restrict selected rows to these repo-relative paths")
    parser.add_argument("--self-test", action="store_true", help="run only the positive and failing controls")
    args = parser.parse_args()
    controls()
    if args.self_test:
        return
    selected = {row: tuple(ROWS[row]) for row in args.row} if args.row else ENFORCED
    paths = {path for paths in selected.values() for path in paths}
    if args.path and not set(args.path) <= paths:
        parser.error("every --path must belong to a selected retirement")
    failed = False
    for row, entries in selected.items():
        for path in entries:
            if path not in ROWS[row]:
                parser.error(f"unknown enforcement path {path} for {row}")
            if args.path and path not in args.path:
                continue
            file = args.root / path
            if path in REMOVED.get(row, ()):
                if file.exists() or file.is_symlink():
                    print(f"{path}: {row}: restored retired implementation file")
                    failed = True
                continue
            if not file.is_file():
                print(f"{path}: {row}: cannot check missing source")
                failed = True
                continue
            source = file.read_text(encoding="utf-8")
            for index, reason in finds(row, path, source):
                print(f"{path}:{source.count(chr(10), 0, index) + 1}: {row}: {reason}")
                failed = True
    if not args.row and not args.path:
        failed = repository_scan(args.root) or failed
    if not args.row:
        for finding in kit_findings(args.root):
            print(finding)
            failed = True
    if failed:
        raise SystemExit(1)
    pending = [(row, len(set(paths) - set(ENFORCED.get(row, ())))) for row, paths in ROWS.items()]
    pending = [f"{count} {row} paths" for row, count in pending if count]
    print(f"single-owner: checked {', '.join(selected)}" + (", " + ", ".join(KIT_FAMILIES) if not args.row else "") + ("; pending " + ", ".join(pending) if pending else ""))


if __name__ == "__main__":
    main()
