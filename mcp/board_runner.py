"""Run the editor's JavaScript headlessly with system JavaScriptCore or Node.

Board tools share a long-lived engine. App modules load lazily in dependency
order, and optional modules can be absent from a build. Scripts and translation
run in disposable workers.
"""
import binascii
import ctypes as c
import ctypes.util
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
APP = HERE.parent / "app"
SI_PACKAGE = APP / "extensions" / "packages" / "waffle.si.js"
SI_SUPPORT = ("api", "stackup", "impedance", "field-solver", "via-stubs")


NODE_OWN = ("headless", "kernel-host", "fixed-journal")  # what headless.js loads itself when it is Node's main script


def _app(name, *deps, optional=False):
    return (APP / (name + ".js"), ("headless",) + deps, optional)


class ModuleTable(dict):
    """The engine module table: name -> (file, dependencies, optional). Each name is registered once, by any route
    (item assignment, update, |=): a second entry raises instead of replacing the first or being dropped (#218, #239)."""

    def __setitem__(self, name, entry):
        if name in self:
            raise KeyError(f"Engine module {name!r} is registered twice.")
        super().__setitem__(name, entry)

    def update(self, *tables, **entries):
        for table in (*tables, entries):
            for name, entry in dict(table).items():
                self[name] = entry

    def __ior__(self, table):
        self.update(table)
        return self

    def setdefault(self, name, entry):
        raise TypeError(f"Register engine module {name!r} with MODULES[name] = entry; setdefault would hide a second entry.")


API_CALLS = {name + "-calls": "packages/" + path for name, path in {
    "drc": "drc/drc-calls", "erc": "erc/erc-calls", "bom": "bom/bom-calls", "annotate": "annotate/annotate-calls",
    "connectivity": "connectivity/connectivity-calls", "output": "fab-outputs/output-calls", "length": "pcb-routing/length-calls",
    "stackup": "pcb-stackup/stackup-calls", "pour": "pcb-pours/pour-calls", "autorouter": "pcb-autorouter/autorouter-calls",
    "plan": "pcb-placement/plan-calls", "channel": "si/channel-calls",
    "slides": "slides-views/slides-calls", "field-solver": "impedance/field-solver-calls"}.items()}
MODULES = ModuleTable({
    "kernel-host": (APP / "kernel/trace/kernel-host.js", (), False),
    "fixed-journal": (APP / "kernel/journal/fixed-journal.js", ("kernel-host",), False),  # first: headless.js puts its own in front of the kernel's caches
    "journal-diff": (APP / "kernel/journal/journal-diff.js", (), False),
    "journal": (APP / "kernel/journal/journal.js", ("kernel-host", "fixed-journal", "journal-diff"), False),
    "headless": (HERE / "headless.js", ("kernel-host", "fixed-journal"), False),
    "diagnostic-failures": _app("shell/problems-diagnostics/diagnostics", "kernel-host"),
    "diagnostics": _app("shell/problems-diagnostics/performance-diagnostics", "kernel-host", "diagnostic-failures", "trace"),
    "agent-brief": _app("packages/ai-assistant/agent-brief"),
    "motion": _app("shell/workbench/editor-motion"),
    "proposal": (APP / "kernel/transactions/proposal.js", ("revision-store", "layers"), False),
    "format-2-codec": _app("kernel/format2/format-2-codec", "source-file"),
    "format-2-units": _app("kernel/format2/format-2-units", "base64", "geometry"),
    "format-2-values": _app("kernel/format2/format-2-values", "format-2-units"),
    "design-query-record": _app("kernel/records/design-query-record", "layers"),
    "link-record": _app("kernel/records/link-record", "uuid-v7"),
    "datasheet-record": _app("kernel/records/datasheet-record"),
    "links": _app("packages/slides-views/links", "link-record", "model", "hierarchy", "datasheet-record", "design-query-record", "calculation-records"),
    "format-2-upgrades": _app("kernel/format2/format-2-upgrades", "format-2-codec"),
    "revision-store": _app("kernel/model/revision-store", "model", "sha256", "format-2-model", "format-2-upgrades"),  # proposals judge revision edits with it
    "project-session": _app("kernel/runtime/project-session", "kernel-host", "uuid-v7", "revision-record"),
    "revision-record": _app("kernel/records/revision-record"),
    "order-keys": _app("shared/encoding-crypto/order-keys"),
    "format-2-quantize": _app("kernel/format2/format-2-quantize", "format-2-codec", "format-2-values", "copper"),
    "format-2-model": _app("kernel/format2/format-2-model", "board-shape-core", "table-format", "order-keys", "layers", "revision-record", "base64", "uuid-v7", "copper", "format-2-codec", "format-2-values", "format-2-quantize", "notebook-image-format", "design-query-record", "link-record", "datasheet-record"),
    "format-2-git": _app("packages/history-diff-merge/format-2-git", "format-2-model"),
    "saved-views": _app("packages/slides-views/saved-views", "format-2-model"),
    "slides": _app("packages/slides-views/slides", "saved-views", "sch-objects"),
    "canvas-input": _app("shell/canvas-host/canvas-input"),
    "base64": _app("shared/encoding-crypto/base64"),
    "import-sidecars": _app("kernel/format2/import-sidecars", "kernel-host", "source-file", "format-2-units"),
    "format-2-closure": _app("kernel/format2/format-2-closure", "format-2-model", "import-sidecars"),
    "folder-project-mcp": (HERE / "folder-project.js", ("headless", "table-format", "format-2-closure", "format-2-models"), False),
    "collab-crdt": _app("packages/collab-ui/collab-crdt", "order-keys", "geometry", "layers", "copper", "revision-record"),
    "folder-save-mcp": (HERE / "folder-save.js", ("folder-project-mcp", "proposal", "order-keys", "format-2-models", "revision-store"), False),
    # Project templates (open_project create) with every module the built-in templates need; net ties before
    # parts, as the editor loads them, so the parts catalogue a new project starts from has its net tie.
    "templates": _app("packages/editor-tools/templates", "net-ties", "parts", "stackup", "viastack", "rules", "fab-profiles", "impedance",
                      "rigid-flex", "starter-library", "sch-place", "erc"),
    # The format registry and native editor validation are shared with the desktop.
    "uuid-v7": _app("shared/encoding-crypto/uuid-v7"),
    "copper": _app("kernel/geometry/copper"),
    "layers": _app("kernel/model/layers"),
    "sch-semantics": _app("kernel/model/sch-semantics", "kernel-host", "geometry"),
    "model": _app("kernel/model/model", "kernel-host", "uuid-v7", "revision-record", "layers", "copper", "packed-board", "sch-semantics"),
    "packed-board": _app("kernel/model/packed-board"),
    "sch-objects": _app("packages/schematic-authoring/sch-objects", "model", "spatial"),
    "placement": _app("packages/pcb-placement/placement", "model"),
    "layout-transplant": _app("packages/pcb-placement/layout-transplant", "model", "placement", "blocks", "rooms", "pcb-edit", "stackup", "polygon-pour", "impedance", "impedance-plan", "si", "ipc2152", "drc", "drc-waivers", "connectivity", "query"),
    "paste-plan": _app("packages/editor-tools/paste-plan", "placement", "body-models", "notebook", "calculations"),
    "edit-selection": _app("shell/workbench/edit-selection", "sch-objects", "paste-plan"),
    # The one path for a change to a design, with what follows a change; the followers' code loads with a design that has
    # the content (headless.js FOLLOW_MODULES).
    "commit": _app("kernel/transactions/commit", "model", "revision-record", "proposal"),
    "headless-keeper": _app("kernel/transactions/headless-keeper", "kernel-host", "model"),  # how a host with no journal keeps its design
    "generic-definitions": _app("packages/library/generic-definitions", "commit", "layers"),  # hashing and digests generic-parts.js reads
    "sheet-followers": _app("packages/schematic-authoring/sheet-followers", "commit"),
    "board-followers": _app("packages/pcb-editing/board-followers", "commit"),
    "commit-followers": (None, ("generic-definitions", "sheet-followers", "board-followers"), False),
    "teardrops": _app("packages/pcb-editing/teardrops", "model", "rules", "router"),
    "dynamic-symbol": _app("packages/schematic-authoring/dynamic-symbol", "model", "library", "footprint-wizard"),
    "channels": _app("packages/schematic-authoring/channels", "model", "sch-objects", "wire-edit"),
    "notebook-image-format": _app("shared/parsers/notebook-image-format", "mcad-xml"),
    "notebook-images": _app("packages/notebook-authoring/notebook-images", "model", "notebook-image-format"),
    "preferred-values": _app("shared/engineering-constants/preferred-values"),
    "electrical-material": _app("shared/engineering-constants/electrical-material"),
    # As the editor's WaffleCalc (index.html): track width, via current and impedance need these solvers.
    "calculators": _app("packages/calculators/calculators", "preferred-values", "electrical-material", "stackup", "impedance", "ipc2152"),
    "calculation-records": _app("kernel/records/calculation-records", "note-fields"),
    "calculation-display": _app("packages/calculations/calculation-display", "calculation-records", "calculation-core"),
    "calculation-intent": _app("packages/calculations/calculation-intent"),
    "query-fields": _app("packages/query/query-fields", "model", "calculation-core", "note-fields"),
    "design-query-parser": _app("packages/query/design-query-parser", "design-query-record", "calculation-intent"),
    "design-query-geometry": _app("packages/query/design-query-geometry", "spatial", "board-shape", "dfa"),
    "design-query-context": _app("packages/query/design-query-context", "layers", "query-fields", "design-query-geometry"),
    "design-query-index": _app("packages/query/design-query-index", "design-query-context", "edit-summary"),
    "design-query": _app("packages/query/design-query", "design-query-parser", "design-query-index"),
    "query-lint": _app("packages/query/query-lint", "design-query", "query-exchange", "query-fields", "note-fields"),
    "query-builder": _app("packages/query/query-builder", "design-query-parser", "query-fields", optional=True),
    "butter-query-service": _app("packages/query/query-service", "design-query", "query-lint", "format-2-codec", "multichannel"),
    "calculation-helpers": _app("packages/calculations/calculation-helpers", "preferred-values"),
    "calculation-core": _app("packages/calculations/calculation-core", "calculation-intent"),
    "calculation-design": _app("packages/calculations/calculation-design", "model", "calculation-records", "note-fields", "query-fields"),
    "calculation-graph": _app("packages/calculations/calculation-graph", "calculation-core", "calculation-design", "calculation-helpers"),
    "calculation-checks": _app("packages/calculations/calculation-checks", "calculation-graph", "design-query-record"),
    "calculations": _app("packages/calculations/calculations", "calculation-intent", "calculation-checks"),
    "numeric-fields": _app("packages/calculations/numeric-fields", "calculations", "calculators", "design-query", "rules", "viastack", "pcb-edit", "sch-place"),
    # Both name the nets of a sheet, and a signal harness on it joins them (WaffleSchHarness).
    "hierarchy": _app("kernel/model/hierarchy", "model", "sch-objects", "sch-harness", "design-query-record"),
    "sheet-connections": _app("packages/schematic-authoring/sheet-connections", "hierarchy", optional=True),
    "altium-records": _app("shared/parsers/altium-records", "geometry"),
    "kicad-records": _app("shared/parsers/kicad-records", "geometry"),
    "kicad-copper": _app("packages/import-export-kicad/kicad-copper", "geometry", "model", "layers", "resolved-land"),
    "kicad-pcb-fast": _app("packages/import-export-kicad/kicad-pcb-fast", "geometry"),
    "altium-rules": _app("packages/drc/altium-rules", "altium-records"),
    "resolved-land": _app("kernel/geometry/resolved-land", "geometry", "model", "layers"),
    "pcb-appearance": _app("packages/pcb-editing/pcb-appearance", "resolved-land", "geometry-curves", "layers"),
    "geometry": _app("shared/geometry-graphics/geometry"),
    "land-contours": _app("kernel/geometry/land-contours", "geometry", "resolved-land", "geometry-material", "net-ties", "rigid-flex"),  # (the lands of a hole follow its board region)
    # What the edits between two journal positions changed, and the one definition of an object's nets and boxes.
    "edit-summary": _app("kernel/transactions/edit-summary", "kernel-host"),
    "geometry-material": _app("kernel/geometry/geometry-material", "resolved-land", "geometry-curves", "board-shape-core", "polygon-overlay", "spatial"),
    "resolved-geometry": _app("kernel/geometry/resolved-geometry", "resolved-land", "geometry-material", "viastack", "polygon-pour", "mask-openings", "pcb-text", "board-shape", "pcb-draw"),
    "pcb-draw": _app("packages/pcb-editing/pcb-draw", "geometry", "model", "geometry-curves", "land-contours", "pcb-appearance", "spatial"),
    "component-classes": _app("packages/pcb-editing/component-classes", "model"),
    # Net-name intent (app/packages/insights/net-intent.js): the one pair recogniser and rail/ground classifier.
    "net-intent": _app("packages/insights/net-intent"),
    # The rule engine (app/packages/drc/rules.js) and the project rule book it reads (app/kernel/records/project-rules.js, project.rules):
    # every module that needs "rules" gets both.
    "rules-engine": _app("packages/drc/rules", "model", "land-contours", "geometry-curves", "net-intent", "signals", "altium-rules", "pcb-draw", "component-classes", "design-query", "query-exchange"),
    "rules": _app("kernel/records/project-rules", "rules-engine"),
    # A board's Altium source rules as Waffle rules: the Altium import and export.
    "altium-rule-conversion": _app("packages/drc/altium-rule-conversion", "rules", "altium-rules", "query-exchange"),
    # Signals and tags (format 1.4, app/kernel/model/signals.js): validates project.signals and keeps the legacy mirror.
    "signals": _app("kernel/model/signals", "geometry", "model", "net-intent", "edit-summary"),
    "blocks": _app("packages/schematic-authoring/blocks", "placement", "body-models"),
    "body-models": _app("kernel/model/body-models", "model"),
    "net-ties": _app("kernel/model/net-ties", "geometry"),
    # Rust/WebAssembly kernels (app/engine-core.js); connectivity.js falls back to JS without them.
    "engine-core": _app("engine-core", optional=True),
    # Stored pour islands join copper only while WafflePolygonPour is loaded (connectivity.js contactRegions).
    "connectivity": _app("packages/connectivity/connectivity", "model", "pcb-appearance", "net-ties", "engine-core", "polygon-pour"),
    "revision-review": _app("packages/review/revision-review", "model"),
    "board-runner": (HERE / "board-runner.js", ("model", "net-intent", "altium-rules", "rules", "drc-pours", "signals", "blocks", "connectivity", "revision-review", "query"), False),
    "variants": _app("packages/editor-tools/variants", "model", "hierarchy"),  # hierarchy: the sheets of a board (model.js notFittedParts)
    "multichannel": _app("packages/schematic-authoring/multichannel", "model", "sch-objects", "hierarchy", "spatial", optional=True),  # spatial: Copy Room Formats screens copies
    "rooms": _app("packages/pcb-editing/rooms", "model", optional=True),
    "core": (None, ("model", "commit-followers", "headless-keeper", "sch-objects", "hierarchy", "altium-rules", "rules", "signals", "blocks", "proposal", "variants", "multichannel", "rooms"), False),
    "parts": _app("packages/library/parts", "model"),
    "zip": _app("shared/encoding-crypto/zip", "base64"),
    "zipjs-deflate": _app("shared/encoding-crypto/vendor/zipjs-deflate"),
    "format-2-models": _app("kernel/format2/format-2-models", "zipjs-deflate", "source-file", "zip"),
    "pcb-pours": _app("kernel/geometry/pcb-pours", "base64", "geometry"),
    "pcb-net-labels": _app("shell/canvas-host/pcb-net-labels", "pcb-pours"),
    "stackup-materials": _app("packages/pcb-stackup/stackup-materials"),
    "stackup": _app("packages/pcb-stackup/stackup", "model", "stackup-materials"),
    "mask-openings": _app("kernel/geometry/mask-openings", "resolved-land", "rules", "viastack"),
    "pick-and-place": _app("packages/fab-outputs/pick-and-place", "model", "pcb-appearance"),
    "fab-outputs": _app("packages/fab-outputs/fab-outputs", "model", "pcb-appearance", "designator-place", "zip", "polygon-pour", "drc-pours", "board-shape-sources", "resolved-geometry", "pick-and-place", "rigid-flex",
                        "sch-appearance", "fab-profiles"),  # how text is written (pcb-text.js), and a fab profile's placement settings
    # Poured copper against other copper, keep-outs and the board edge (drc-pours.js): outputs verify it before they are made.
    "drc-pours": _app("packages/drc/drc-pours", "rules", "model", "spatial", "board-shape-core", "signals", "net-ties", "pcb-pours", "stackup", "viastack", "rooms",
                      "component-classes", "pcb-draw", "pcb-text", "sch-appearance"),
    "part-choices": _app("packages/bom/part-choices", "model"),
    "query-filter": _app("packages/query/query-filter", "query"),
    "bom": _app("packages/bom/bom", "part-choices", "hierarchy", "zip", "query-filter"),
    "bom-optimiser": _app("packages/bom/bom-optimiser", "bom", optional=True),
    "component-match": _app("packages/library/component-match"),
    "eco": _app("packages/eco-netlist/eco", "model", "hierarchy", "component-match", "board-edit"),
    "eco-parts": _app("packages/eco-netlist/eco-parts"),  # update_board of a few parts
    # Design authoring (place_part, add_wire, ...) and ECO v2 (update_board).
    "board-edit": _app("kernel/model/board-edit", "model", "geometry", "pcb-appearance", "stackup", "pcb-draw"),
    "pcb-edit": _app("packages/pcb-editing/pcb-edit", "model", "pcb-appearance", "wire-edit", "board-edit", optional=True),
    "wire-edit": _app("packages/schematic-authoring/wire-edit", "model", "sch-objects"),
    "auto-wire": _app("packages/schematic-authoring/auto-wire", "model", "sch-objects", optional=True),
    "sch-harness": _app("packages/schematic-authoring/sch-harness", "model", "sch-objects"),
    "sch-place": _app("packages/schematic-authoring/sch-place", "edit-selection", "auto-wire", "wire-edit", "sch-harness", "hierarchy", optional=True),
    "sch-author": _app("packages/schematic-authoring/sch-author", "model", "sch-objects", "wire-edit", "parts", "eco", "pcb-edit"),
    "annotate": _app("packages/annotate/annotate", "model", "eco", "mentions-parse"),
    "erc": _app("packages/erc/erc", "model", "messages", "hierarchy", "net-ties", "rules"),  # settings: the project rule book
    "rule-scope-demand": _app("kernel/records/rule-scope-demand"),
    "polygon-overlay": _app("shared/geometry-graphics/polygon-overlay"),
    "polygon-pour": _app("packages/pcb-pours/polygon-pour", "project-session", "rule-scope-demand", "geometry", "polygon-overlay", "model", "pcb-appearance", "pcb-text", "sch-appearance", "pcb-pours", "board-shape", "stackup", "rigid-flex", "rules", "engine-core", "rooms", "dfa", "viastack"),
    "pour-manager": _app("packages/pcb-pours/pour-manager", "polygon-pour", "pcb-edit"),
    "kicad-footprint": _app("packages/import-export-kicad/kicad-footprint", "part-body", "kicad-records", "model", "net-ties", "pcb-appearance", "pcb-text", "pcb-draw", "board-shape", "mask-openings"),
    "kicad-export": _app("packages/import-export-kicad/kicad-export", "multichannel", "kicad-records", "kicad-copper", "kicad-footprint", "model", "stackup", "flex-transfer", "rigid-flex", "viastack", "mask-openings", "pcb-draw", "design-query-parser", "rules", "pcb-pours", "polygon-pour", "pcb-appearance",
                        "pcb-text", "designator-place", "board-shape", "zip"),
    "kicad-library-export": _app("packages/import-export-kicad/kicad-library-export", "kicad-records", "kicad-footprint", "model", "pcb-appearance", "sch-appearance", "sch-curves", "board-shape", "zip"),
    "frame-conversion": _app("packages/translator-worker/frame-conversion", "hierarchy", "sch-objects", "sch-appearance", "multichannel", "erc"),
    "schematic-output": _app("packages/fab-outputs/schematic-output", "sch-appearance", "sch-curves", "sch-objects", "canvas"),
    "altium-library-export": _app("packages/import-export-altium/altium-library-export", "model", "part-body", "altium-records", "cfb", "zip", "zipjs-deflate", "base64", "sch-curves", "board-shape", "library-store"),
    "altium-export": _app("packages/import-export-altium/altium-export", "multichannel", "altium-records", "altium-ids", "altium-library-export", "net-case", "schematic-output", "sch-curves", "hierarchy", "model", "stackup", "flex-transfer", "rigid-flex", "board-shape", "pcb-draw", "designator-place", "rules", "altium-rule-conversion", "rooms", "component-classes", "zip", "sch-objects"),
    "geometry-curves": _app("kernel/geometry/resolved-geometry-curves", "polygon-overlay"),
    "board-shape-core": _app("kernel/geometry/board-shape-core", "geometry", "model", "geometry-curves"),
    "board-shape": _app("packages/pcb-editing/board-shape", "board-shape-core", optional=True),
    "board-shape-editing": _app("packages/pcb-editing/board-shape-editing", "board-shape", optional=True),
    "board-shape-sources": _app("packages/translator-worker/board-shape-sources", "board-shape", "spatial"),
    "flex-transfer": _app("packages/pcb-stackup/flex-transfer", "model", "stackup"),  # rigid-flex wording and drawing for other tools' files
    "rigid-flex": _app("packages/pcb-stackup/rigid-flex", "geometry", "land-contours", "stackup", optional=True),
    "region-limits": _app("packages/pcb-routing/region-limits", "geometry", "land-contours", "stackup", "rules", "rigid-flex", optional=True),
    "step-triangulation": _app("packages/mcad-dxf/step-triangulation", optional=True),
    "step-curves": _app("packages/mcad-dxf/step-curves", optional=True),
    "step-import": _app("packages/mcad-dxf/step-import", "step-triangulation", "step-curves", optional=True),
    "step-solids": _app("packages/mcad-dxf/step-solids"),
    "part-models": _app("packages/mcad-dxf/part-models", "part-body", "zip", "rules"),
    "part-body": _app("packages/mcad-dxf/part-body", "model", "net-ties", "geometry", "zip"),
    "step-export": _app("packages/mcad-dxf/step-export", "part-body", "zip", "step-import", "step-solids", "model", "stackup", "board-shape-sources", "rigid-flex", "fab-outputs", "flex-fold", "variants"),
    "kicad-schematic": _app("packages/import-export-kicad/kicad-schematic", "kicad-records", "sexpr", "schematic-output", "kicad-export", "kicad-library-export", "sch-objects"),
    "spatial": _app("kernel/model/spatial", "geometry"),
    "sch-appearance": _app("packages/schematic-authoring/sch-appearance", "model"),
    "sch-curves": _app("packages/schematic-authoring/sch-curves", "model"),
    "canvas": _app("shell/canvas-host/canvas", "model", "pcb-appearance", "pcb-text", "designator-place", "pcb-pours", "spatial", "connectivity",
                   "sch-appearance", "stackup"),
    "svg-canvas": (HERE / "svg-canvas.js", ("headless",), False),
    "raster-canvas": (HERE / "raster-canvas.js", ("headless", "stroke-font", "base64"), False),
    "vectorize": _app("shared/geometry-graphics/vectorize", "geometry"),
    "pcb-text-rich": _app("packages/pcb-editing/pcb-text-rich", "vectorize"),
    "stroke-font": _app("shared/geometry-graphics/stroke-font"),
    "pcb-text": _app("packages/pcb-editing/pcb-text", "pcb-appearance", "packed-board", "stroke-font", "pcb-text-rich"),
    "designator-place": _app("packages/pcb-placement/designator-place", "model", "pcb-text"),
    "path-record": _app("shared/geometry-graphics/path-record"),
    "pdf": _app("shared/pdf-fonts/pdf", "geometry", "path-record", "stroke-font"),
    "notebook-output": _app("packages/fab-outputs/notebook-output", "model"),
    "stix-math-data": _app("shared/pdf-fonts/vendor/stix-two-math"),
    "truetype": _app("shared/pdf-fonts/truetype"),
    "math-font": _app("packages/notebook-authoring/math-font", "base64", "truetype", "stix-math-data"),
    "math-tex": _app("packages/notebook-authoring/math-tex"),
    "math-pdf": _app("packages/notebook-authoring/math-pdf"),
    "math": _app("packages/notebook-authoring/math", "math-font", "math-tex", "math-pdf"),
    "note-fields": _app("kernel/records/note-fields", "model", "hierarchy"),
    "notebook": _app("kernel/records/notebook", "note-fields", "link-record"),
    "notebook-font-data": _app("packages/notebook-authoring/notebook-fonts/faces"),
    "notebook-fonts": _app("packages/notebook-authoring/notebook-fonts", "base64", "notebook-font-data"),
    "rich-text-view": _app("packages/notebook-authoring/rich-text-view", "note-fields", "notebook-fonts"),
    "rich-text": _app("packages/notebook-authoring/rich-text", "notebook", "rich-text-view"),
    "widget-fallback": _app("kernel/records/widget-fallback"),
    "widget-catalogue": _app("packages/widgets/widget-catalogue", "widget-fallback"),
    "sheet-widgets": _app("packages/widgets/sheet-widgets", "widget-catalogue"),
    "extension-widget-declarations": _app("shell/extension-host/extension-widget-declarations", "widget-fallback"),
    "extension-widgets": _app("shell/extension-host/extension-widgets", "extension-widget-declarations", "sheet-widgets"),
    "extension-host-worker": _app("shell/extension-host/extension-host-worker"),
    "extension-palette-declarations": _app("shell/extension-host/extension-palette-declarations"),
    "extension-notebook-host": _app("shell/extension-host/extension-notebook-host", "extension-palette-declarations", "extension-widget-declarations"),
    "theme": _app("shell/prefs-theme-i18n/theme"),
    "command-rows": _app("shell/commands-keymap/command-rows"),
    "keymap": _app("shell/commands-keymap/keymap", "theme", "command-rows"),
    "extensions": _app("shell/extension-host/extensions", "keymap", "sha256", "base64", "api", "extension-host-worker", "extension-palette-declarations", "extension-widget-declarations", "extension-notebook-host"),
    "faults": _app("kernel/faults/faults"),
    "holdings": _app("kernel/holdings/holdings"),
    "holdings-host": _app("shell/loader-workers/holdings-host", "holdings"),
    "job-host": _app("shell/loader-workers/job-host", "worker-pool", "jobs", "faults", "holdings-host", "diagnostics"),
    "worker-pool": _app("shell/loader-workers/worker-pool", "faults"),
    "extension-jobs": _app("shell/extension-host/extension-jobs", "job-host", "design-copy", "api-calls", "extension-turns"),
    "extension-turns": _app("shell/extension-host/turns"),
    "extension-manifests": _app("extensions/manifests", optional=True),
    "extension-bundled": _app("extensions/bundled", optional=True),
    "table-data": _app("kernel/records/table-data", "source-file", "notebook"),
    "table-format": _app("kernel/records/table-format", "table-data", "format-2-codec", "notebook"),
    "table-exchange": _app("packages/tables/table-exchange", "table-data"),
    "table-formulas": _app("packages/tables/table-formulas", "table-data", "calculation-graph"),
    "table-query": _app("packages/tables/table-query", "table-data", "design-query"),
    "table-visual": _app("packages/tables/table-visual", "table-exchange", "table-formulas", "sheet-widgets"),
    "mentions-parse": _app("shared/encoding-crypto/mentions-parse"),
    "review-comments": _app("packages/review/review-comments", "model", "mentions-parse"),
    "sch-note-ink": _app("packages/notebook-authoring/sch-note-ink"),
    "sch-note-leader": _app("packages/notebook-authoring/sch-note-leader"),
    "sch-note-layer": _app("packages/notebook-authoring/sch-note-layer"),
    "review-notes-model": _app("packages/review/review-notes-model", "rich-text", "review-comments", "sheet-widgets",
                               "sch-note-ink", "sch-note-leader", "sch-note-layer"),
    "nets-panel": _app("packages/connectivity/nets-panel", "model", "hierarchy"),  # the net colours of a sheet's wires
    "print": _app("packages/fab-outputs/print", "nets-panel", "notebook-output", "pdf", "dejavu", "pdf-fonts", "pcb-text", "canvas", "fab-outputs", "sheet-connections"),
    # Embedded Unicode font for PDF output and drawing documents (draftsman).
    "dejavu": _app("shared/pdf-fonts/vendor/dejavu-sans"),
    # The TrueType reader alone; print loads WafflePDF and DejaVu first, so the font installs on load.
    "pdf-fonts": _app("shared/pdf-fonts/pdf-fonts", "base64", "truetype"),
    "drawing-fab": _app("packages/drawings/drawing-fab", "stackup", "viastack", "impedance", optional=True),
    "drawing-templates": _app("packages/drawings/drawing-templates", "stackup", "drawing-fab", optional=True),
    "drawing-views": _app("packages/drawings/drawing-views", "geometry", "print", "bom", "stackup", "viastack", "impedance", "board-shape", "step-export", "drawing-fab", "drawing-templates", optional=True),
    "drawing": _app("packages/drawings/drawing", "drawing-views", "drawing-fab", "drawing-templates", "zip", optional=True),
    "messages": _app("shell/problems-diagnostics/messages", "findings"),
    "sexpr": _app("shared/parsers/sexpr"),
    "import-scrub": _app("packages/translator-worker/import-scrub"),
    "import-formats-base": _app("packages/translator-worker/import-formats", "base64", "zip", "geometry", "sexpr", "import-scrub", "kicad-records", "model", "geometry-curves"),
    "import-kicad": _app("packages/import-export-kicad/import-kicad", "import-formats-base", "kicad-records", "kicad-copper", "kicad-pcb-fast", "sch-curves", "land-contours", "rules", "flex-transfer"),
    # KiCad symbol and footprint libraries paired into components; folder libraries (library-sources.js).
    "library-import-kicad": _app("packages/import-export-kicad/library-import-kicad", "kicad-records", "import-kicad", "library-store"),
    "catalogue": _app("packages/library/catalogue", "model", "component-families"),
    "library-sources": _app("packages/library/library-sources", "translator-registry", "library", "catalogue", "library-import-kicad", "altium-io", "import-eagle", "import-orcad"),
    "import-eagle": _app("packages/import-export-eagle-easyeda/import-eagle", "import-formats-base", "component-families"),
    "import-easyeda-log": _app("packages/import-export-eagle-easyeda/import-easyeda-log"),
    "import-easyeda": _app("packages/import-export-eagle-easyeda/import-easyeda", "import-formats-base", "import-easyeda-log", "source-file"),
    "import-easyeda-pro": _app("packages/import-export-eagle-easyeda/import-easyeda-pro", "import-easyeda"),
    "orcad-records": _app("packages/import-export-orcad/orcad-records", "source-file"),
    "orcad-cis": _app("packages/import-export-orcad/orcad-cis", "import-formats-base", "orcad-records"),
    "import-orcad": _app("packages/import-export-orcad/import-orcad", "import-formats-base", "orcad-records", "orcad-cis", "sch-curves", "sch-objects", "hierarchy"),
    "export-eagle": _app("packages/import-export-eagle-easyeda/export-eagle", "multichannel", "model", "erc", "board-shape", "flex-transfer", "import-eagle", "source-file", "translator-provenance"),
    "export-easyeda-standard": _app("packages/import-export-eagle-easyeda/export-easyeda-standard"),
    "export-easyeda-pro": _app("packages/import-export-eagle-easyeda/export-easyeda-pro"),
    "export-easyeda": _app("packages/import-export-eagle-easyeda/export-easyeda", "multichannel", "model", "board-shape", "flex-transfer", "source-file", "zip", "import-formats",
                           "translator-provenance", "export-easyeda-standard", "export-easyeda-pro"),
    "import-link": _app("packages/translator-worker/import-link", "model", "rules", "pcb-pours", "altium-ids", "multichannel"),
    # Altium Designer files (binary OLE through the vendored SheetJS cfb reader, or ASCII): io.js picks the importer.
    "cfb": _app("shared/encoding-crypto/vendor/cfb.min"),
    "sha256": _app("shared/encoding-crypto/sha256"),
    "source-file": _app("kernel/format2/source-file", "sha256"),
    "altium-ids": _app("shared/parsers/altium-ids"),  # stable ids of imported Altium objects
    "sch-import": _app("packages/import-export-altium/sch-import", "model", "spatial", "sch-objects", "altium-ids", "altium-records"),
    "altium-typefaces": _app("shared/parsers/altium-typefaces", "zip", "pdf-fonts"),
    "altium-stackup": _app("packages/import-export-altium/altium-stackup", "altium-records", "flex-transfer"),
    "pcb-import": _app("packages/import-export-altium/pcb-import", "altium-records", "altium-typefaces", "model", "pcb-pours", "altium-rules", "board-shape-sources", "stackup", "altium-stackup", "altium-ids"),
    "altium-io": _app("packages/import-export-altium/io", "model", "cfb", "source-file", "zip", "import-scrub", "sch-import", "pcb-import", "library-import-altium"),
    "library-import-altium": _app("packages/import-export-altium/library-import-altium", "library-pairing"),  # SchLib + PcbLib pairs into components
    "release-preview": _app("packages/release/release-preview"),
    "library-import-dblib": _app("packages/library/library-import-dblib", "translator-registry", "library", "altium-io", "import-eagle", "release-preview", "mcad-xml", "source-file"),
    "net-case": _app("packages/import-export-altium/net-case", "model", "sch-objects", "hierarchy"),
    "sch-patch": _app("packages/import-export-altium/sch-patch", "source-file", "altium-records", "net-case"),
    "pcb-patch": _app("packages/import-export-altium/pcb-patch", "source-file", "altium-records"),
    "source-copy": _app("packages/translator-worker/source-copy", "altium-io", "sch-patch", "pcb-patch", "sch-harness", "import-link"),
    # Imported board rules (import_design source_rules "use"): Altium source rules -> doc.rules, stale pours repoured.
    "import-rules": _app("packages/translator-worker/import-rules", "rules", "altium-rule-conversion", "polygon-pour", optional=True),
    "import-formats": (None, ("import-formats-base", "polygon-pour", "import-kicad", "library-import-kicad", "import-eagle", "import-easyeda", "import-easyeda-pro", "import-orcad", "import-link", "board-shape-sources", "stackup", "hierarchy", "altium-io", "format-2-model"), False),
    "netlist": _app("packages/eco-netlist/netlist", "model", "hierarchy", optional=True),
    "dxf": _app("packages/mcad-dxf/dxf", "model", "board-shape", optional=True),
    "mcad": _app("packages/mcad-dxf/mcad", "model", "sha256", "board-shape", "board-edit", "step-export", "part-models", "stackup", optional=True),
    "mcad-xml": _app("shared/parsers/mcad-xml", optional=True),
    "mcad-idx": _app("packages/mcad-dxf/mcad-idx", "mcad-xml", "mcad", "geometry", "zip", optional=True),
    "mcad-idf": _app("packages/mcad-dxf/mcad-idf", "mcad", "mcad-idx", "geometry", "zip", optional=True),
    "mcad-step": _app("packages/mcad-dxf/mcad-step", "mcad", "step-import", "collision-3d", optional=True),
    "translator-table": _app("translator-table"),
    "translator-registry": _app("shell/project-io-staging/translator-registry", "translator-table"),
    "translator-precision": _app("packages/translator-worker/translator-precision", "geometry", "format-2-model"),
    "translator-provenance": _app("packages/translator-worker/translator-provenance", "signals", "source-file"),
    "import-export": _app("shell/project-io-staging/import-export", "model", "translator-registry"),
    "translator-adapters": _app("packages/translator-worker/translator-adapters", "translator-registry"),
    "translator-exports": _app("packages/translator-worker/translator-exports"),
    "translator-manufacturing": _app("packages/translator-worker/translator-manufacturing"),
    "translators": _app("packages/translator-worker/translators", "translator-registry", "translator-provenance"),
    "viastack": _app("packages/pcb-stackup/viastack", "stackup", "spatial", "pcb-appearance", optional=True),
    "via-fence": _app("packages/pcb-editing/via-fence", "geometry", "rules", "stackup", optional=True),
    "via-stubs": _app("packages/pcb-stackup/via-stubs", "rules", "stackup", "viastack", "pcb-pours", optional=True),
    "si": _app("packages/si/si", "rules", "stackup", "impedance", "rigid-flex", "pcb-pours", "variants", optional=True),
    "trace": _app("kernel/trace/trace"),
    "jobs": _app("kernel/jobs/jobs", "trace"),
    "copper-solver": _app("shared/geometry-graphics/copper-solver", "electrical-material", optional=True),
    "pdn": _app("packages/pdn/pdn", "model", "jobs", "copper-solver", "land-contours", "stackup", "pcb-pours", optional=True),
    "peec": _app("packages/peec/peec", "model", "electrical-material", "copper-solver", "land-contours", "stackup", optional=True),
    "emc": _app("packages/emc/emc", "model", "geometry", "stackup", "board-shape", "net-intent", "creepage", "variants", optional=True),
    # Thermal: IPC-2152 current capacity (also the Current Capacity DRC rule) and the temperature rise map.
    "ipc2152": _app("packages/thermal/ipc2152", "rules", "jobs", "stackup", "copper-solver", "pdn", optional=True),
    "thermal": _app("packages/thermal/thermal", "model", "jobs", "stackup", "pcb-pours", "copper-solver", "pdn", "variants", "board-shape", optional=True),
    "stress": _app("packages/stress/stress", "model", "sch-objects", "hierarchy", "variants", "electrical-material", optional=True),
    "rule-sets": _app("packages/drc/rule-sets", "rules", "fab-profiles", optional=True),
    "impedance": _app("packages/impedance/impedance", "copper", "stackup-materials", optional=True),
    # Impedance plan (app/packages/impedance/impedance-plan.js): per-layer solutions and ranked fixes for an impedance spec.
    "impedance-plan": _app("packages/impedance/impedance-plan", "stackup", "impedance", "rigid-flex", optional=True),
    "dfa": _app("packages/dfm-dfa/dfa", "model", "design-query-record"),
    "constraints": _app("packages/drc/constraints", "rules", "stackup", "impedance", "dfa", "length", "creepage", optional=True),
    # Optional modules: skipped when this build does not include them.
    "z-clearance": _app("packages/drc/z-clearance", "geometry", "rules", "stackup", optional=True),
    "same-net-clearance": _app("packages/drc/same-net-clearance", "geometry", "rules", "spatial", optional=True),
    "more-rules": _app("packages/drc/more-rules", "rules", "mask-openings", optional=True),
    "flex-drc": _app("packages/drc/flex-drc", "rigid-flex", "rules", "mask-openings", optional=True),
    "flex-fold": _app("packages/view3d/flex-fold", "rigid-flex", optional=True),
    "mesh-distance": _app("packages/view3d/mesh-distance", "geometry", optional=True),
    "collision-3d": _app("packages/view3d/collision-3d", "mesh-distance", "step-export", "flex-fold", "step-import", optional=True),
    # Creepage and clearance by voltage (app/packages/drc/creepage.js): the Creepage Distance rule's DRC hook and the layout hint.
    "creepage": _app("packages/drc/creepage", "geometry", "rules", "signals", "net-intent-index", "pcb-pours", "board-shape", optional=True),
    "drc": _app("packages/drc/drc", "rules", "drc-pours", "connectivity", "length", "via-fence", "via-stubs", "ipc2152", "z-clearance", "same-net-clearance", "more-rules", "flex-drc", "collision-3d", "part-models", "query", "xsignals", "topology", "parallel-segment", "return-path", "impedance-checks", "creepage",
                "pcb-appearance", "pcb-text", "designator-place", "mask-openings", optional=True),
    "drc-fixes": _app("packages/drc/drc-fixes", "rules", "edit-summary", "pcb-pours"),
    "findings": _app("kernel/findings/findings", "geometry"),
    "waivers": _app("kernel/findings/waivers", "findings", "model", optional=True),
    "drc-findings": _app("packages/drc/drc-findings", "findings"),
    "erc-findings": _app("packages/erc/erc-findings", "findings"),
    "dfm-findings": _app("packages/dfm-dfa/dfm-findings", "findings"),
    "insights-findings": _app("packages/insights/insights-findings", "findings"),
    "drc-waivers": _app("packages/drc/drc-waivers", "model", "waivers", "drc-findings", optional=True),
    # Design diff (diff_designs and the run_command diff commands); signals: model-level signal and tag diffs (format 1.4).
    "diff": _app("packages/history-diff-merge/diff", "base64", "geometry", "model", "sch-objects", "hierarchy", "multichannel", "component-match", "board-shape", "signals", "waivers", "net-intent", "notebook"),
    "fab-profiles": _app("packages/fab-outputs/fab-profiles", "rules", "fab-presets-jlcpcb", optional=True),  # JLC profiles are the sourced presets
    "panel-geometry": _app("packages/panelize/panel-geometry", "board-shape", "pcb-text", optional=True),
    "panel": _app("packages/panelize/panel", "panel-geometry", "board-edit", "body-models", "fab-outputs", "board-shape", "fab-profiles", "stackup", "rules", optional=True),
    "ipc2581": _app("packages/fab-outputs/ipc2581", "mcad-xml", "fab-outputs", "stackup", "board-shape", "rigid-flex", "rules", optional=True),
    "gerber-components": _app("packages/fab-outputs/gerber-components", "fab-outputs", "part-body", "variants", "stackup"),
    "ipc356": _app("packages/fab-outputs/ipc356", "fab-outputs", "stackup", "board-shape", "rules", optional=True),
    "odb-eda": _app("packages/fab-outputs/odb-eda"),
    "odb": _app("packages/fab-outputs/odb", "odb-eda", "fab-outputs", "stackup", "board-shape", "variants", "bom", "rigid-flex", "viastack", "panel", "zipjs-deflate"),
    "output-jobs": _app("packages/release/output-jobs", "sha256", "fab-outputs", "ipc2581", "ipc356", "gerber-components", "bom", "zip", "stackup", "board-shape", "rigid-flex", "step-export", "kicad-export",
                        "kicad-schematic", "erc", "drc", "connectivity", "pcb-appearance", "fab-profiles", "panel", "drawing", optional=True),
    "release": _app("packages/release/release", "layers", "output-jobs", "variants", "drc-waivers", "erc-findings", optional=True),  # output-jobs-v2: release / list_releases
    # The design's worker runs what an agent's release calls (packages/translator-worker/import-worker.js).
    "design-copy": _app("shell/project-io-staging/design-copy", "signals"),
    "release-jobs": _app("packages/release/release-jobs", "jobs", "design-copy", "release", "dfm", "multichannel", "mcad-step", "part-models",
                         "sch-harness", "calculations", "library-store", "router", optional=True),
    "revisions": _app("packages/history-diff-merge/revisions", "revision-store", "variants"),  # board revisions: loaded with every command (read-only gate)
    # Product assemblies: mcp/assembly.js runs them, and the Assembly tab in its worker (import-worker.js).
    "assembly-findings": _app("packages/assemblies/assembly-findings", "findings"),
    "assembly-cable": _app("packages/assemblies/assembly-cable", "revision-store", "net-intent", "erc", "geometry"),
    "assembly-rows": _app("packages/assemblies/assembly-rows", "assembly-cable"),
    "assembly-tree": _app("packages/assemblies/assembly-tree", "assembly-rows", "revision-store", "variants"),
    "assembly": _app("packages/assemblies/assembly", "assembly-tree", "multichannel", "erc", "mask-openings", "geometry", "assembly-findings", "waivers"),
    "assembly-cable-route": _app("packages/assemblies/assembly-cable-route", "headless", "mesh-distance"),
    "assembly-fit": _app("packages/assemblies/assembly-fit", "assembly", "assembly-cable-route", "collision-3d", "geometry-material", "viastack", "part-models"),
    "assembly-step": _app("packages/assemblies/assembly-step", "assembly-fit", "step-export", "step-solids"),
    "assembly-cable-sheet": _app("packages/assemblies/assembly-cable-sheet", "assembly-cable", "bom"),
    "assembly-build": _app("packages/assemblies/assembly-build", "assembly", "bom"),
    "assembly-release": _app("packages/assemblies/assembly-release", "assembly", "assembly-findings", "waivers", "assembly-cable-sheet", "assembly-build", "revisions", "release", "output-jobs", "dfm", "stackup", "bom", "part-models"),
    "assembly-jobs": _app("packages/assemblies/assembly-jobs", "jobs", "waivers", "assembly-findings", "assembly", "format-2-closure", "format-2-models"),
    # What the worker with a copy of the open design can run: a release, and the engine calls of WaffleAPI.
    "design-jobs": (None, ("release-jobs", *API_CALLS, "annotate", "autorouter", "fanout", "autoplace", "route-planner", "plane-planner"), False),
    # The agent's draft in the page's design worker (packages/ai-assistant/agent-draft.js): this dispatcher on a private copy.
    # What the tools of the list need besides is in agent_tool_list.py (engine_modules); bundle-worker.py puts both together.
    "agent-draft-tools": (HERE / "agent-draft-tools.js", ("model", "proposal", "copper", "draft-titles", "agent-steps", "agent-problems"), False),
    "agent-problems": _app("packages/ai-assistant/agent-problems", "findings", "draft-titles"),
    "agent-steps": _app("packages/ai-assistant/agent-steps", "model", "geometry", "proposal", "change-titles"),  # what a step may not change: locked objects
    "change-titles": _app("packages/ai-assistant/change-titles", "model", "i18n-core", "generic-parts"),
    "draft-titles": _app("packages/ai-assistant/draft-titles", "i18n-core", "model", "sch-objects"),
    "i18n-core": _app("shell/prefs-theme-i18n/i18n-core"),
    "agent-draft": (None, ("core", "design-copy", "pcb-draw", "dynamic-symbol", "generic-definitions", "eco", "teardrops", "zip", "zipjs-deflate",
                          "drc", "erc", "dfm", "insights", "insights-intent", "checks", "checks-cross", "agent-draft-tools"), False),
    # fab-presets: Fab Capability Presets (data in app/fab-presets/) and the DFM check
    "fab-presets": _app("packages/fab-outputs/fab-presets", "rules", "query", "stackup", "impedance", optional=True),
    "fab-presets-jlcpcb": _app("packages/fab-outputs/presets/jlcpcb", "fab-presets", optional=True),
    "dfm": _app("packages/dfm-dfa/dfm", "geometry", "fab-profiles", "board-shape", "polygon-pour", "pcb-text", "designator-place", "mask-openings", optional=True),
    # Design Insights (list_insights): the engine and its board and schematic checks; si/return-path/ipc2152 when present.
    "insights-core": _app("packages/insights/insights", "geometry", "model", "land-contours", "edit-summary", optional=True),
    "insights": _app("packages/insights/insights-sch", "insights-core", "insights-pcb", "sch-objects", "erc", optional=True),
    # Net intent index (suggestions, conventions, completion) and the insights that read it (docs/design/net-intent.md P1/P2),
    # registered after the schematic checks, as the editor loads them.
    "net-intent-index": _app("packages/insights/net-intent-index", "net-intent", "model", "sch-objects", optional=True),
    "insights-intent": _app("packages/insights/insights-intent", "insights", "net-intent-index", optional=True),
    "insights-pcb": _app("packages/insights/insights-pcb", "insights-core", "polygon-pour", "board-shape", "viastack", "rules", "stackup", "pcb-pours", "variants", "si", "return-path", optional=True),
    "timing": _app("packages/pcb-routing/timing-vision", "rules", "stackup", "impedance", optional=True),
    "length": _app("packages/pcb-routing/length-tuning", "geometry", "rules", "stackup", "region-limits", "timing", "xsignals", optional=True),
    # High-speed suite: rule query scopes (InxSignal...), xSignals, topology, parallel segments, return path, field solver.
    "query-exchange": _app("packages/query/query-exchange", "layers"),
    "query": _app("packages/query/query", "geometry", "model", "design-query", "query-exchange", optional=True),
    "xsignals": _app("packages/pcb-routing/xsignals", "rules", "query", optional=True),
    "signals-panel": _app("packages/editor-tools/signals-panel", "rules", "signals", "net-intent", "net-intent-index", optional=True),
    "topology": _app("packages/pcb-routing/topology", "rules", optional=True),
    "parallel-segment": _app("packages/drc/parallel-segment", "rules", "stackup", optional=True),
    "return-path": _app("packages/si/return-path", "si", "region-limits", optional=True),
    "impedance-checks": _app("packages/impedance/impedance-checks", "stackup", "si", optional=True),
    "field-solver": _app("packages/impedance/field-solver", "impedance", optional=True),
    # The source checkout can run the original files before preparing its built-in package.
    "si-package": (SI_PACKAGE, ("headless",), False),
    "si-ibis": (HERE.parent / "extensions" / "si" / "ibis.js", ("headless",), True),
    "si-solver": (HERE.parent / "extensions" / "si" / "solver.js", ("headless",), True),
    "si-channel": (HERE.parent / "extensions" / "si" / "channel.js", ("headless",), True),
    "si-sim": (HERE.parent / "extensions" / "si" / "engine.js", ("headless", "si-ibis", "si-solver", "si-channel", *SI_SUPPORT), True),
    "router": _app("packages/pcb-routing/router", "geometry", "rules", "pcb-pours", "pcb-appearance", "region-limits", optional=True),
    # Route Suggestions (suggest_route): the engine and the habits profile.
    "route-ends": _app("packages/pcb-routing/route-ends", "router"),
    "route-habits": _app("packages/pcb-routing/route-habits", optional=True),
    "route-suggest": _app("packages/pcb-routing/route-suggest-engine", "geometry", "router", "route-habits", "stackup", "viastack", optional=True),
    "fanout": _app("packages/pcb-autorouter/fanout", "rules", "pcb-appearance", "region-limits", optional=True),
    "autorouter": _app("packages/pcb-autorouter/autorouter", "geometry", "rules", "connectivity", "pcb-appearance", "region-limits", "fanout", optional=True),
    "autoplace": _app("packages/pcb-placement/autoplace", "model", "rules", "dfa", "rooms", "connectivity", "pcb-appearance", "pcb-draw", "board-shape", "board-edit", optional=True),
    "route-planner": _app("packages/pcb-routing/route-planner", "autoplace", "autorouter", "fanout", "router", optional=True),
    "plane-planner": _app("packages/pcb-pours/plane-planner", "autoplace", "stackup", "impedance", "calculators", "polygon-pour", "autorouter", optional=True),
    "autorouter-v2": _app("packages/pcb-autorouter/autorouter-v2", "autorouter", "fanout", "router", "length", "viastack", optional=True),
    # Each package's calls of WaffleAPI (api-calls.js). They load without their engine, which they name; a caller lists it.
    "api-calls": _app("kernel/runtime/api-calls", "model", "jobs", "proposal"),
    **{name: _app(path, "api-calls") for name, path in API_CALLS.items()},
    "api": _app("kernel/runtime/atrium-api", "api-calls", *API_CALLS, "model", "commit-followers", "headless-keeper", "rules", "proposal", "hierarchy", "sch-appearance", "board-shape-core", "pcb-edit", "sch-place", optional=True),  # sch-appearance, board-shape-core: setDocument sheet, outline
    "scripting": _app("shell/commands-keymap/scripting", "model", "api", optional=True),
    # Library tools (create_footprint, create_symbol, validate_library_def, update_parts_from_library).
    "component-families": _app("packages/library/component-families", "model", "library-pairing"),
    "library-pairing": _app("packages/library/library-pairing"),
    "library-harvest": _app("packages/library/library-harvest", "model", "body-models", "library-pairing", "library-store"),
    "library-store": _app("packages/library/library-store", "layers", "sha256", "library-pairing"),  # content hashes, 3D blob table, health checks (library-management)
    "library": _app("packages/library/library-panel", "model", "parts", "component-families", "library-store", "wire-edit", "pcb-appearance", "board-edit"),
    # Package families for the wizard (footprint-packages.js installs into whichever loads second).
    "footprint-packages": _app("packages/library/footprint-packages", "spatial", optional=True),
    "footprint-wizard": _app("packages/library/footprint-wizard", "library", "footprint-packages"),
})


def resolve(names):
    """Files for `names` and their dependencies, dependencies first, without duplicates."""
    order, seen = [], set()

    def visit(name):
        if name in seen:
            return
        seen.add(name)
        path, deps, optional = MODULES[name]
        if name == "si-sim" and SI_PACKAGE.is_file():
            # Use the installed first-party package only when a simulation needs it.
            path, deps, optional = HERE / "si-builtin.js", ("si-package", *SI_SUPPORT), False
        for dep in deps:
            visit(dep)
        if path is not None and (not optional or path.is_file()):
            order.append((name, path))
    for name in names:
        visit(name)
    return order


@lru_cache(maxsize=1)
def translator_table():
    """The manifest that generates the same registry used by the editor worker."""
    return json.loads((APP / "translators.json").read_text(encoding="utf-8"))


def translator_modules(entries, direction):
    roots = tuple(dict.fromkeys(root for entry in entries for root in entry["modules"][direction]))
    return ("headless", "translators", "model", "import-export") + roots + ("translator-adapters", "translator-exports", "translator-manufacturing")


_POLLED, _polled = "JSC_usePollingTraps", []


def _helper_env():
    """This server's environment without the engine option load_jsc() set for in-process calls."""
    return {key: value for key, value in os.environ.items() if key != _POLLED} if _polled else None


def load_jsc():
    names = []
    if sys.platform == "darwin":
        names = ["/System/Library/Frameworks/JavaScriptCore.framework/JavaScriptCore"]
    elif sys.platform.startswith("linux"):
        names = [ctypes.util.find_library("javascriptcoregtk-" + version) for version in ("6.0", "4.1", "4.0")]
    # The execution time limit must reach compiled code. JavaScriptCore's default, a signal sent to the
    # running thread, never arrives in some host processes (python.org's hardened build on macOS 27), so an
    # endless loop ran for ever. Polled traps are checked by the code itself and work in every host.
    # (the jsc helper is stopped by its parent instead, so it starts without the option: _helper_env)
    if _POLLED not in os.environ:
        os.environ[_POLLED] = "1"
        _polled.append(True)
    for name in filter(None, names):
        try:
            return c.CDLL(name)
        except OSError:
            continue
    return None


_SIGNATURES = None
_JSC_FUNCTION = c.CFUNCTYPE(c.c_void_p, c.c_void_p, c.c_void_p, c.c_void_p, c.c_size_t,
                           c.POINTER(c.c_void_p), c.POINTER(c.c_void_p))


def _bind(lib):
    global _SIGNATURES
    if _SIGNATURES is lib:
        return
    ref, exception = c.c_void_p, c.POINTER(c.c_void_p)
    signatures = {
        "JSGlobalContextCreate": (ref, [ref]),
        "JSGlobalContextCreateInGroup": (ref, [ref, ref]),
        "JSGlobalContextRelease": (None, [ref]),
        "JSContextGetGroup": (ref, [ref]),
        "JSGarbageCollect": (None, [ref]),
        "JSStringCreateWithUTF8CString": (ref, [c.c_char_p]),
        "JSStringRelease": (None, [ref]),
        "JSStringGetLength": (c.c_size_t, [ref]),
        "JSStringGetCharactersPtr": (c.c_void_p, [ref]),
        "JSValueMakeString": (ref, [ref, ref]),
        "JSValueProtect": (None, [ref, ref]),
        "JSValueUnprotect": (None, [ref, ref]),
        "JSValueToStringCopy": (ref, [ref, ref, exception]),
        "JSEvaluateScript": (ref, [ref, ref, ref, ref, c.c_int, exception]),
        "JSObjectCallAsFunction": (ref, [ref, ref, ref, c.c_size_t, exception, exception]),
    }
    optional = {
        "JSValueMakeNumber": (ref, [ref, c.c_double]),
        "JSObjectMakeFunctionWithCallback": (ref, [ref, ref, _JSC_FUNCTION]),
        # Private but exported by every JavaScriptCore build: a watchdog that
        # terminates long-running scripts.
        "JSContextGroupSetExecutionTimeLimit": (None, [ref, c.c_double, ref, ref]),
        "JSContextGroupClearExecutionTimeLimit": (None, [ref]),
        # Private as well: JSGarbageCollect only schedules a collection.
        "JSSynchronousGarbageCollectForDebugging": (None, [ref]),
        "JSObjectGetTypedArrayBytesPtr": (c.c_void_p, [ref, ref, exception]),
    }
    for table, required in ((signatures, True), (optional, False)):
        for name, (ret, args) in table.items():
            function = getattr(lib, name, None)
            if function is None:
                if required:
                    raise ValueError("JavaScriptCore lacks " + name + ".")
                continue
            function.argtypes, function.restype = args, ret
    _SIGNATURES = lib


# bool (*JSShouldTerminateCallback)(JSContextRef, void*): called each time the watchdog slice expires.
_TERMINATE = c.CFUNCTYPE(c.c_bool, c.c_void_p, c.c_void_p)


def _peak_rss():
    """This process's peak resident bytes. Linux hands ru_maxrss on through fork and exec, so a child of a large
    process would start at its parent's peak; VmHWM belongs to the program that runs now."""
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/self/status", encoding="ascii", errors="replace") as status:
                return next(int(line.split()[1]) << 10 for line in status if line.startswith("VmHWM:"))
        except (OSError, StopIteration):
            pass
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)


class ToolLimit(ValueError):
    """An in-process call ran past its time or memory limit; its JavaScript state is discarded."""


MEMORY_MB_MAX = 16384


class MemoryLimit(int):
    """A memory limit in bytes that ATRIUM_MCP_MEMORY_MB sets, so its message says how to raise it.

    A call's growth counts from its own start. With `steps` set, the calls that pass this limit are the steps of one
    operation, and all count from the first."""
    steps, base = False, None

    @staticmethod
    def start(memory, now):
        if not getattr(memory, "steps", False):
            return now
        if memory.base is None:
            memory.base = now
        return memory.base

    def hint(self):
        mb = self >> 20
        return "" if mb >= MEMORY_MB_MAX else (" To allow more, set ATRIUM_MCP_MEMORY_MB (megabytes, now %d, at most %d), for example to %d."
                                               % (mb, MEMORY_MB_MAX, min(MEMORY_MB_MAX, mb * 2)))


def _memory_hint(memory):
    return memory.hint() if isinstance(memory, MemoryLimit) else ""


class JavaScriptCore:
    """Call the public JSContext C API and pass project data as JS string arguments."""
    def __init__(self, lib, modules=("board-runner",)):
        self.lib = lib
        _bind(lib)
        self.context = lib.JSGlobalContextCreate(None)
        if not self.context:
            raise ValueError("Could not create the JavaScriptCore context.")
        self.loaded, self.functions = set(), {}
        self.diagnostics_clock = None
        self.timer = hasattr(lib, "JSContextGroupSetExecutionTimeLimit")
        self.armed = None  # Seconds per API entry while the watchdog stays armed (scripts).
        try:
            self.evaluate("globalThis.__waffleUUIDSeed = " + json.dumps(os.urandom(10).hex()))
            self.ensure(modules)
        except Exception:
            self.close()
            raise

    def close(self):
        if self.context:
            self.lib.JSGlobalContextRelease(self.context)
            self.context = None
            self.diagnostics_clock = None

    def install_diagnostics_clock(self):
        """Install a monotonic clock in the trusted board context on first recording."""
        if self.diagnostics_clock is not None:
            return
        make_number = getattr(self.lib, "JSValueMakeNumber", None)
        make_function = getattr(self.lib, "JSObjectMakeFunctionWithCallback", None)
        if not make_number or not make_function:
            return  # The headless wall-clock shim tells the recorder to omit durations.
        if self.value_text(self.evaluate('Object.hasOwn(globalThis.performance ?? {}, "__waffleDiagnosticsNow")')) != "true":
            return  # This engine already has its own performance clock.
        monotonic_ns = time.monotonic_ns
        try:
            epoch = monotonic_ns()
        except OSError:
            return

        @_JSC_FUNCTION
        def now(context, _function, _receiver, _argc, _argv, _exception):
            try:
                elapsed = (monotonic_ns() - epoch) / 1_000_000
            except OSError:
                elapsed = float("nan")
            return make_number(context, elapsed)

        install = self.evaluate('(now) => Object.defineProperty(performance, "__waffleDiagnosticsNow", {value: now})')
        self.lib.JSValueProtect(self.context, install)
        try:
            clock = make_function(self.context, None, now)
            if clock and self.lib.JSObjectCallAsFunction(self.context, install, None, 1, (c.c_void_p * 1)(clock), None):
                self.diagnostics_clock = now  # ctypes must retain the callback until JSGlobalContextRelease.
        finally:
            self.lib.JSValueUnprotect(self.context, install)

    def expose_gc(self):
        """Give the scripts `gc`, a full collection at once, as Node's --expose-gc does."""
        collect = getattr(self.lib, "JSSynchronousGarbageCollectForDebugging", None)
        make_function = getattr(self.lib, "JSObjectMakeFunctionWithCallback", None)
        if not collect or not make_function:
            return

        @_JSC_FUNCTION
        def gc(context, _function, _receiver, _argc, _argv, _exception):
            collect(context)

        install = self.evaluate("(gc) => { globalThis.gc = () => { gc(); }; }")
        if self.lib.JSObjectCallAsFunction(self.context, install, None, 1, (c.c_void_p * 1)(make_function(self.context, None, gc)), None):
            self.gc = gc  # ctypes must retain the callback until JSGlobalContextRelease.

    def byte_array(self, size):
        """A new Uint8Array, for run(), and the address of its bytes for the host to fill. The caller unprotects it."""
        array = c.c_void_p(self.evaluate("new Uint8Array(%d)" % size))
        self.lib.JSValueProtect(self.context, array)
        return array, self.lib.JSObjectGetTypedArrayBytesPtr(self.context, array, None)

    def ensure(self, names):
        for name, path in resolve(names):
            if name not in self.loaded:
                self.evaluate(path.read_text(encoding="utf-8"), str(path))
                if name == "engine-core":
                    requested = self.value_text(self.evaluate("WaffleEngine.candidates.join(',')")).split(",")
                    for variant in ("simd128", "mvp"):
                        if variant not in requested:
                            continue
                        asset = path.with_name("engine-" + variant + ".js")
                        if asset.is_file():
                            self.evaluate(asset.read_text(encoding="utf-8"), str(asset))
                            self.evaluate("WaffleEngine.activate(" + json.dumps(variant) + ")")
                            if self.value_text(self.evaluate("WaffleEngine.available")) == "true":
                                break
                    self.evaluate("WaffleEngine.finish()")
                self.loaded.add(name)

    def string(self, ref):
        """Copy a JSString as UTF-16 code units: two bytes per character, no transcoding buffer."""
        length = self.lib.JSStringGetLength(ref)
        if not length:
            return ""
        data = c.string_at(self.lib.JSStringGetCharactersPtr(ref), length * 2)
        return data.decode("utf-16-le", "surrogatepass")

    def arm(self, seconds):
        """Keep the watchdog armed for every later API call on this context.

        JavaScriptCore drains the microtask queue whenever the outermost API call
        returns, including lookups and string conversions. A per-call limit leaves
        those drains unbounded (`await null; for (;;) {}`), so script contexts arm
        the limit once and never clear it."""
        if not self.timer:
            raise ValueError("This JavaScriptCore has no execution time limit.")
        self.armed = float(seconds)
        self.lib.JSContextGroupSetExecutionTimeLimit(self.lib.JSContextGetGroup(self.context), self.armed, None, None)

    def value_text(self, value):
        string = self.lib.JSValueToStringCopy(self.context, value, None)
        if not string:
            if self.armed:
                raise ValueError("The script exceeded its time limit of %g s." % self.armed)
            raise ValueError("JavaScriptCore could not return the report.")
        try:
            return self.string(string)
        finally:
            self.lib.JSStringRelease(string)

    def evaluate(self, script, url=None):
        string = self.lib.JSStringCreateWithUTF8CString(script.encode("utf-8"))
        source = self.lib.JSStringCreateWithUTF8CString(url.encode("utf-8")) if url else None
        exc = c.c_void_p()
        try:
            result = self.lib.JSEvaluateScript(self.context, string, None, source, 1, c.byref(exc))
            if exc.value:
                raise ValueError(self.value_text(exc.value))
            return result
        finally:
            self.lib.JSStringRelease(string)
            if source:
                self.lib.JSStringRelease(source)

    def function(self, name):
        if name not in self.functions:
            # Globals root the function and what it returned or threw last. JavaScriptCore may collect between two API
            # calls, and a value that only Python holds is on no stack it scans. An error is its message, as in the other engines.
            self.functions[name] = self.evaluate("globalThis.__waffleCall_%s = (call => (...args) => { try { return globalThis.__waffleReturned = call(...args); } catch (error) { throw globalThis.__waffleReturned = error?.message || error; } })(globalThis.%s)" % (name, name))
        return self.functions[name]

    def run(self, payloads, entry="WaffleBoardReport", timeout=None, memory=None):
        """Call `entry`. With `timeout` (s) or `memory` (bytes of peak-RSS growth) the watchdog
        checks both every quarter second and terminates the call past either limit."""
        args = (c.c_void_p * len(payloads))()
        protected = []
        exc = c.c_void_p()
        group = self.lib.JSContextGetGroup(self.context) if (timeout or memory) and self.timer and not self.armed else None
        guard, self.stopped, self.stopped_hint = None, None, ""
        if group:
            started, base = time.monotonic(), MemoryLimit.start(memory, _peak_rss())

            def should_stop(_ctx, _data):
                if timeout and time.monotonic() - started > timeout:
                    self.stopped = "its time limit of %g s" % timeout
                elif memory and _peak_rss() - base > memory:
                    self.stopped = "its memory limit of %d MB" % (memory >> 20)
                    self.stopped_hint = _memory_hint(memory)
                if self.stopped is None:  # Returning false does not re-arm the watchdog: arm it again.
                    self.lib.JSContextGroupSetExecutionTimeLimit(group, 0.25, c.cast(guard, c.c_void_p), None)
                return self.stopped is not None
            guard = _TERMINATE(should_stop)
        try:
            for index, payload in enumerate(payloads):
                if isinstance(payload, c.c_void_p):  # A value of the scripts' own (byte_array).
                    args[index] = payload
                    continue
                string = self.lib.JSStringCreateWithUTF8CString(payload)
                if not string:
                    raise ValueError("Expected a UTF-8 project file.")
                value = self.lib.JSValueMakeString(self.context, string)
                self.lib.JSValueProtect(self.context, value)
                protected.append(value)
                args[index] = value
                self.lib.JSStringRelease(string)
            if group:
                self.lib.JSContextGroupSetExecutionTimeLimit(group, 0.25, c.cast(guard, c.c_void_p), None)
            result = self.lib.JSObjectCallAsFunction(self.context, self.function(entry), None, len(payloads), args, c.byref(exc))
            if self.stopped:
                raise ToolLimit("The operation exceeded " + self.stopped + " and was stopped." + self.stopped_hint)
            if exc.value:
                message = self.value_text(exc.value)
                if (group or self.armed) and "terminat" in message.lower():
                    raise ValueError("The script exceeded its time limit of %g s." % (timeout or self.armed))
                raise ValueError(message)
            if not result:
                raise ValueError("The script exceeded its time limit of %g s." % (timeout or self.armed or 0))
            return self.value_text(result)
        finally:
            if group:
                self.lib.JSContextGroupClearExecutionTimeLimit(group)
            for value in protected:
                self.lib.JSValueUnprotect(self.context, value)

    def collect(self):
        self.lib.JSGarbageCollect(self.context)


REPORT_TIMEOUT, REPORT_MEMORY = 120, 2 << 30  # Board reports run in-process under the watchdog too.


class WorkerStopped(ValueError):
    """A read-only inspection can be retried in a fresh subprocess."""


def _split(text):
    head, sep, body = text.partition("\n")
    return json.loads(head), (body if sep else None)


JSC_HELPER = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc"


def jsc_cli_path():
    """The system `jsc` helper when the jsc-cli engine should run board calls, else None.

    ATRIUM_MCP_ENGINE=inprocess keeps every call in the server's own JavaScriptCore context;
    ATRIUM_JSC_CLI names another jsc binary."""
    if os.environ.get("ATRIUM_MCP_ENGINE", "").strip().lower() in ("inprocess", "in-process", "jsc", "node"):
        return None
    path = os.environ.get("ATRIUM_JSC_CLI") or (JSC_HELPER if sys.platform == "darwin" else None)
    return path if path and os.path.isfile(path) and os.access(path, os.X_OK) else None


def _resident(pid):
    """Resident bytes of process `pid` (macOS proc_pid_rusage, Linux /proc, or ps fallback), or None."""
    if sys.platform == "darwin":
        try:
            lib = _resident.lib = getattr(_resident, "lib", None) or c.CDLL("/usr/lib/libproc.dylib")
            info = (c.c_uint64 * 32)()
            if lib.proc_pid_rusage(int(pid), 0, info) != 0:
                return None
            return int(info[8])  # rusage_info_v0: uuid (2 words), user, system, idle wakeups, interrupt wakeups, pageins, wired, resident
        except (OSError, AttributeError):
            return None
    if sys.platform.startswith("linux"):
        try:
            pages = int(Path("/proc/%d/statm" % int(pid)).read_text().split()[1])
            return pages * os.sysconf("SC_PAGE_SIZE")
        except (OSError, ValueError, IndexError):
            pass
    if os.name != "nt":
        try:
            out = subprocess.run(["ps", "-o", "rss=", "-p", str(int(pid))], capture_output=True, text=True, timeout=2).stdout.strip()
            return int(out) * 1024 if out else None
        except (OSError, ValueError, subprocess.SubprocessError):
            return None
    return None


class CliWorker:
    """One long-lived `jsc` helper process running mcp/jsc-worker.js (see its protocol).

    Calls exchange files in a private temporary folder (mode 0700). The parent enforces each
    call's time and memory limits by killing the process, like the in-process watchdog."""
    def __init__(self, path):
        self.dir = tempfile.mkdtemp(prefix="atrium-engine-")
        self.seq = 0
        self.process = subprocess.Popen([path, str(HERE / "jsc-worker.js")], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, cwd=self.dir, env=_helper_env())

    def alive(self):
        return self.process.poll() is None

    def close(self):
        try:
            self.process.stdin.close()
        except (BrokenPipeError, OSError):
            pass
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process.stdout.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def kill(self):
        self.process.kill()
        self.process.wait()
        self.process.stdout.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def call(self, files, entry, parts, timeout=None, memory=None):
        self.seq += 1
        names = []
        try:
            for index, part in enumerate(parts):
                name = os.path.join(self.dir, "%d-%d" % (self.seq, index))
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
                with os.fdopen(fd, "wb") as fp:
                    fp.write(part)
                names.append(name)
            out = os.path.join(self.dir, "%d-out" % self.seq)
            names.append(out)
            request = {"modules": files, "entry": entry, "parts": names[:-1], "out": out}
            if self.seq == 1:
                request["uuidSeed"] = os.urandom(10).hex()
            line = json.dumps(request, ensure_ascii=True) + "\n"
            self.process.stdin.write(line.encode("ascii"))
            self.process.stdin.flush()
            started, base = time.monotonic(), (MemoryLimit.start(memory, _resident(self.process.pid)) if memory else None)
            import select
            while True:
                wait = 0.25
                if timeout:
                    wait = min(wait, max(0.0, timeout - (time.monotonic() - started)))
                if select.select([self.process.stdout], [], [], wait)[0]:
                    break
                if timeout and time.monotonic() - started > timeout:
                    raise ToolLimit("The operation exceeded its time limit of %g s and was stopped." % timeout)
                if memory and base is not None:
                    now = _resident(self.process.pid)
                    if now is not None and now - base > memory:
                        raise ToolLimit("The operation exceeded its memory limit of %d MB and was stopped." % (memory >> 20) + _memory_hint(memory))
            if not self.process.stdout.readline():
                raise WorkerStopped("The design engine stopped unexpectedly.")
            with open(out, "rb") as fp:
                reply = json.loads(fp.read().decode("utf-8"))
        except (BrokenPipeError, OSError):
            raise WorkerStopped("The design engine stopped unexpectedly.") from None
        finally:
            for name in names:
                try:
                    os.unlink(name)
                except OSError:
                    pass
        if "error" in reply:
            raise ValueError(reply["error"])
        return reply["text"]


_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# Windows variables a process needs to start, copied from this server's environment. Winsock fails to
# initialise without SYSTEMROOT, and Node's libuv stops the process when it does; libuv's own spawn fills
# these from the parent when they are missing (src/win/process.c, required_vars). All three are
# machine-wide paths, not user data.
_WINDOWS_START_ENV = ("SYSTEMROOT", "SYSTEMDRIVE", "WINDIR")


def sandbox_env(extra=()):
    """The environment of a sandboxed child: none of this server's variables except what the platform
    needs to start a process, plus `extra`. Windows variable names are case-insensitive."""
    env = {}
    if os.name == "nt":
        upper = {key.upper(): value for key, value in os.environ.items()}
        env.update((key, upper[key]) for key in _WINDOWS_START_ENV if key in upper)
    env.update(extra)
    return env


def _safe_path_dirs(raw_path=None):
    raw = os.environ.get("PATH", "") if raw_path is None else raw_path
    dirs = []
    for entry in raw.split(os.pathsep):
        cleaned = entry.strip()
        if os.name == "nt":
            cleaned = cleaned.strip('"')
            if not cleaned or not os.path.splitdrive(cleaned)[0]:
                continue
        if cleaned and os.path.isabs(cleaned):
            dirs.append(cleaned)
    return dirs


def safe_which(name):
    """Find an executable on PATH using absolute PATH entries only.

    Windows searches the current folder first, and the MCP server or the Git merge driver may be
    started inside a project repository, so a committed node.exe there must never be picked.
    """
    dirs = _safe_path_dirs()
    if not dirs:
        return None
    if os.name == "nt":
        pathext = [ext for ext in (os.environ.get("PATHEXT") or ".COM;.EXE;.BAT;.CMD").split(os.pathsep) if ext]
        has_ext = any(name.lower().endswith(ext.lower()) for ext in pathext)
        names = [name] if has_ext else [name + ext for ext in pathext]
        for folder in dirs:
            for candidate in names:
                path = os.path.join(folder, candidate)
                if os.path.isfile(path):
                    return os.path.abspath(path)
        return None
    old = os.environ.get("NoDefaultCurrentDirectoryInExePath")
    os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"
    try:
        found = shutil.which(name, path=os.pathsep.join(dirs))
    finally:
        if old is None: os.environ.pop("NoDefaultCurrentDirectoryInExePath", None)
        else: os.environ["NoDefaultCurrentDirectoryInExePath"] = old
    return os.path.abspath(found) if found else None


class BoardRunner:
    def __init__(self, backend=None):
        env_engine = os.environ.get("ATRIUM_MCP_ENGINE", "").strip().lower()
        want_node_only = backend == "node" or (backend is None and env_engine == "node")
        want_jsc_only = backend == "jsc" or (backend is None and env_engine in ("inprocess", "in-process", "jsc"))
        lib = load_jsc() if not want_node_only else None
        self.lib = lib
        self.jsc = JavaScriptCore(lib, ()) if lib else None
        # Keep Node available for JIT _translate unless in-process JSC was explicitly chosen.
        self.node = safe_which("node") if backend != "jsc" and (not self.jsc or not want_jsc_only) else None
        # Board calls run in the jsc helper when it is available (JIT); scripts keep their sandbox.
        self.cli = jsc_cli_path() if backend in (None, "jsc-cli") else None
        self.cli_worker = None
        self.worker = None
        self.generation = 0  # Changes whenever a fresh worker discards the JavaScript state.
        self.comparison_loaded = False
        if not self.jsc and not self.node:
            raise ValueError("Board checks need system JavaScriptCore (included with macOS), JavaScriptCoreGTK, or Node.js 18+ in PATH.")

    @property
    def backend(self):
        return "jsc-cli" if self.cli else "jsc" if self.jsc else "node"

    def close(self):
        if self.jsc:
            self.jsc.close()
        self.stop_worker()
        self.stop_cli()

    def stop_cli(self, kill=False):
        if self.cli_worker is not None:
            (self.cli_worker.kill if kill else self.cli_worker.close)()
            self.cli_worker = None
            self.comparison_loaded = False

    def stop_worker(self):
        if self.worker is not None:
            try:
                self.worker.stdin.close()
            except OSError:
                pass
            try:
                self.worker.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.worker.kill()
                self.worker.wait()
            self.worker.stdout.close()
            self.worker = None
        self.comparison_loaded = False

    def alive(self):
        return self.jsc is not None or self.worker is not None and self.worker.poll() is None

    def has_comparison(self):
        return self.comparison_loaded and self.alive()

    # ------------------------------------------------------------ inspections
    def report(self, tool, document, library, project_rules=None, signals=None):
        payload = {"tool":tool, "document":document, "library":library, "projectRules":project_rules, "signals":signals}
        try:
            return self.run(payload)
        except WorkerStopped:
            return self.run(payload)

    def load_comparison(self, committed, saved):
        self.comparison_loaded = False
        encoding = json.detect_encoding(saved)
        if encoding != "utf-8":
            saved = saved.decode(encoding).encode("utf-8")
        elif not saved.isascii():
            saved.decode("utf-8")  # Reject malformed Unicode before either runtime consumes it.
        if b"\0" in saved or "\0" in committed:
            raise ValueError("Invalid project JSON.")
        committed_bytes = committed.encode("utf-8")
        if committed_bytes == saved:
            self.run({"tool":"load_git_comparison", "identical":True}, saved)
        else:
            self.run({"tool":"load_git_comparison"}, committed_bytes, saved)
        if self.jsc and len(saved) + len(committed) >= 2**20:
            self.jsc.collect()
        self.comparison_loaded = True

    def clear_comparison(self):
        if self.has_comparison():
            try:
                self.run({"tool":"clear_git_comparison"})
            except WorkerStopped:
                pass  # Termination also discards the heap.
        self.comparison_loaded = False

    def revision_page(self, options):
        return self.run({"tool":"compare_git_head", "options":options})

    def run(self, payload, *snapshots):
        text = self.call("WaffleBoardReport", ("board-runner",), payload, *snapshots,
                         retry=payload["tool"] != "compare_git_head", timeout=REPORT_TIMEOUT, memory=REPORT_MEMORY)
        return json.loads(text)

    # ------------------------------------------------------------ automation
    def headless(self, op, args=None, body=None, modules=(), timeout=None, memory=None):
        """Call WaffleHeadless. Returns (header, body or None)."""
        payload = {"op":op, "args":args or {}}
        parts = (body if isinstance(body, bytes) else body.encode("utf-8"),) if body is not None else ()
        if any(b"\0" in part for part in parts):
            raise ValueError("Invalid project JSON.")
        text = self.call("WaffleHeadless", ("headless", "core") + tuple(modules), payload, *parts, timeout=timeout, retry=True, memory=memory)
        head, raw = _split(text)
        if isinstance(head, dict) and (wanted := head.get("followModules")):
            # Nothing was done yet: what follows the edit has to load first.
            if set(wanted) <= set(modules):
                raise ValueError("What follows this edit could not be loaded: " + ", ".join(wanted) + ".")
            return self.headless(op, args, body, modules=(*modules, *wanted), timeout=timeout, memory=memory)
        if isinstance(head, dict) and (requested := head.pop("settlementModules", None)):
            deadline = time.monotonic() + (timeout or 60)
            while True:
                result, _ = self.headless("settlement", modules=requested, timeout=timeout, memory=memory)
                if result.get("error"):
                    raise ValueError(result["error"])
                if not result.get("pendingNumeric"):
                    break
                if time.monotonic() >= deadline:
                    self.headless("settlement", {"cancel": True}, timeout=timeout, memory=memory)
                    raise TimeoutError("Numeric field updates exceeded the operation time limit.")
                time.sleep(0.001)
        return head, raw

    def performance_control(self, action, outcome=None, *, projection="shareable"):
        if action == "start" and self.jsc and not self.cli:
            self.jsc.ensure(("headless",))
            self.jsc.install_diagnostics_clock()
        text = self.call("WaffleHeadlessDiagnostics", ("diagnostics",), {"action": action, "outcome": outcome, "projection": projection},
                         timeout=5, retry=True)
        return json.loads(text)

    def collect(self):
        if self.jsc:
            self.jsc.collect()

    def call(self, entry, modules, payload, *parts, timeout=None, retry=False, memory=None):
        if self.cli:
            return self.call_cli(entry, modules, payload, parts, timeout, memory)
        if self.jsc:
            self.jsc.ensure(modules)
            header = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
            try:
                return self.jsc.run((header, *parts), entry, timeout, memory)
            except ToolLimit:
                # A terminated call can leave half-built state: start over with a fresh context.
                self.jsc.close()
                self.jsc = JavaScriptCore(self.lib, ())
                self.generation += 1
                self.comparison_loaded = False
                raise
        files = [str(path) for name, path in resolve(modules) if name not in NODE_OWN]
        if self.worker is None or self.worker.poll() is not None:
            self.stop_worker()
            if not retry:
                raise WorkerStopped("The design inspection process stopped.")
            self.worker = subprocess.Popen([self.node, "--expose-gc", str(MODULES["headless"][0]), "--stdio"], stdin=subprocess.PIPE,
                                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=_NO_WINDOW)
            self.generation += 1
        header = json.dumps(dict(payload, entry=entry, modules=files), ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
        reply = self._exchange(self.worker, (header, *parts), timeout)
        return reply

    def call_cli(self, entry, modules, payload, parts, timeout, memory):
        # The same strings the in-process context receives: an ASCII JSON header, then UTF-8 parts.
        for part in parts:
            try:
                part.decode("utf-8")
            except UnicodeDecodeError:
                raise ValueError("Expected a UTF-8 project file.") from None
        files = [str(path) for name, path in resolve(modules)]
        header = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if self.cli_worker is None or not self.cli_worker.alive():
            if self.cli_worker is not None:
                self.stop_cli(kill=True)
            self.cli_worker = CliWorker(self.cli)
            self.generation += 1
        try:
            return self.cli_worker.call(files, entry, (header, *parts), timeout, memory)
        except (ToolLimit, WorkerStopped):
            # A stopped call can leave half-built state: the next call starts a fresh process.
            self.stop_cli(kill=True)
            raise

    @staticmethod
    def _read_node_reply(worker, timeout):
        if not timeout:
            return worker.stdout.readline()
        # Windows select() accepts sockets only. A blocking reader also lets the
        # deadline cover the whole line when the worker sends a partial response.
        from queue import Empty, SimpleQueue
        from threading import Thread

        reply = SimpleQueue()

        def read():
            try:
                reply.put(worker.stdout.readline())
            except Exception as error:
                reply.put(error)

        reader = Thread(target=read, daemon=True)
        reader.start()
        try:
            line = reply.get(timeout=timeout)
        except Empty:
            worker.kill()
            reader.join()
            raise ToolLimit("The operation exceeded its time limit of %g s and was stopped." % timeout) from None
        if isinstance(line, Exception):
            raise line
        return line

    def _exchange(self, worker, parts, timeout=None):
        # Frame raw file bytes separately. JSON files may contain newlines, and
        # quoting the entire project as a JSON string would duplicate its storage.
        header = _frame_header(parts)
        try:
            _write_parts(worker.stdin, (header, *parts))
            line = self._read_node_reply(worker, timeout)
            if not line:
                raise BrokenPipeError()
        except ToolLimit:
            if worker is self.worker:
                self.stop_worker()
            raise
        except OSError:
            if worker is self.worker:
                self.stop_worker()
            raise WorkerStopped("The design inspection process stopped.") from None
        reply = json.loads(line)
        if "error" in reply:
            raise ValueError(reply["error"])
        if "text" in reply:
            return reply["text"]
        return json.dumps(reply["result"])

    def sandbox(self, modules, header, project_text, timeout):
        """Run WaffleHeadlessScript in a short-lived child process and discard it afterwards.

        The child (this file with --script) builds a fresh JavaScriptCore context, arms the
        watchdog for every API call (asynchronous scripts settle in the microtask drain that
        follows each call) and watches its own memory. The parent kills it at a hard
        wall-clock deadline, so no script can hang, exhaust or crash the MCP server.
        """
        # Scripts only run where they are both isolated and stoppable. A JavaScriptCore build without the
        # execution watchdog could spin until the wall-clock kill, and node:vm is not a security boundary
        # (it can reach `process`), so both need an explicit opt-in.
        if self.jsc and not hasattr(self.lib, "JSContextGroupSetExecutionTimeLimit") and os.environ.get("ATRIUM_ALLOW_UNLIMITED_SCRIPTS") != "1":
            raise ValueError("Scripts are disabled: this JavaScriptCore has no execution time limit. "
                             "Set ATRIUM_ALLOW_UNLIMITED_SCRIPTS=1 to run them anyway.")
        if not self.jsc and os.environ.get("ATRIUM_ALLOW_NODE_SCRIPTS") != "1":
            raise ValueError("Scripts are disabled under Node, whose vm module is not a sandbox. Install "
                             "JavaScriptCore (macOS has it; on Linux, libjavascriptcoregtk), or set "
                             "ATRIUM_ALLOW_NODE_SCRIPTS=1 if you trust every project and script you run.")
        if self.jsc:
            request = json.dumps(dict(header, modules=list(modules), timeoutS=float(timeout)), ensure_ascii=True,
                                 separators=(",", ":")).encode("utf-8")
            command = [sys.executable, "-I", str(Path(__file__).resolve()), "--script"]
        else:
            files = [str(path) for name, path in resolve(modules) if name not in NODE_OWN]
            request = json.dumps(dict(header, modules=files, timeoutMs=int(timeout*1000)), ensure_ascii=True).encode("utf-8")
            command = [self.node, *_node_sandbox_flags(self.node), str(MODULES["headless"][0]), "--sandbox"]
        text = _run_child(command, (request, project_text), timeout)
        if self.jsc:
            return _split(text)
        reply = json.loads(text.partition("\n")[0])
        if "error" in reply:
            raise ValueError(reply["error"])
        return _split(reply["text"])

    def translate(self, direction, translator, options, body, timeout, memory, companion=None, output=None,
                  notebook_modules=(), imported=False, cancel_event=None):
        """Run the shared translator against data in a disposable JS worker."""
        entries = [entry for entry in translator_table() if entry[direction] and (translator is None or entry["id"] == translator)]
        if not entries:
            raise ValueError("Translator %r does not support %s. See list_translators." % (translator, direction))
        modules = translator_modules(entries, direction) + tuple(notebook_modules)
        if imported:
            modules += ("import-export",)
        is_lib_export = ((translator == "altium" and options.get("scope") in ("schlib", "pcblib", "libraries")) or
                         (translator == "kicad" and options.get("scope") in ("kicad-sym", "kicad-mod", "symlib", "modlib", "libraries")))
        if direction == "export" and translator in ("kicad", "altium") and options.get("pageMode") == "frames" and not is_lib_export:
            modules += ("frame-conversion",)
        request = {"op": "translate", "args": {"direction": direction, "translator": translator, "options": options, "imported": imported}}
        return self._translate(request, modules, body, timeout, memory, companion, output, cancel_event)

    def translated_job(self, options, body, timeout, memory, output, notebook_modules=(), translator_ids=None):
        # An older plan without translator IDs still loads the full set of permitted exporters.
        selected = None if translator_ids is None else set(translator_ids)
        odb_needed = options.get("odbEnabled") is not False and options.get("odbNeeded") is True
        entries = [entry for entry in translator_table() if entry["export"]
                   and (selected is None or entry["id"] in selected)
                   and (entry["id"] != "odb" or odb_needed)]
        modules = translator_modules(entries, "export") + ("output-jobs", "drc-waivers", "print") + tuple(notebook_modules)
        return self._translate({"op": "translated_job", "args": options}, modules, body, timeout, memory, None, output)

    def _translate(self, request, modules, body, timeout, memory, companion, output, cancel_event=None):
        request["streamOutput"] = output is not None
        if request.get("args", {}).get("direction") == "import":
            request["args"]["inPieces"] = True  # The child writes the project's text a piece at a time.
        if self.node:
            request["modules"] = [str(path) for name, path in resolve(modules) if name not in NODE_OWN]
            command = [self.node, "--expose-gc", *_node_sandbox_flags(self.node, memory), str(MODULES["headless"][0]), "--translate"]
        else:
            request.update(modules=modules, timeoutS=timeout, memory=memory, memoryHint=_memory_hint(memory))
            if request.get("args", {}).get("direction") == "import":
                request["inputs"], body = _input_pieces(body)
            command = [sys.executable, "-I", str(Path(__file__).resolve()), "--translate"]
        head = json.dumps(request, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
        parts = (head, body) if companion is None else (head, body, companion)
        response, data = _split(_run_child(command, parts, timeout, task="translation", output=output,
                                           cancel_event=cancel_event, memory=memory if self.node else None,
                                           guarded=None if self.node else memory))
        if output is None:
            return response, data
        for file in response["files"]:
            length = output.read(4)
            if len(length) != 4:
                raise ValueError("The translation ended before returning complete files.")
            file["length"], = struct.unpack("<I", length)
            file["start"] = output.tell()
            output.seek(file["length"], os.SEEK_CUR)
        end = output.tell()
        if end != output.seek(0, os.SEEK_END):
            raise ValueError("The translation ended before returning complete files.")
        return response, None


SCRIPT_GRACE = 2.0           # Seconds past a script's limit before its process is killed.
SCRIPT_MEMORY = 1 << 30      # Peak resident bytes a script process may reach.


def _frame_header(parts=None, *, stream=None):
    """Pack or unpack the little-endian three-slot stdio header. Lengths are byte counts."""
    if stream is not None:
        return struct.unpack("<3I", stream.read(12))
    lengths = [len(part) for part in parts]
    if any(length > 0xffffffff for length in lengths):
        raise ValueError("This project exceeds the JavaScript runtime input size.")
    return struct.pack("<3I", *(lengths + [0]*(3-len(lengths))))


def _frames(parts):
    return _frame_header(parts) + b"".join(parts)


if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from pipe_io import write_parts as _write_parts


def _communicate_parts(process, parts, timeout):
    """Stream framed parts via writev(2) on a feeder thread while communicate() reads stdout."""
    from threading import Thread
    header = _frame_header(parts)
    stdin, process.stdin = process.stdin, None

    def feed():
        try:
            _write_parts(stdin, (header, *parts))
        except OSError:
            pass
        finally:
            try:
                stdin.close()
            except OSError:
                pass

    feeder = Thread(target=feed, daemon=True)
    feeder.start()
    try:
        out, _ = process.communicate(timeout=timeout)
        return out
    finally:
        if process.poll() is not None:
            feeder.join(timeout=1.0)


class TranslationCancelled(ValueError):
    code = "cancelled"


def _child_error(text):
    """The reason a child wrote at the end of an answer it could not finish, or None."""
    try:
        reason = json.loads(text[text.rindex('{"error":'):])
    except ValueError:
        return None
    return reason["error"] if set(reason) == {"error"} else None


def _run_child(command, parts, timeout, task="script", output=None, cancel_event=None, memory=None, env=None, guarded=None):
    """Run with a hard deadline (and optional RSS limit). Return stdout text, or just its header if files are spooled.

    `guarded` is the limit a child holds itself to (_memory_guard): its exit status tells of it wherever its answer stopped."""
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE if output is None else output, stderr=subprocess.DEVNULL,
                               start_new_session=True, env=env, creationflags=_NO_WINDOW)

    def kill_tree():
        try:
            if hasattr(os, "killpg") and process.pid and process.pid > 0:
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
        except (ProcessLookupError, PermissionError):
            try:
                process.kill()
            except ProcessLookupError:
                pass
    finished = None
    oom = None
    if cancel_event is not None or memory is not None:
        from threading import Event, Thread
        finished = Event()
        oom = Event()
        def monitor():
            while not finished.wait(0.02):
                if cancel_event is not None and cancel_event.is_set():
                    kill_tree()
                    return
                if memory is not None:
                    rss = _resident(process.pid)
                    if rss is not None and rss > memory:
                        oom.set()
                        kill_tree()
                        return
        Thread(target=monitor, daemon=True).start()
    try:
        out = _communicate_parts(process, parts, timeout + SCRIPT_GRACE)
    except subprocess.TimeoutExpired:
        kill_tree()
        process.communicate()
        raise ValueError("The %s exceeded its time limit of %g s and its process was stopped." % (task, timeout)) from None
    except BaseException:
        kill_tree()
        process.communicate()
        raise
    finally:
        if finished is not None:
            finished.set()
    if cancel_event is not None and cancel_event.is_set():
        raise TranslationCancelled("Import cancelled before the destination was published.")
    if oom is not None and oom.is_set() or guarded is not None and process.returncode == GUARD_EXIT:
        limit = memory if guarded is None else guarded
        raise ValueError("The %s used more than %d MB of memory and was stopped." % (task, limit >> 20) + _memory_hint(limit))
    if output is not None:
        output.seek(0)
        out = output.readline()
    if not out:
        raise ValueError("The %s process stopped unexpectedly (exit status %s)." % (task, process.returncode))
    text = out.decode("utf-8", "surrogatepass")
    try:
        head = json.loads(text.partition("\n")[0])
    except ValueError:  # The first line is sent in pieces too, and the child stopped within it.
        head = None
    if head is not None and set(head) == {"error"}:
        raise ValueError(head["error"])
    if head is None or task == "translation" and process.returncode:
        raise ValueError(_child_error(text) or "The %s process stopped before returning complete results." % task)
    return text


def _node_permission_flag(version_text):
    """Return Node's permission flag for version_text (--permission landed in 22.13.0 and 23.5.0)."""
    match = re.match(r"^v?(\d+)(?:\.(\d+))?", version_text.strip())
    if not match:
        return None
    major, minor = int(match.group(1)), int(match.group(2) or 0)
    if (major, minor) >= (23, 5) or (major == 22 and minor >= 13):
        return "--permission"
    if major >= 20:
        return "--experimental-permission"
    return None


@lru_cache(maxsize=8)
def _node_version(node):
    try:
        return subprocess.run([node, "-p", "process.versions.node"], capture_output=True, text=True, timeout=10,
                              creationflags=_NO_WINDOW).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def _node_major(node):
    version = _node_version(node)
    try:
        return int(version.lstrip("v").split(".")[0]) if version else None
    except ValueError:
        return None


@lru_cache(maxsize=16)
def _node_sandbox_flags(node, memory=SCRIPT_MEMORY, allow_child_process=False):
    """Node's permission model: no child processes (unless opted in), workers, native addons or writes; reads only the app."""
    flags = ["--max-old-space-size=%d" % (memory >> 20)]
    version = _node_version(node)
    permission = _node_permission_flag(version) if version else None
    if permission:
        flags += [permission, "--allow-fs-read=" + str(APP), "--allow-fs-read=" + str(HERE)]
        if allow_child_process:
            flags.append("--allow-child-process")
    return flags


GUARD_EXIT = 3               # A child's exit status when _memory_guard stopped it.


def _memory_guard(limit, task="script", hint=""):
    """Stop this process once its peak resident memory passes `limit` bytes."""
    import threading
    error = "The %s used more than %d MB of memory and was stopped." % (task, limit >> 20) + hint
    result = {"log": [], "error": error, "result": None} if task == "script" else {"error": error}
    message = json.dumps(result).encode("ascii") + b"\n"

    def watch():
        while True:
            time.sleep(0.05)
            if _peak_rss() > limit:
                os.write(1, message)
                os._exit(GUARD_EXIT)
    threading.Thread(target=watch, daemon=True).start()


def _script_child():
    """`board_runner.py --script`: run one headless script under JavaScriptCore and print the result."""
    _memory_guard(SCRIPT_MEMORY)
    stream = sys.stdin.buffer
    lengths = _frame_header(stream=stream)
    parts = [stream.read(length) for length in lengths if length]
    request = json.loads(parts[0])
    modules, timeout = tuple(request.pop("modules")), float(request.pop("timeoutS"))
    payload = json.dumps(request, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    deadline = time.monotonic() + timeout
    try:
        lib = load_jsc()
        if lib is None:
            raise ValueError("JavaScriptCore is unavailable.")
        context = JavaScriptCore(lib, ("headless",) + modules)
        try:
            context.function("WaffleHeadlessScript")
            context.function("WaffleHeadlessScriptTake")
            if context.timer:
                context.arm(timeout)
            head, body = _split(context.run((payload, parts[1]), "WaffleHeadlessScript"))
            for _ in range(1000):
                if "pending" not in head or time.monotonic() >= deadline:
                    break
                head, body = _split(context.run((str(head["pending"]).encode(),), "WaffleHeadlessScriptTake"))
        finally:
            context.close()
        if "pending" in head:
            head, body = {"log": [], "error": "The script did not finish within its time limit. Headless scripts cannot wait on timers.", "result": None}, None
    except ValueError as error:
        head, body = ({"log": [], "error": str(error), "result": None} if "time limit" in str(error) else {"error": str(error)}), None
    head_bytes = json.dumps(head, ensure_ascii=True).encode("ascii")
    out_parts = (head_bytes, b"\n", body.encode("utf-8", "surrogatepass")) if body is not None else (head_bytes,)
    _write_parts(sys.stdout.buffer, out_parts)


def _input_pieces(body):
    """An import's files without their base64 text, each with that text's length, and the texts as one body.

    The in-process child reads a large source a piece at a time from it, and never holds the text."""
    spans = [match.span(1) for match in re.finditer(rb'"data"\s*:\s*"([^"\\]*)"', body)]
    edges = [0, *(at for span in spans for at in span), len(body)]
    files = json.loads(b"".join(body[start:end] for start, end in zip(edges[::2], edges[1::2])))
    if len(files) != len(spans):
        raise ValueError("Each design file needs its data.")
    for file, (start, end) in zip(files, spans):
        del file["data"]
        file["length"], file["size"] = end - start, (end - start) // 4 * 3 - body[max(start, end - 2):end].count(b"=")
    return files, memoryview(body)[slice(*spans[0])] if len(spans) == 1 else b"".join(body[start:end] for start, end in spans)


def _read_inputs(context, stream, files, timeout):
    """Give the child's scripts an import's files (headless.js translateInput), decoded 1 MB of base64 at a time."""
    for file in files:
        left, size, at = file.pop("length"), file.pop("size"), 0
        data, address = context.byte_array(size)
        while left:
            piece = stream.read(min(left, 1 << 20))
            raw = binascii.a2b_base64(piece)
            if not raw or at + len(raw) > size:
                raise ValueError("The design file is damaged.")
            c.memmove(address + at, raw, len(raw))
            left, at = left - len(piece), at + len(raw)
        context.run((json.dumps({"op": "translate_input", "args": {"file": file}}).encode("ascii"), data), "WaffleHeadless", timeout=timeout)
        context.lib.JSValueUnprotect(context.context, data)


def _translate_child():
    stream = sys.stdin.buffer
    header_size, body_size, companion_size = _frame_header(stream=stream)
    request = json.loads(stream.read(header_size))
    modules, timeout, memory = tuple(request.pop("modules")), request.pop("timeoutS"), request.pop("memory")
    inputs = request.pop("inputs", None)
    _memory_guard(memory, task="translation", hint=request.pop("memoryHint", ""))
    success = False
    try:
        lib = load_jsc()
        if lib is None:
            raise ValueError("JavaScriptCore is unavailable.")
        context = JavaScriptCore(lib, modules)
        try:
            header = json.dumps(request, ensure_ascii=True, separators=(",", ":")).encode("ascii")
            imports = inputs is not None
            if imports:
                context.expose_gc()
                _read_inputs(context, stream, inputs, timeout)
                context.evaluate("globalThis.gc?.()")
                parts = (header,)
            else:
                parts = (header, stream.read(body_size))
            if companion_size:
                parts += (stream.read(companion_size),)
            out = context.run(parts, "WaffleHeadless", timeout=timeout)
            if request["streamOutput"]:
                result = json.loads(out)
                stream_out = sys.stdout.buffer
                _write_parts(stream_out, (out.encode("utf-8"), b"\n"))
                del parts, out
                for index, file in enumerate(result["files"]):
                    query = json.dumps({"op": "translated_file", "args": {"index": index}}).encode("ascii")
                    _, data = _split(context.run((query,), "WaffleHeadless", timeout=timeout))
                    raw = data.encode("latin-1" if file["binary"] else "utf-8")
                    _write_parts(stream_out, (struct.pack("<I", len(raw)), raw))
                    del data, raw
                return
            if imports:
                sent = 0
                while out := _split(context.run((b'{"op":"translated_text"}',), "WaffleHeadless", timeout=timeout))[1]:
                    _write_parts(sys.stdout.buffer, (out.encode("utf-8", "surrogatepass"),))
                    sent += len(out)
                    if sent >= 16 << 20:  # The text sent is garbage: reuse its memory for the rest.
                        sent = 0
                        context.evaluate("globalThis.gc?.()")
                return
            success = True
        finally:
            context.close()
    except ToolLimit:
        out = json.dumps({"error": "The translation exceeded its time limit of %g s and was stopped." % timeout})
    except ValueError as error:
        out = json.dumps({"error": str(error)})
    sys.stdout.buffer.write(out.encode("utf-8", "surrogatepass"))
    if not success:
        raise SystemExit(1)


if __name__ == "__main__":
    if sys.argv[1:] == ["--script"]:
        _script_child()
    elif sys.argv[1:] == ["--translate"]:
        _translate_child()
