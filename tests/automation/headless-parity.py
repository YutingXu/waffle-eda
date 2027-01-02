"""Headless parity: every editor menu/key action has a headless path, and every run_command works.

1. The inventory (scripts/headless-inventory.py) maps every action to run_command, an MCP
   tool, or an explicit interactive-only justification; docs/headless-parity.* are current.
2. Every mapped command and tool exists; command schemas are strict.
3. A smoke run of every run_command (and alias) over the sample project through the CLI.

Run: python3 tests/automation/headless-parity.py
"""
from functools import lru_cache
import importlib.util
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import authored_files, ensure_native_host, read_design, revision, write_design

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
SERVER = ROOT / "mcp" / "server.py"
sys.path.insert(0, str(ROOT / "mcp"))
import commands as C  # noqa: E402
from board_runner import JavaScriptCore, MODULES, load_jsc, resolve, safe_which


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


INVENTORY = load("headless_inventory", ROOT / "scripts" / "headless-inventory.py")


def worker_contract():
    script = """
        (() => {
            const worker = globalThis.WaffleCommandsHeadless;
            // These arguments select the edit path of the conditional commands.
            const editArgs = {replacement:"", action:"remove", size:"A4", changes:[], colours:{}};
            return JSON.stringify({
                kinds: Object.fromEntries(worker.names().map(name => [name, worker.kind(name, editArgs)])),
                unknown: ["constructor", "insert-palette"].map(name => worker.kind(name, {})),
                inspections: [worker.kind("find_replace", {}), worker.kind("stitch_vias", {action:"status"}), worker.kind("sheet_setup", {}), worker.kind("flex_setup", {}), worker.kind("net_colours", {})],
                sheetSizes: globalThis.WaffleSchAppearance.sheetSizes.map(size => size.name)
            });
        })()
    """
    modules = ("commands-headless", "sch-appearance")
    lib = load_jsc()
    if lib:
        js = JavaScriptCore(lib, modules)
        try:
            raw = js.value_text(js.evaluate(script))
        finally:
            js.close()
    else:
        node = safe_which("node")
        if not node:
            raise RuntimeError("JavaScriptCore or Node is required to inspect headless commands.")
        imports = "\n".join(f"require({json.dumps(str(file))});" for _, file in resolve(modules))
        raw = subprocess.check_output([node, "-"], input=imports + f"\nprocess.stdout.write({script});",
                                      encoding="utf-8", timeout=10)
    return json.loads(raw)


class Inventory(unittest.TestCase):
    def test_every_action_is_mapped_and_docs_are_current(self):
        rows = INVENTORY.inventory()
        missing = [r["action"] for r in rows if r["status"] == "missing"]
        self.assertEqual(missing, [], "Map these actions in mcp/commands.py COVERAGE (headless path or interactive-only reason).")
        self.assertGreater(len(rows), 200)
        for r in rows:
            if r["status"] == "interactive":
                self.assertGreater(len(r["reason"]), 20, r["action"])
        run = subprocess.run([sys.executable, "-B", str(ROOT / "scripts" / "headless-inventory.py"), "--check"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_menu_actions_from_index_html_are_all_found(self):
        html = (ROOT / "app" / "index.html").read_text(encoding="utf-8")
        import re
        actions = set(re.findall(r'data-action="([^"]+)"', html)) - {"close-dialog"}
        found = {r["action"] for r in INVENTORY.inventory()}
        self.assertLessEqual(actions, found)

    def test_collaboration_menu_is_discovered(self):
        rows = {r["action"]: r for r in INVENTORY.inventory()}
        for action, label in (("collab-status", "Collaboration…"),
                              ("collab-ask", "Ask to edit document"),
                              ("collab-release", "Release document lock")):
            with self.subTest(action=action):
                self.assertTrue(action in rows, f"{action} is absent from the action inventory")
                self.assertIn(label, rows[action]["labels"])
                self.assertIn("project", rows[action]["menus"])
                self.assertEqual(rows[action]["status"], "interactive")

    def test_nested_registration_uses_first_party_source_paths(self):
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder)
            for relative, action in (("design/checks/menu.js", "nested-menu"),
                                     ("extensions/host/menu.js", "extension-host-action"),
                                     ("vendor/tool.js", "vendor-action"),
                                     ("extensions/bundled.js", "bundled-action"),
                                     ("extensions/packages/example/tool.js", "extension-action"),
                                     ("design/checks/commands-headless.js", "headless-action"),
                                     ("design/checks/lint-worker-source.js", "worker-action")):
                file = app / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(f'host.registerAction("{action}", run);', encoding="utf-8")
            rows = {}
            with patch.object(INVENTORY, "APP", app):
                INVENTORY.scan_js(rows)
            self.assertEqual(set(rows), {"nested-menu", "extension-host-action"})
            self.assertEqual(rows["nested-menu"]["sources"], ["design/checks/menu.js registerAction"])

    def test_targets_exist_and_schemas_are_strict(self):
        for name, spec in C.COMMANDS.items():
            for m in spec["modules"]:
                self.assertIn(m, MODULES, name)
            schema = C.schema(name, None)
            for branch in [schema] + schema.get("anyOf", []) + schema.get("oneOf", []):  # what it requires, and what it needs one of
                for key in [*branch["required"], *branch.get("properties", {})]:
                    self.assertIn(key, spec["props"], name)
        # Every tool the server can list, from a fresh interpreter: importing the server here would add its modules to MODULES.
        tools = json.loads(subprocess.check_output([sys.executable, "-B", "-c", "import json, sys; sys.path.insert(0, sys.argv[1]); import server; "
                                                    "print(json.dumps([*server.Server(None).automation.tools, *(t[0] for t in server.TOOLS)]))",
                                                    str(SERVER.parent)], text=True, timeout=60))
        for action, (status, target) in ((a, v) for a, v in C.COVERAGE.items() if v[0] != "interactive"):
            self.assertIn(target, C.COMMANDS if status == "command" else tools, action)
        self.assertFalse(set(C.COMMANDS) & set(C.ALIASES))

    def test_each_engine_module_is_registered_once(self):
        # board_runner.ModuleTable raises on a second entry for a name, whatever route it arrives by (#218 via_fence,
        # #239 propose_planes lost ipc2152). So import every MCP module, in both orders, in a fresh interpreter, and
        # register every Butter adapter's table as module_plan does. The table cannot see a key repeated inside one
        # dict display (Python keeps the last), so that is checked in the source (pyflakes F601).
        import ast
        names = sorted(f.stem for f in (ROOT / "mcp").glob("*.py"))
        script = (
            "import importlib, sys\n"
            "sys.path[:0] = sys.argv[1:3]\n"
            "import board_runner, butter_commands\n"
            "for name in sys.argv[3:]:\n"
            "    table = getattr(importlib.import_module(name), 'MODULES', None)\n"
            "    if name.startswith('butter_') and isinstance(table, dict) and table is not board_runner.MODULES:\n"
            "        for key, entry in table.items():\n"
            "            butter_commands._register(key, entry)\n"
        )
        for order in (names, names[::-1]):
            run = subprocess.run([sys.executable, "-B", "-c", script, str(ROOT / "mcp"), str(ROOT / "native"), *order],
                                 capture_output=True, text=True, timeout=120)
            self.assertEqual(run.returncode, 0, run.stderr[-2000:])
        repeated = []
        for f in sorted((ROOT / "mcp").glob("*.py")):
            for node in ast.walk(ast.parse(f.read_text(encoding="utf-8"))):
                if isinstance(node, ast.Dict):
                    keys = [k.value for k in node.keys if isinstance(k, ast.Constant)]
                    repeated += [f"{f.name}:{node.lineno} {k!r}" for k in sorted(set(keys), key=str) if keys.count(k) > 1]
        self.assertEqual(repeated, [])
        with self.assertRaisesRegex(KeyError, "registered twice"):
            MODULES["model"] = MODULES["model"]
        self.assertIn("ipc2152", MODULES["calculators"][1], "track width and via current calculators need IPC-2152")

    def test_worker_bundles_hold_what_each_file_requires(self):
        # A file registered under two names loads twice in one run, and a second name can drop the first one's
        # dependencies. A worker and a run_command run their files with no require, so every file that one of them requires
        # under Node, at the top or in a function, must be in the same set (pdf-fonts.js without truetype.js decoded no
        # Altium TrueType text; a release froze no design with a table; route_gloss failed on a board with a polygon).
        names = {}
        for name, (path, _, _) in MODULES.items():
            if path is not None:
                names.setdefault(Path(path).resolve(), []).append(name)
        self.assertEqual({str(p): n for p, n in names.items() if len(n) > 1}, {})
        with patch.object(sys, "path", [str(ROOT / "scripts"), *sys.path]):
            worker = load("bundle_worker_script", ROOT / "scripts" / "bundle-worker.py")
        app = (ROOT / "app").resolve()
        call = re.compile(r'\brequire\("(\.[^"]+)"\)')

        @lru_cache(maxsize=None)
        def required(source):
            found = {source.parent.joinpath(target if target.endswith(".js") else target + ".js").resolve()
                     for target in call.findall(source.read_text(encoding="utf-8"))}
            self.assertEqual([str(file) for file in found if not file.is_file()], [], f"{source} requires files that do not exist")
            return {file for file in found if app in file.parents and file.relative_to(app).as_posix() not in worker.OMIT}

        for source in names:
            if app in source.parents and source.is_file():
                required(source)
        table = json.loads((app / "translator-worker-modules.js").read_text(encoding="utf-8").split(" = ", 1)[1].rstrip(";\n"))
        loads = [{((ROOT if file.startswith("mcp/") else app) / file).resolve() for file in files}  # (the agent's draft runs two files of the server)
                 for files in table.values()]
        loads += [{path.resolve() for _, path in resolve(("headless", "core", *spec["modules"]))} for spec in C.COMMANDS.values()]
        missing = {(source.name, need.name) for files in loads for source in files for need in required(source) - files}
        # What a set may lack, and why nothing there asks for it.
        self.assertEqual(missing, {
            # Only a dimension's text strokes, which only resolved-geometry.js, fab-outputs.js, kicad-export.js and dxf.js ask for
            # (the export_dxf command runs in the set of the translators, which has it).
            # It would add four files (about 113 KB) to the pour worker and seven other bundles.
            ("pcb-draw.js", "pcb-text.js"),
            # Filled shapes with cutouts. All who draw them (artworkInk) name geometry-material.js, which itself needs the curves.
            ("resolved-geometry-curves.js", "geometry-material.js"),
            # A project with board revisions. What works on them names revision-store.js, which itself needs the format; an import has none.
            ("format-2-model.js", "revision-store.js"),
            # A scope on the length of a whole net. Only the DRC asks rules of whole nets, and it names length-tuning.js (238 KB).
            ("rules.js", "length-tuning.js"),
            # The whole check of a board (checkBoard). All who run it name drc-pours.js, and it throws without.
            ("rules.js", "drc-pours.js"),
            # The page's live refill, which starts the worker. The worker loads the file when it is told to (ensureServices).
            ("polygon-pour.js", "length-tuning.js"),
            # Stored fills, zone cutouts and pads of several shapes. The library scan only indexes footprints; reading one there
            # (readFootprint) would lose such pads without this file.
            ("import-kicad.js", "polygon-pour.js"),
            # Hints under a search field of the page.
            ("query-filter.js", "query-lint.js"),
            # The page's loader, from which Node learns the files of the outputs. The sets of step-export.js hold those.
            ("step-export.js", "lazy.js"),
        })

    def test_modules_that_flip_copper_load_the_layer_stack(self):
        def loaded(name, seen):
            if name not in seen:
                seen.add(name)
                for need in MODULES[name][1]:
                    loaded(need, seen)
            return seen
        for command in ("rotate", "flip_side", "swap_components", "swap_footprint"):
            modules = set()
            for name in C.COMMANDS[command]["modules"]:
                loaded(name, modules)
            self.assertIn("stackup", modules, command)

    def test_board_edits_run_from_the_kernel_without_the_editor_file(self):
        for command in ("align", "distribute", "align_to_grid", "make_array", "rotate", "flip_side", "set_locked", "union", "swap_components", "room"):
            modules = {name for name, _ in resolve(C.COMMANDS[command]["modules"])}
            self.assertIn("board-edit", modules, command)
            self.assertNotIn("pcb-edit", modules, command)

    def test_rotate_says_what_it_does_on_a_sheet(self):
        # tests/schematic/sch-transform.cjs checks the turn itself.
        self.assertRegex(C.COMMANDS["rotate"]["description"], r"default 90 degrees clockwise.*on a sheet the selection turns as one about its centre")

    def test_loaded_worker_contract_matches_python_handlers_and_policy(self):
        worker = worker_contract()
        self.assertEqual(worker["kinds"], {name: spec["kind"] for name, spec in C.COMMANDS.items()})
        self.assertEqual(worker["unknown"], [None, None])
        self.assertEqual(worker["inspections"], ["read"] * 5)
        # The paper sizes sheet_setup and add_document offer are the ones the sheet appearance owns.
        self.assertEqual(C.SHEET_SIZES, worker["sheetSizes"])

    def test_editor_session_actions_are_interactive(self):
        for action in ("collab-live", "show-problems", "components-panel", "input-diagnostics", "frame-monitor"):
            self.assertEqual(C.coverage(action)["status"], "interactive", action)


def sample_project():
    return load("mcp_tests", ROOT / "tests/automation/mcp.py").sample_project()


class Smoke(unittest.TestCase):
    """Every run_command over the sample project through the CLI."""
    @classmethod
    def setUpClass(cls):
        ensure_native_host()
        design = json.loads(sample_project())
        # A child sheet with a port and a sheet symbol for it, so sync_sheet_entries has work.
        sheet = next(d for d in design["documents"] if d["kind"] == "schematic")
        design["documents"].append({"id": "smoke-child", "kind": "schematic", "name": "Child", "grid": 1.27, "outline": [], "notes": [],
                                    "items": [{"id": "smoke-port", "kind": "port", "text": "SDA", "io": "input", "x": 10, "y": 10}]})
        design["documents"].append({"id": "smoke-extra", "kind": "schematic", "name": "Extra", "grid": 1.27, "outline": [], "notes": [], "items": []})
        sheet["items"].append({"id": "smoke-sheet", "kind": "sheetsymbol", "x": 20, "y": 20, "w": 20, "h": 15, "name": "Child", "sheet": "smoke-child", "entries": []})
        # A room around R1 and C1, so room arrange has work.
        board = next(d for d in design["documents"] if d["kind"] == "pcb")
        board["rooms"] = [{"id": "smoke-room", "name": "Smoke", "points": [[6, 4], [16, 4], [16, 18], [6, 18]], "members": ["b-R1", "b-C1"]}]
        template = tempfile.TemporaryDirectory(prefix="waffle-headless-parity-")
        cls.addClassCleanup(template.cleanup)
        cls.template = Path(template.name)
        manifest = write_design(cls.template / "Sensor.waffle", design)
        cls.fixture = authored_files(cls.template)
        cls.source = revision(manifest)
        cls.pcb = next(d["id"] for d in design["documents"] if d["kind"] == "pcb")
        cls.sch = next(d["id"] for d in design["documents"] if d["kind"] == "schematic")
        cls.tracks = [i["id"] for d in design["documents"] if d["kind"] == "pcb" for i in d["items"] if i["kind"] == "track"]

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        shutil.copytree(self.template, self.dir, dirs_exist_ok=True)
        self.path = self.dir / "Sensor.waffle"

    def cli(self, tool, args, *flags):
        r = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), *flags, "--cli", tool, "--args", json.dumps(args)],
                           capture_output=True, text=True, timeout=120)
        self.assertNotIn("Traceback", r.stderr)
        return r

    def test_cli_omits_editor_session_actions(self):
        listing = self.cli("list_commands", {"detail": "full"})
        self.assertEqual(listing.returncode, 0, listing.stderr)
        editor_actions = {"collab-live", "collab-ask", "collab-release", "collab-status", "show-problems",
                          "components-panel", "input-diagnostics", "frame-monitor"}
        editor_commands = editor_actions | {action.replace("-", "_") for action in editor_actions}
        for command in json.loads(listing.stdout)["commands"]:
            self.assertNotIn(command["command"], editor_commands)
            self.assertTrue(editor_actions.isdisjoint(command["actions"]))

    def cases(self):
        P, S, T = self.pcb, self.sch, self.tracks
        three = {"document_id": P, "designators": ["R1", "C1", "U1"]}
        # (command, args, mode or None, must succeed on the sample)
        return [
            ("select", {"document_id": P, "kinds": ["track"], "net": "GND"}, None, True),
            ("select", {"document_id": P, "kinds": ["parts"], "within": [0, 0, 40, 30], "limit": 5}, None, True),
            ("find_similar", {"document_id": P, "id": "b-R1", "criteria": {"footprint": "same"}}, None, True),
            ("find_replace", {"query": "Input"}, None, True),
            ("find_replace", {"query": "Input", "replacement": "Signal in", "scope": "document", "document_id": S}, "plan", True),
            ("align", dict(three, mode="left"), "plan", True),
            ("distribute", dict(three, axis="x"), "plan", True),
            ("align_to_grid", {"document_id": P, "designators": ["R1"], "grid": 1}, "plan", True),
            ("make_array", {"document_id": P, "designators": ["R1", "R2"], "axis": "x", "pitch": 5}, "plan", True),
            ("rotate", {"document_id": P, "designators": ["R1"]}, "proposal", True),
            ("mirror", {"document_id": S, "designators": ["R2"], "axis": "x"}, "plan", True),
            ("flip_side", {"document_id": P, "designators": ["C2"]}, "plan", True),
            ("set_locked", {"document_id": P, "designators": ["R1"], "locked": True}, "plan", True),
            ("union", {"document_id": P, "designators": ["R1", "C1"], "op": "create"}, "plan", True),
            ("duplicate", {"document_id": P, "designators": ["R1"], "dx": 5}, "plan", True),
            ("add_items", {"document_id": P, "items": [{"kind": "via", "x": 20, "y": 15, "diameter": 0.6, "drill": 0.3, "net": "GND", "layer": "Multi"}]}, "plan", True),
            ("set_values", {"document_id": P, "changes": [{"designator": "R1", "value": "12k", "dnp": True}]}, "plan", True),
            ("sync_sheet_entries", {"document_id": S, "id": "smoke-sheet"}, "plan", True),
            ("sheet_cross_refs", {"action": "update"}, "plan", True),
            ("sheet_cross_refs", {"action": "clear"}, "plan", True),
            ("add_items", {"document_id": S, "items": [
                {"kind": "directive", "x": 60, "y": 10, "directiveKind": "netClass", "netClass": "Power"},
                {"kind": "compilemask", "x": 60, "y": 20, "w": 5, "h": 5}, {"kind": "blanket", "x": 70, "y": 20, "w": 5, "h": 5},
                {"kind": "signalharness", "points": [[60, 40], [70, 40]]},
                {"kind": "harnessconnector", "x": 80, "y": 40, "w": 10, "h": 10, "harnessType": "SPI", "entries": []}]}, "plan", True),
            ("query", {"document_id": P, "expression": "IsComponent Or InNet('GND')"}, None, True),
            ("set_grid", {"document_id": P, "grid": 0.5}, "plan", True),
            ("set_units", {"units": "mil"}, "plan", True),
            ("set_hop_overs", {"document_id": S, "on": True}, "plan", True),
            ("net_colours", {"document_id": S}, None, True),
            ("net_colours", {"document_id": S, "colours": {"GND": "#6fa8dc"}}, "plan", True),
            ("net_colours", {"document_id": P, "colours": {"GND": "#6fa8dc", "OLD": None}}, "plan", True),
            ("add_document", {"kind": "schematic", "name": "Power"}, "plan", True),
            ("sheet_setup", {"document_id": S}, None, True),
            ("sheet_setup", {"document_id": S, "size": "A3", "orientation": "portrait"}, "plan", True),
            ("rename_document", {"document_id": P, "name": "Main board"}, "plan", True),
            ("delete_document", {"document_id": "smoke-extra"}, "plan", True),
            ("rename_project", {"name": "Renamed Smoke"}, "plan", True),
            ("list_variants", {}, None, True),
            ("set_variant", {"variant": None}, "plan", True),
            ("activate_rule_set", {"document_id": P, "name": "JLC 2-layer"}, "plan", True),
            ("teardrops", {"document_id": P, "action": "add"}, "plan", True),
            ("teardrops", {"document_id": P, "action": "remove"}, "plan", True),
            ("stitch_vias", {"document_id": P, "action": "status"}, None, True),
            ("stitch_vias", {"document_id": P, "action": "place", "kind": "edge", "net": "GND"}, "plan", True),
            ("stitch_vias", {"document_id": P, "action": "remove"}, "plan", True),
            ("place_designators", {"document_id": P}, "plan", True),
            ("length_tune", {"document_id": P, "phase": True}, "plan", True),
            ("diffpair_gloss", {"document_id": P, "ids": T[:1]}, "plan", False),  # no differential pairs in the sample
            ("diffpair_retrace", {"document_id": P, "ids": T[:1]}, "plan", False),
            ("route_gloss", {"document_id": P, "ids": T[:1]}, "plan", True),
            ("route_retrace", {"document_id": P, "ids": T[:1], "mode": "push"}, "plan", True),
            ("slide_track", {"document_id": P, "track": T[0], "segment": 0, "offset": 0.1}, "plan", True),
            ("route_tabs", {"document_id": P, "ids": T[:1]}, "plan", False),
            ("rooms_fit", {"document_id": P}, "plan", True),
            ("rooms_lock", {"document_id": P, "locked": True}, "plan", True),
            ("room", {"document_id": P, "action": "add", "name": "Sense", "points": [[0, 0], [30, 0], [30, 20], [0, 20]]}, "plan", True),
            ("room", {"document_id": P, "action": "arrange", "room_id": "Smoke"}, "plan", True),
            ("swap_components", {"document_id": P, "designators": ["R1", "R2"]}, "plan", True),
            ("swap_footprint", {"document_id": P, "designators": ["R1"]}, "plan", True),
            ("export_dxf", {"document_id": P, "layers": ["Silk"]}, None, True),
            ("list_component_classes", {"document_id": P}, None, True),
            ("component_classes", {"document_id": P, "op": "set", "name": "Passives", "designators": ["R1", "R2"]}, "plan", True),
            ("list_dynamic_connectors", {}, None, True),
            ("dynamic_symbol", {"document_id": S, "op": "place", "x": 50, "y": 50}, "plan", True),
            ("hdi_report", {"document_id": P}, None, True),  # hdi-mcp
            ("panel_report", {"document_id": P}, None, True),  # panelisation v2
            ("panel_setup", {"document_id": P, "preset": "frame-mousebite", "params": {"rows": 2, "cols": 2, "spacing_y": 3}}, "plan", True),
            ("hdi_setup", {"document_id": P, "build_up": "none"}, "plan", True),
            ("flex_setup", {"document_id": P}, None, True),
            ("flex_setup", {"document_id": P, "changes": [{"action": "split_region", "line": [[20, 0], [20, 22]]},
                                                          {"action": "add_bend", "line": [[10, 0], [10, 22]]}]}, "plan", True),
            ("hdi_setup", {"document_id": P, "build_up": "2"}, "plan", False),  # the two-layer sample has no room for a build-up
            ("list_revisions", {}, None, True), ("variant_bom", {"variant": None}, None, True),
            ("compare_revisions", {"before": "A"}, None, False),  # the sample has no frozen revision
            ("new_revision", {}, "plan", True), ("set_revision_status", {"revision": "A", "status": "obsolete"}, "plan", False),
            ("publish_interface", {"document_id": P, "name": "Input", "contacts": [{"object": "R1", "pad": "1", "role": "signal"}]}, "plan", True),
            # This sample has no parked draft to open or delete.
            ("switch_revision", {"revision": "A"}, "plan", False), ("delete_revision", {"revision": "A"}, "plan", False),
            ("release_revision", {"notes": "smoke", "overrides": [{"check": c, "reason": "smoke test"} for c in ("drc", "erc", "bom", "variants", "outputs")]}, "plan", True),
            ("variant_edit", {"op": "create", "name": "Lite"}, "plan", True),
            ("board_rule_sets", {"document_id": P, "op": "create", "name": "Fab"}, "plan", True),  # parity-coming-soon
            ("related_components", {"op": "hardware", "document_id": P}, None, True),
            ("related_components", {"op": "add", "part": "std-c", "entry": {"kind": "alternate", "mpn": "C-100N"}}, "plan", True),
            # aliases of existing tools
            ("repour", {}, "proposal", True), ("annotate", {"action": "update"}, "plan", True), ("drc", {"rules": ["width"]}, None, True),
            ("erc", {"limit": 5}, None, True), ("bom", {"formats": ["csv"], "output_dir": "smoke"}, None, True),
            ("via_stubs", {}, None, True), ("drc", {"rules": ["width"]}, "read", True), ("erc", {"limit": 5}, "plan", True),
            ("via_stubs", {}, "read", True), ("delete", {"designators": ["R2"], "document_id": S}, "proposal", True),
        ]

    def test_replicate_layout_turns_channel_rooms(self):
        # The sample's schematic repeated twice: sync adds the second channel and both rooms, and the copy to CH2 takes the
        # turn given for it (or none, as CH2's outline matches no turn of CH1's).
        design = read_design(self.path)
        sheet = next(d for d in design["documents"] if d["kind"] == "schematic")
        design["documents"].insert(0, {"id": "mc-top", "kind": "schematic", "name": "Channels", "grid": 1.27, "outline": [], "notes": [], "items": [
            {"id": "mc-sym", "kind": "sheetsymbol", "x": 0, "y": 0, "w": 20, "h": 15, "name": "Repeat(CH,1,2)", "sheet": sheet["id"], "entries": []}]})
        self.path = self.dir / "channels" / "Channels.waffle"
        write_design(self.path, design)
        base = {"document_id": self.pcb, "sync": True, "reference": "CH1"}
        for given, want in (({"CH2": {"rotation": 90}}, [90, False, "given"]), ({"CH2": {"rotation": 180, "mirror": True}}, [180, True, "given"]), (None, [0, False, "none"])):
            r = self.cli("replicate_layout", dict(base, transforms=given) if given else base)
            self.assertEqual(r.returncode, 0, r.stderr)
            room = json.loads(r.stdout)["rooms"][0]
            self.assertEqual([room["room"], room["rotation"], room["mirror"], room["turn"], room["skipped"]], ["CH2", *want, None])
            self.assertGreater(room["placed"], 0)

    def test_sheet_cross_refs_write_and_clear_generated_references(self):
        # An off-sheet connector on each of two sheets: each gets the other's sheet zone; clear takes them away again.
        design = read_design(self.path)
        sheet = next(d for d in design["documents"] if d["kind"] == "schematic")
        sheet["items"].append({"id": "xr-a", "kind": "offsheet", "text": "CLK", "io": "output", "x": 50, "y": 10})
        design["documents"].append({"id": "xr-b", "kind": "schematic", "name": "B", "grid": 1.27, "outline": [], "notes": [], "items": [
            {"id": "xr-b1", "kind": "offsheet", "text": "CLK", "io": "input", "x": 10, "y": 10}, {"id": "xr-w", "kind": "wire", "points": [[10, 10], [20, 10]]}]})
        self.path = self.dir / "xrefs" / "Sensor.waffle"
        write_design(self.path, design)

        def run(action, mode, *flags):
            r = self.cli("run_command", {"command": "sheet_cross_refs", "mode": mode, "args": {"action": action}}, *flags)
            self.assertEqual(r.returncode, 0, r.stderr)
            return json.loads(r.stdout)
        self.assertEqual(run("clear", "plan")["cleared"], 0)
        self.assertEqual(run("update", "write", "--allow-write")["updated"], 2)
        refs = {i["id"]: i["schPaint"]["crossReferences"] for d in read_design(self.path)["documents"] for i in d["items"] if i["id"] in ("xr-a", "xr-b1")}
        self.assertEqual(sorted(refs), ["xr-a", "xr-b1"])
        self.assertTrue(all(len(v) == 1 and v[0]["generated"] and v[0]["text"].startswith("[") for v in refs.values()), refs)
        self.assertEqual(run("clear", "plan")["cleared"], 2)

    def test_every_command_runs_through_the_cli(self):
        cases = self.cases()
        covered = {c[0] for c in cases}
        self.assertLessEqual(set(C.COMMANDS), covered, "add a smoke case for every command")
        failures = []
        for name, args, mode, must in cases:
            request = {"command": name, "args": args}
            if mode:
                request["mode"] = mode
            r = self.cli("run_command", request)
            if r.returncode == 0:
                out = json.loads(r.stdout)
                if mode == "plan" and name in C.COMMANDS and C.COMMANDS[name]["kind"] == "edit":
                    self.assertEqual(out.get("mode"), "plan", name)
            elif must or not r.stderr.startswith("waffle: "):
                failures.append("%s %s: %s" % (name, json.dumps(args)[:80], r.stderr.strip()[:300]))
        self.assertEqual(failures, [])
        self.assertEqual(authored_files(self.dir), self.fixture, "authored project files stay unchanged without --allow-write")
        outputs = self.dir / "Sensor-outputs"
        self.assertTrue((outputs / "dxf").is_dir())
        for path in self.dir.rglob("*"):
            if path.is_file():
                name = path.relative_to(self.dir)
                self.assertTrue(name.as_posix() in self.fixture or name.parts[0] == outputs.name
                                or name.parts[:2] == (".waffle", "local")
                                or len(name.parts) == 1 and name.suffix == ".waffle-ai", name)

    # What these commands write on a locked object is not the user's edit of it (Waffle.locks in model.js).
    LOCKED_ALLOWED = {"set_locked": "unlocks", "annotate": "automatic", "sync_sheet_entries": "automatic", "sheet_cross_refs": "automatic"}

    def test_edit_commands_keep_locked_objects(self):
        # Every edit command of the smoke table on the sample with every object locked: none changes, and where the same
        # command changes the unlocked sample, the answer says what stopped it. Fields a lock leaves open may change.
        # With every second object locked, the locked ones do not change either.
        design, free = read_design(self.path), self.path
        open_fields = load("mcp_locks", ROOT / "tests/automation/mcp-locks.py").open_fields()
        ids = {i["id"] for d in design["documents"] for i in d["items"]}
        for d in design["documents"]:
            for i in d["items"][1::2]:
                i["locked"] = True
        held = {i["id"] for d in design["documents"] for i in d["items"][1::2]}
        partly = self.dir / "partly" / "Sensor.waffle"
        write_design(partly, design)
        for d in design["documents"]:
            for i in d["items"]:
                i["locked"] = True
        locked = self.dir / "locked" / "Sensor.waffle"
        write_design(locked, design)

        def changed(path, name, args):
            self.path = path
            r = self.cli("run_command", {"command": name, "args": args, "mode": "proposal"})
            file = json.loads(r.stdout).get("proposal_file") if r.returncode == 0 else None
            proposal = json.loads(Path(file).read_text()) if file else {}
            return {c["id"] for c in proposal.get("ops", proposal.get("changes", [])) if c.get("target", "item") == "item" and c.get("id") in ids
                    and (c.get("field") or c.get("path", [""])[0]) not in open_fields}, r.stdout + r.stderr
        reasons = 0
        for name, args, mode, _must in self.cases():
            if mode not in ("plan", "proposal") or name in self.LOCKED_ALLOWED:
                continue
            with self.subTest(command=name, args=args):
                touched, text = changed(locked, name, args)
                self.assertEqual(touched, set(), "a locked object changed")
                self.assertEqual(changed(partly, name, args)[0] & held, set(), "a locked object changed beside unlocked ones")
                if re.search("lock|skipped", text, re.I):
                    reasons += 1
                else:
                    self.assertEqual(changed(free, name, args)[0], set(), "no reason given")
        self.assertGreater(reasons, 12)

    def test_plans_change_nothing_and_proposals_apply(self):
        r = self.cli("run_command", {"command": "align", "mode": "plan", "args": {"document_id": self.pcb, "designators": ["R1", "C1", "U1"], "mode": "top"}})
        self.assertEqual(r.returncode, 0, r.stderr)
        plan = json.loads(r.stdout)
        self.assertGreater(plan["changes"], 0)
        self.assertEqual(list(self.dir.glob("*.waffle-ai")), [])
        r = self.cli("run_command", {"command": "align", "args": {"document_id": self.pcb, "designators": ["R1", "C1", "U1"], "mode": "top"}})
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        proposal = json.loads(Path(out["proposal_file"]).read_text())
        self.assertEqual(proposal["source_sha256"], self.source)
        self.assertEqual(out["changes"], plan["changes"])
        self.assertEqual(authored_files(self.dir), self.fixture)

    def test_cold_duplicate_prepares_a_guarded_copy(self):
        request = {"command": "duplicate", "mode": "proposal",
                   "args": {"document_id": self.pcb, "designators": ["R1"], "dx": 5}}
        run = self.cli("run_command", request)
        self.assertEqual(run.returncode, 0, run.stderr)
        receipt = json.loads(run.stdout)
        proposal = json.loads(Path(receipt["proposal_file"]).read_text())
        self.assertEqual(proposal["source_sha256"], self.source)
        self.assertEqual(receipt["changes"], 1)
        op, = proposal["ops"]
        self.assertEqual((op["op"], op["target"], op["document"]), ("add", "item", self.pcb))
        board = next(doc for doc in read_design(self.path)["documents"] if doc["id"] == self.pcb)
        original = next(item for item in board["items"] if item.get("ref") == "R1")
        result = op["value"]
        self.assertEqual(result["def"], original["def"])
        self.assertAlmostEqual(result["x"], original["x"] + 5)
        self.assertEqual(result["y"], original["y"])
        self.assertNotIn(result["ref"], {item.get("ref") for item in board["items"]})
        self.assertNotIn(result["id"], {item["id"] for item in board["items"]})
        self.assertEqual(authored_files(self.dir), self.fixture)

    def test_room_arrange_packs_the_room(self):
        r = self.cli("run_command", {"command": "room", "mode": "plan", "args": {"document_id": self.pcb, "action": "arrange", "room_id": "Smoke"}})
        self.assertEqual(r.returncode, 0, r.stderr)
        result = json.loads(r.stdout)
        self.assertEqual(result["moved"], 2, result)
        for move in result["untrusted_design_text"]["moves"]:  # design-derived text is fenced by the server
            self.assertTrue(6 <= move["to"][0] <= 16 and 4 <= move["to"][1] <= 18, move)

    def test_a_dimension_follows_whatever_a_write_tool_moves(self):
        idf = """.HEADER
BOARD_FILE 3.0 "Mechanical" 2026/12/20.00:00:00 1
Board MM
.END_HEADER
.PLACEMENT
Resistor "10k" R1
15 15 0 90 TOP PLACED
.END_PLACEMENT
"""
        design = read_design(self.path)
        board = next(d for d in design["documents"] if d["id"] == self.pcb)
        ends = lambda items: [[items[i]["x"], items[i]["y"]] for i in ("b-R1", "b-C2")]
        before = ends({i["id"]: i for i in board["items"]})
        board["items"] = [i for i in board["items"] if i["kind"] != "track"]  # a part with routed copper is not placed again
        board["items"].append({"id": "span", "kind": "graphic", "layer": "Mechanical", "width": 0.1, "points": before,
                               "dimension": {"type": "aligned", "offset": 2, "refs": [{"id": "b-R1"}, {"id": "b-C2"}]}})
        write_design(self.path, design)

        def write(tool, args):
            """Write one edit to the design: its dimension ends on its parts. Returns where they are."""
            r = self.cli(tool, dict(args, mode="write"), "--allow-write", "--enable-butter", "numericFields")
            self.assertEqual(r.returncode, 0, r.stderr)
            items = {i["id"]: i for i in next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb)["items"]}
            self.assertEqual(items["span"]["points"], ends(items))
            return ends(items)
        move = {"document_id": self.pcb, "component": "R1", "dx": 3, "dy": 1}
        number = {"command": "butter.numericFields.set", "args": {"source": "3 mm", "target": {
            "scope": "item", "documentId": self.pcb, "itemId": "b-R1", "path": ["x"]}}}
        for tool, args in (("propose_placement", {"document_id": self.pcb, "scope": "all", "constraints": {"rip_up": True}, "seed": 3}),
                           ("place_support_components", {"document_id": self.pcb, "scope": "all"}),
                           ("import_mcad_changes", {"document_id": self.pcb, "text": idf, "format": "idf", "accept": "all"}),
                           ("move_component", move), ("pipeline", {"steps": [{"tool": "move_component", "args": move}, {"tool": "annotate", "args": {}}]}),
                           ("run_script", {"code": "await api.transaction('Move', tx => tx.update('b-R1', {x: 3, y: 4}));"}),
                           ("run_command", number)):
            with self.subTest(tool):
                write_design(self.path, design)
                self.assertNotEqual(write(tool, args), before, "control: a part it stands on moved")
        # In a pipeline each step edits what the one before it left, whatever tool that was, and no step's move is lost.
        then = {"tool": "move_component", "args": {"document_id": self.pcb, "component": "C2", "dx": 2, "dy": 2}}
        for tool, args in (("run_command", number), ("move_component", {**move, "dy": 0}),
                           ("run_script", {"code": "await api.transaction('Move', tx => tx.update('b-R1', {x: 3}));"})):
            with self.subTest("pipeline", first=tool):
                write_design(self.path, design)
                r1, c2 = write("pipeline", {"steps": [{"tool": tool, "args": args}, then]})
                self.assertNotEqual(r1, before[0])
                self.assertEqual([round(v, 6) for v in c2], [round(v + 2, 6) for v in before[1]])
        with self.subTest("apply_proposal"):
            write_design(self.path, design)
            r = self.cli("propose_component_edits", {"changes": [{"component_id": "b-R1", "field": "x", "value": 3}]})
            self.assertEqual(r.returncode, 0, r.stderr)
            file = {"file": Path(json.loads(r.stdout)["proposal_file"]).name}
            review = json.loads(self.cli("apply_proposal", file).stdout)
            self.assertNotEqual(write("apply_proposal", {**file, **{k: review[k] for k in ("proposal_sha256", "source_sha256")}}), before)
        moved = set()
        for name, args, mode, must in self.cases():
            on_track = {"ids", "track"} & set(args)  # this board has no tracks
            if must and mode in ("plan", "proposal") and args.get("document_id") == self.pcb and name in C.COMMANDS and not on_track:
                with self.subTest(command=name, args=args):
                    write_design(self.path, design)
                    if write("run_command", {"command": name, "args": args}) != before:
                        moved.add(name)
        self.assertGreaterEqual(moved, {"room", "align_to_grid", "swap_components"})
        write_design(self.path, design)
        was = next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb)["items"]
        r = self.cli("import_mcad_changes", {"document_id": self.pcb, "text": idf, "format": "idf", "mode": "write"}, "--allow-write")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb)["items"], was, "filing proposals changes no object")
        next(i for i in was if i["id"] == "span")["points"] = [[0, 0], [1, 1]]  # as another program left it
        write_design(self.path, design | {"documents": [dict(d, items=was) if d["id"] == self.pcb else d for d in design["documents"]]})
        saved = authored_files(self.dir)
        r = self.cli("run_command", {"command": "set_hop_overs", "args": {"document_id": self.sch, "on": True}, "mode": "write"}, "--allow-write")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual({name for name, raw in authored_files(self.dir).items() if raw != saved.get(name) and name.endswith(".wpcb")}, set(),
                         "an edit elsewhere leaves the board's file alone")

    def test_write_needs_allow_write_and_is_atomic(self):
        args = {"command": "set_grid", "mode": "write", "args": {"document_id": self.pcb, "grid": 0.5}}
        r = self.cli("run_command", args)
        self.assertEqual(r.returncode, 1)
        self.assertIn("allow-write", r.stderr)
        self.assertEqual(authored_files(self.dir), self.fixture)
        r = self.cli("run_command", args, "--allow-write")
        self.assertEqual(r.returncode, 0, r.stderr)
        receipt = json.loads(r.stdout)
        saved = read_design(self.path)
        self.assertEqual(next(d for d in saved["documents"] if d["id"] == self.pcb)["grid"], 0.5)
        updated = authored_files(self.dir)
        changed = [name for name, raw in self.fixture.items() if updated.get(name) != raw]
        self.assertEqual(set(updated), set(self.fixture))
        self.assertEqual(len(changed), 1)
        self.assertTrue(changed[0].endswith(".wpcb"), changed)
        backup = Path(receipt["backup"])
        self.assertEqual(backup.parent.resolve(), self.dir.resolve() / ".waffle" / "local" / "mcp")
        with zipfile.ZipFile(backup) as archive:
            self.assertEqual(json.loads(archive.read("backup.json"))["source_sha256"], self.source)
            self.assertEqual(set(archive.namelist()), {"backup.json", "previous/" + changed[0]})
            self.assertEqual(archive.read("previous/" + changed[0]), self.fixture[changed[0]])

    def test_cli_and_mcp_commit_only_explicit_staged_project_paths(self):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(self.dir), *args], text=True)

        def mcp(name, arguments, *flags):
            messages = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": arguments}},
            ]
            command = [sys.executable, "-B", str(SERVER), "--project", str(self.path), *flags]
            result = subprocess.run(command, input="".join(json.dumps(row) + "\n" for row in messages),
                                    text=True, capture_output=True, timeout=120)
            self.assertEqual(result.returncode, 0, result.stderr)
            response = next(row["result"] for row in map(json.loads, result.stdout.splitlines()) if row["id"] == 2)
            self.assertFalse(response["isError"], response)
            return json.loads(response["content"][0]["text"])

        git("init", "-q", "-b", "main")
        git("config", "user.name", "Test")
        git("config", "user.email", "test@example.invalid")
        git("add", "--", *self.fixture)
        git("commit", "-qm", "Saved project")
        index = self.dir / ".git" / "index"
        board = next(name for name in self.fixture if name.endswith(".wpcb"))

        for transport, grid in (("cli", 0.5), ("mcp", 0.75)):
            with self.subTest(transport=transport):
                base, original_index = git("rev-parse", "HEAD"), index.read_bytes()
                request = {"command": "set_grid", "mode": "write", "args": {"document_id": self.pcb, "grid": grid}}
                saved = self.cli("run_command", request, "--allow-write")
                self.assertEqual(saved.returncode, 0, saved.stderr)
                self.assertEqual((git("rev-parse", "HEAD"), index.read_bytes()), (base, original_index))
                (self.dir / "unrelated.txt").write_text(transport, encoding="utf-8")
                git("add", "--", board, "unrelated.txt")
                staged_index = index.read_bytes()
                preview = self.cli("git_commit_plan", {})
                self.assertEqual(preview.returncode, 0, preview.stderr)
                plan = json.loads(preview.stdout)
                self.assertEqual(plan["paths"], [{"path": board, "change": "modified"}])
                self.assertEqual(plan["head"], base.strip())
                if transport == "mcp":
                    self.assertEqual(mcp("git_commit_plan", {}), plan)
                self.assertEqual((git("rev-parse", "HEAD"), index.read_bytes()), (base, staged_index))

                args = {"mode": "write", "plan": plan["plan"], "paths": [board], "message": "Publish selected PCB change"}
                denied = self.cli("git_commit", args)
                self.assertEqual(denied.returncode, 1)
                self.assertIn("allow-write", denied.stderr)
                self.assertEqual((git("rev-parse", "HEAD"), index.read_bytes()), (base, staged_index))

                if transport == "cli":
                    committed = self.cli("git_commit", args, "--allow-write")
                    self.assertEqual(committed.returncode, 0, committed.stderr)
                    result = json.loads(committed.stdout)
                else:
                    result = mcp("git_commit", args, "--allow-write")
                self.assertEqual(result["commit"], git("rev-parse", "HEAD").strip())
                self.assertEqual(git("rev-parse", "HEAD^"), base)
                self.assertEqual(git("diff", "--cached", "--name-only"), "unrelated.txt\n")
                self.assertEqual(git("diff", "--name-only", "HEAD^", "HEAD"), board + "\n")
                self.assertEqual(index.read_bytes(), staged_index)

    def test_strict_arguments_and_confinement(self):
        for request, text in [
            ({"command": "align", "args": {"mode": "left", "bogus": 1}}, "unknown field"),
            ({"command": "align", "args": {"mode": "diagonal"}}, "must be one of"),
            ({"command": "nope", "args": {}}, "must be one of"),
            ({"command": "set_grid", "args": {"grid": -1}}, "out of range"),
            ({"command": "align", "args": {"mode": "left", "designators": ["R1", "ZZ9"], "document_id": self.pcb}}, "no component ZZ9"),
            ({"command": "export_dxf", "args": {"output_dir": "../escape"}}, "inside"),
            ({"command": "export_dxf", "args": {"output_dir": "/tmp/x"}}, "inside"),
            ({"command": "repour", "args": {"mode": "write"}}, "on run_command"),
            ({"command": "find_replace", "args": {"query": "(a+)+$" * 40, "regex": True}}, "200 characters"),
        ]:
            r = self.cli("run_command", request)
            self.assertEqual(r.returncode, 1, request)
            self.assertIn(text, r.stderr, request)
        listing = json.loads(self.cli("list_commands", {"command": "teardrops"}).stdout)
        schema = listing["commands"][0]["schema"]
        self.assertFalse(schema["additionalProperties"])
        self.assertIn("teardrops", listing["commands"][0]["actions"])

    def test_altium_library_export_headless(self):
        for scope, exts in [("schlib", [".schlib"]), ("pcblib", [".pcblib"]), ("libraries", [".schlib", ".pcblib"])]:
            r = self.cli("export_design", {"translator": "altium", "options": {"scope": scope}, "output_dir": "altium-" + scope})
            self.assertEqual(r.returncode, 0, f"scope={scope}: {r.stderr}")
            out = json.loads(r.stdout)
            names = [Path(f["path"]).suffix.lower() for f in out.get("files", [])]
            self.assertEqual(sorted(names), sorted(exts), f"scope={scope}: {out}")
            for f in out.get("files", []):
                self.assertEqual((self.dir / f["path"]).read_bytes()[:8], b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1", f["path"])


if __name__ == "__main__":
    unittest.main()
