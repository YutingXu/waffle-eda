"""What the MCP server may not change: every tool that can change the open design runs on the sample with every object
locked and on the same sample unlocked, and on the sample released and as a draft. A new editing tool fails the test until
it has a case or a reason.

tests/core/object-locks.cjs has the rule of the locks (Waffle.locks in app/kernel/model/model.js) and
tests/core/revision-lock.cjs that of a released design (WaffleRevisionRecord, WaffleProposal.editsRelease).

Run: python3 tests/automation/mcp-locks.py
"""
from collections import Counter
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
from mcp_stdio import Client, SERVER, close_stdio
from native_sample import authored_files, ensure_native_host, read_design, revision, write_design
from board_runner import jsc_cli_path  # native_sample.py put mcp/ on the path
from butter_commands import FEATURE_HANDLERS, discover

S, P = "sch", "pcb"
OWN = "01952010-a000-7000-8000-%012d"  # records the Butter commands link to need IDs of this form
IDF = """.HEADER
BOARD_FILE 3.0 "Mechanical" 2026/12/20.00:00:00 1
Board MM
.END_HEADER
.PLACEMENT
Resistor "10k" R1
15 15 0 90 TOP PLACED
.END_PLACEMENT
"""


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sample_project():
    return load("mcp_tests", "tests/automation/mcp.py").sample_project()


def open_fields():
    """The fields a lock leaves open, from the list in Waffle.locks."""
    text = (ROOT / "app/kernel/model/model.js").read_text(encoding="utf-8")
    return set(re.findall(r"^ {6}(\w+): \"", re.search(r"const OPEN = Object\.freeze\(\{(.*?)\n    \}", text, re.S).group(1), re.M))


class Server(Client):
    def __init__(self, test, path, flags=(), **env):
        self.test, self.seq, self.read = test, 0, ({}, None)
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(path), *flags], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
                                     env={**os.environ, **env})
        test.addCleanup(close_stdio, self, 5)
        self.request("initialize", {"protocolVersion": "2025-06-18", "clientInfo": {"name": "LockTest", "version": "1"}, "capabilities": {}})
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def __getattr__(self, name):
        return getattr(self.test, name)  # the assertions Client makes

    def request(self, method, params, timeout=120):
        return super().request(method, params, timeout)["result"]

    def call(self, name, args):
        result = self.request("tools/call", {"name": name, "arguments": args})
        return result["isError"], result["content"][0]["text"]


class LockedObjects(unittest.TestCase):
    """Every tool that can change the open design, on a design with every object locked and on the same one unlocked."""
    # Arguments that change objects where the tool can. The second value: what happens to the locked objects.
    #   refused: the unlocked design changes, the locked one does not and the answer says why.
    #   open: the same fields change on both, none of them held by a lock.
    #   no ...: what the sample lacks for the tool to run; it passes the same check as the others (dispatch in mcp/headless.js).
    #   kept: no object that was there changes a held field (the tool adds objects, or writes records of the project).
    CASES = {
        "pour_copper": [({"document_id": P, "polygon_ids": ["gndpour"], "settings": {"net": "VDD", "layer": "Top"}}, "refused"),
                          ({"document_id": P, "polygon_ids": ["gndpour"], "settings": {"name": "Plane"}}, "refused"),
                          ({"document_id": P, "action": "shelve"}, "refused"), ({"document_id": P, "action": "repour"}, "kept")],
        "propose_component_edits": [({"changes": [{"component_id": "b-R1", "field": "x", "value": 12}]}, "refused"), ({"changes": [{"component_id": "b-R1", "field": "value", "value": "9k"}]}, "open")],
        "move_parts": [({"component": "R1", "dx": 2, "dy": 1}, "refused")],
        "delete_objects": [({"document_id": P, "ids": ["thin"]}, "refused")],
        "run_script": [({"code": "await api.transaction('Move', tx => tx.update('b-R1', {x: 12}));"}, "refused"),
                       ({"code": "await api.transaction('Value', tx => tx.update('b-R1', {value: '9k'}));"}, "open")],
        "pipeline": [({"steps": [{"tool": "annotate", "args": {}}, {"tool": "pour_polygons", "args": {"document_id": P, "action": "shelve"}}]}, "refused")],
        "edit_generic_part": [({"designator": "R9", "value": "47k"}, "open"), ({"designator": "R9", "package": "0805"}, "refused")],
        "annotate": [({}, "open")], "optimise_bom": [({}, "kept")],
        "run_command": [({"command": "set_values", "args": {"document_id": P, "changes": [{"component_id": "b-R1", "value": "9k"}]}}, "open"),
                        ({"command": "set_values", "args": {"document_id": P, "changes": [{"component_id": "b-R1", "value": "9k", "x": 12}]}}, "refused"),
                        ({"command": "delete_document", "args": {"document_id": P}}, "deleted")],
        "autoroute_nets": [({"document_id": P, "time_limit_ms": 2000}, "kept")], "fanout": [({"document_id": P}, "kept")],
        "route_connection": [({"document_id": P, "from": {"component": "J1", "pad": "1"}, "to": {"component": "C2", "pad": "1"}, "net": "VDD"}, "kept")],
        "multi_route": [({"document_id": P, "starts": [{"component": "R2", "pad": "1"}, {"component": "J2", "pad": "1"}], "to": [24, 15]}, "kept")], "route_bus": [({"document_id": P, "nets": ["VDD", "VIN"], "from": [6, 4], "waypoints": [[8, 3]]}, "kept")],
        "propose_placement": [({"document_id": P, "scope": "all", "constraints": {"rip_up": True}, "seed": 3}, "refused")], "place_support_components": [({"document_id": P}, "kept")],
        "propose_routing": [({"document_id": P, "time_limit_ms": 2000}, "kept")], "propose_planes": [({"document_id": P}, "kept")],
        "place_part": [({"def": "std-r", "x": 92.71, "y": 78.74, "sheet": S}, "kept")],
        "place_generic_part": [({"family": "resistor", "x": 92.71, "y": 78.74, "document_id": S, "split_wire": True}, "kept")],
        "add_wire": [({"sheet": S, "points": [[92.71, 78.74], [92.71, 120.65]], "allow_join": True}, "kept")],
        "add_net_label": [({"sheet": S, "text": "VIN", "x": 92.71, "y": 78.74}, "kept")], "add_power_port": [({"sheet": S, "net": "GND", "x": 92.71, "y": 78.74}, "kept")],
        "connect_pins": [({"sheet": S, "net": "VIN", "pins": [{"designator": "R2", "pin": "1"}, {"designator": "C1", "pin": "1"}], "allow_join": True}, "kept")],
        "update_board": [({"document_id": P}, "kept")], "import_netlist": [({"text": "[\nR1\n0603\n1k\n]\n(\nA\nR1-1\n)\n", "format": "protel"}, "kept")],
        "update_parts_from_library": [({"def_id": "std-r"}, "kept")], "replicate_layout": [({"document_id": P}, "no rooms")],
        "stackup_propose": [({"document_id": P, "preset": "4"}, "kept")], "set_board_outline": [({"document_id": P, "rect": [0, 0, 50, 40]}, "kept")],
        "topology": [({"document_id": P, "action": "set_order", "net": "GND", "order": ["C1.2", "C2.2"]}, "kept")], "xsignals": [({"document_id": P, "action": "add", "xsignals": [{"name": "X", "from": {"ref": "J1", "pin": "2"}, "to": {"ref": "R1", "pin": "1"}}]}, "kept")],
        "signals": [({"document_id": P, "action": "declare", "name": "CLK", "nets": ["VIN"]}, "kept")],
        "transplant_layout_block": [({"document_id": P, "source": {"document_id": P, "components": ["R1", "C1"]}, "at": [60, 10]}, "kept")], "import_mcad_changes": [({"document_id": P, "text": IDF, "format": "idf", "accept": "all"}, "refused")],
        "notebook_widgets": [({"action": "add", "document_id": S, "type": "todo", "x": 10, "y": 100}, "kept")], "run_extension_command": [({"command": "none"}, "no extension")],
    }
    # Tools that cannot change an object of the open design, and what they write. Those that write the project have arguments
    # that do (ReleasedDesign); <violation>, <waiver> and <comment> name records of its sample.
    ELSEWHERE = {
        "files beside the design": {"generate_fabrication", "generate_bom", "export_drawing", "import_design", "export_design", "export_kicad", "export_altium", "export_step", "export_assembly_step", "show_picture",
                                    "export_pdf", "release", "release_assembly", "run_output_job", "export_netlist", "export_idx"},
        "records of the project or a document": {
            "find_objects": {"action": "save_query", "name": "Tracks", "query": "track"}, "waive": {"violation_key": "<violation>"}, "waivers": {"action": "remove", "ids": ["<waiver>"]},
            "constraints": {"document_id": P, "action": "set", "tab": "nets", "name": "GND", "key": "widthMin", "value": 0.4},
            "propose_rule_change": {"document_id": P, "changes": [{"action": "set_net_class", "name": "Power", "nets": ["VDD"]}]},
            "apply_fab_preset": {"document_id": P, "preset": "jlcpcb-2l"}, "add_comment": {"component": "R1", "text": "Late"}, "resolve_comment": {"comment_id": "<comment>"},
            "edit_assembly": {"edits": [{"op": "set_clearance", "gap": 1.5}]},
            "extract_layout_block": {"document_id": P, "components": ["R1", "C1"], "name": "Input", "save_to_project_blocks": True}},
        "the library": {"create_footprint": {"family": "chip", "preset": "0603"}, "create_symbol": {"name": "Late", "pins": [{"number": "1"}]},
                        "create_symbol_from_table": {"table": "1 A\n2 B", "name": "Late"}, "library_import": {"paths": ["Lab_Amp.kicad_sym"]}, "add_library_part": {"def": "std-c"}},
        "a document of its own": {"panelize": {"document_id": P, "rows": 1, "cols": 2}, "edit_drawing": {"create": {"board": P}}},
        "which project is open": {"open_project"},
        "a proposal made and checked by another tool": {"apply_proposal"},
    }

    def test_every_editing_tool_keeps_locked_objects(self):
        ensure_native_host()
        with tempfile.TemporaryDirectory() as temp:
            free, held = Path(temp) / "free" / "S.waffle", Path(temp) / "held" / "S.waffle"
            design = json.loads(sample_project())
            write_design(free, design)
            setup = Server(self, free, ["--allow-write"])
            failed, text = setup.call("place_generic_part", {"document_id": S, "family": "resistor", "x": 60.96, "y": 40.64, "value": "1k", "designator": "R9", "mode": "write"})
            self.assertFalse(failed, text)
            design = read_design(free)
            for d in design["documents"]:
                for i in d["items"]:
                    i["locked"] = True
            write_design(held, design)
            unlocked, locked = Server(self, free), Server(self, held)
            items = {i["id"] for d in design["documents"] for i in d["items"]}
            editing = {t["name"] for t in unlocked.request("tools/list", {})["tools"] if not t["annotations"]["readOnlyHint"]}
            elsewhere = set().union(*self.ELSEWHERE.values())
            self.assertEqual(editing - set(self.CASES) - elsewhere, set(), "a new editing tool: add it to CASES, or say in ELSEWHERE what it writes")
            self.assertEqual((set(self.CASES) | elsewhere) - editing, set(), "no longer an editing tool")

            def changed(server, name, args, expected):
                if name not in ("propose_component_edits", "run_extension_command"):
                    args = dict(args, mode="proposal")
                failed, text = server.call(name, args)
                file = None if failed else json.loads(text).get("proposal_file")
                data = json.loads(Path(file).read_text(encoding="utf-8")) if file else {}
                ops = data.get("ops") or [dict(c, path=[c["field"]]) for c in data.get("changes", [])]
                if expected in ("kept", "open", "deleted"):
                    self.assertFalse(failed, text)
                return {(o["id"], (o.get("path") or ["(removed)"])[0]) for o in ops if o.get("target", "item") == "item" and o.get("id") in items and o.get("op") != "add"}, text, ops
            for name, cases in self.CASES.items():
                for args, expected in cases:
                    with self.subTest(tool=name, args=args):
                        (was, _, _), (now, text, ops) = changed(unlocked, name, args, expected), changed(locked, name, args, expected)
                        self.assertEqual({c for c in now if c[1] not in open_fields()}, set(), "a locked object changed")
                        if expected == "refused":
                            self.assertNotEqual(was, set(), "the unlocked objects change")
                            self.assertEqual(now, set())
                            self.assertRegex(text, "(?i)lock|no component")
                        elif expected == "open":
                            self.assertNotEqual(was, set(), "the unlocked objects change")
                            self.assertEqual(now, was)
                        elif expected == "deleted":
                            self.assertTrue(any(o.get("op") == "remove" and o.get("target") == "document" for o in ops), text[:400])

    def test_a_locked_wire_that_goes_along_is_listed_as_followed(self):
        ensure_native_host()
        with tempfile.TemporaryDirectory() as temp:
            path, design = Path(temp) / "S.waffle", json.loads(sample_project())
            sheet = next(d for d in design["documents"] if d["id"] == S)
            xs = sorted(pin["x"] for pin in next(d for d in design["library"] if d["id"] == "std-r")["symbol"]["pins"])
            part = {"kind": "part", "def": "std-r", "value": "1k", "y": 25.4, "angle": 0, "pinNets": {}}
            sheet["items"] = [{**part, "id": "a", "ref": "R1", "x": 25.4}, {**part, "id": "b", "ref": "R2", "x": 60.96}, {**part, "id": "c", "ref": "R3", "x": 60.96, "y": 101.6, "locked": True},
                              {"id": "w", "kind": "wire", "points": [[25.4 + xs[-1], 25.4], [60.96 + xs[0], 25.4]], "locked": True}]
            write_design(path, design)
            server = Server(self, path, ["--allow-write"])
            # The wire joins the two parts that move, so it goes with them: it is neither skipped nor kept, named or not.
            for ids, skipped in (["a", "b"], []), (["a", "b", "w"], []), (["a", "b", "c", "w"], ["c"]):
                for command, args in ("rotate", {"angle": 180}), ("mirror", {"axis": "x"}):
                    with self.subTest(command=command, ids=ids):
                        failed, text = server.call("run_command", {"command": command, "args": {"document_id": S, "ids": ids, **args}, "mode": "proposal"})
                        self.assertFalse(failed, text)
                        result = json.loads(text)["untrusted_design_text"]
                        self.assertEqual((result["followed"], result.get("skipped", []), result.get("kept", [])), (["w"], skipped, ["locked objects stay"] if skipped else []), text)
            changes = [{"component_id": i, "y": 35.56} for i in ("a", "b")]
            failed, text = server.call("run_command", {"command": "edit_components", "args": {"document_id": S, "changes": changes}, "mode": "proposal"})
            self.assertFalse(failed, text)
            self.assertEqual(json.loads(text)["untrusted_design_text"]["followed"], ["w"], text)
            failed, text = server.call("run_command", {"command": "rotate", "args": {"document_id": S, "ids": ["c"], "include_locked": True}, "mode": "proposal"})
            self.assertFalse(failed, text)
            self.assertNotIn("followed", json.loads(text)["untrusted_design_text"])


class ReleasedDesign(unittest.TestCase):
    """A released design changes only through a revision operation, whichever tool, command or route an edit takes, and what
    changes nothing is answered as on a draft. The same call on the draft before its release says which of the two it is."""
    OVERRIDES = [{"check": c, "reason": "test"} for c in ("drc", "erc", "bom", "variants", "outputs", "dfm")]
    RELEASE = {"tool": "run_command", "args": {"command": "release_revision", "args": {"overrides": OVERRIDES}}}
    CHECK = {"tool": "check", "args": {}}  # its first read finishes the board's imported copper, which is no edit
    MOVE = {"tool": "move_component", "args": {"component": "R1", "dx": 2, "dy": 1}}
    # What may change a released design or what stands beside it. Rev D is open and released, Rev F a parked draft.
    OPERATIONS = {"new_revision": {"letter": "G"}, "switch_revision": {"revision": "F"}, "delete_revision": {"revision": "F"},
                  "release_revision": {"revision": "F", "overrides": OVERRIDES}, "set_revision_status": {"revision": "D", "status": "obsolete"}, "set_variant": {"variant": "Lite"}}

    def revision(self, server):
        """The digest of the design as it is on disk, read once for the same files."""
        files = authored_files(server.path.parent)
        if files != server.read[0]:
            server.read = files, revision(server.path)
        return server.read[1]

    def call(self, server, name, args, mode=None):
        """A tool's error code or None, and its result or message."""
        args = dict(args, **({"mode": mode} if mode and name != "propose_component_edits" else {}))
        if mode == "write":
            args["source_sha256"] = self.revision(server)
        result = server.request("tools/call", {"name": name, "arguments": args})
        text = result["content"][0]["text"]
        return (result["structuredContent"]["error"]["code"], text) if result["isError"] else (None, json.loads(text))

    def edit(self, server, name, args, mode="write"):
        code, result = self.call(server, name, args, mode)
        self.assertIsNone(code, result)
        return result

    def restore(self, server):
        """Whether the design files are as they were kept. They are then so again."""
        folder, now = server.path.parent, authored_files(server.path.parent)
        for name in now.keys() - server.files.keys():
            (folder / name).unlink()
        for name, data in server.files.items():
            if now.get(name) != data:
                (folder / name).write_bytes(data)
        return now == server.files

    def apply(self, server, data):
        """A reviewed proposal written to the open design, as the client that reviewed it asks for it."""
        file = server.path.parent / "reviewed.waffle-ai"
        file.write_text(json.dumps(data))
        return self.call(server, "apply_proposal", {"file": file.name, "proposal_sha256": hashlib.sha256(file.read_bytes()).hexdigest()}, "write")

    def butter(self, draft):
        """Arguments for every Butter edit command that change the draft, once the records they work on are in it."""
        def run(command, args, mode="write"):
            result = self.edit(draft, "run_command", {"command": "butter." + command, "args": args}, mode)
            return {**result, **result.get("untrusted_design_text", {})}

        def table(x, **size):
            made = {"documentId": sheet, "itemId": run("tables.create", {"documentId": sheet, "x": x, "y": 100, **size})["itemId"]}
            grid = run("tables.describe", made, None)
            return made, [row["id"] for row in grid["rows"]], [column["id"] for column in grid["columns"]]
        project, sheet, part, early, late, label, block, old, definition = (OWN % n for n in range(9))
        grid, rows, columns = table(100, rows=2, columns=2)
        cell = {"rowId": rows[0], "columnId": columns[0]}
        run("tables.edit-cells", dict(grid, cells=[{**cell, "content": {"kind": "literal", "text": "1"}}]))
        found, _, (column, *_) = table(200)
        bind = {"queryDocumentId": sheet, "source": "part", "fields": [{"field": "designator", "columnId": column}]}
        run("tables.bind-query", {**found, **bind})
        self.edit(draft, "delete_items", {"document_id": sheet, "ids": [early]})
        run("tables.refresh-query", found)  # marks the row of the part that is gone, for clear-removed
        self.edit(draft, "delete_items", {"document_id": sheet, "ids": [late]})
        link = {"sourceId": label, "url": f"waffle://{project}/{part}"}
        link_id = run("links.create", link)["record"]["id"]
        pdf = run("datasheets.reference", {"grant": "part"})["reference"]["id"]
        view = {"name": "Board", "view": {"documentId": P, "viewport": {"pixelWidth": 800, "pixelHeight": 600},
                "camera": {"center": [10, 5], "scale": 3.5, "referenceScale": 4, "flipped": False, "rotationRadians": 0}}}
        view_id = run("savedViews.capture", view)["view"]["id"]
        slide = {"name": "One", "source": {"kind": "savedView", "savedViewId": view_id}}
        slides = [run("slides.add", slide)["slide"]["id"] for _ in range(2)]
        query = run("query.save-query", {"name": "Vias", "source": "via"})["record"]["id"]
        value = {"scope": "item", "documentId": P, "itemId": "b-R1", "path": ["value"]}
        run("numericFields.set", {"target": value, "source": "= 5 k\u03a9"})
        width = {"documentId": P, "ids": ["thin"], "width": 0.42}
        macro = {"documentId": P, "macro": {"format": "waffle-macro", "version": 1, "id": OWN % 20, "alias": "width", "name": "Width", "selectionOnly": False,
                 "parameters": [], "steps": [{"id": OWN % 21, "command": "butter.macros.set-track-width", "args": width}]}}
        return {"butter." + name: args for name, args in {
            "ai.draft": {"documentId": S, "componentId": "s-R2", "field": "value", "value": "9k"},
            "datasheets.reference": {"grant": "part", "version": "B"}, "datasheets.assign-part": {"id": pdf, "definitionId": definition},
            "datasheets.annotate": {"id": pdf, "page": 1, "region": [0, 0, 1000000, 1000000], "type": "highlight"},
            "drop.place-library": {"documentId": S, "definitionId": "std-r", "x": 101.6, "y": 50.8}, "drop.scope-rule": {"documentId": P, "ruleId": "clearance-1", "netId": "GND"},
            "drop.attach-model": {"documentId": P, "partId": "b-R1", "file": "body.step"}, "drop.import-table": {"documentId": sheet, "tableId": old, "file": "input.csv"},
            "drop.bind-calculation": {"documentId": sheet, "calculationId": block, "partDocumentId": sheet, "partId": part, "start": 7, "end": 10},
            "links.create": dict(link, label="Again"), "links.rebind": {"recordId": link_id, "url": f"waffle://{project}/{block}"}, "links.remove": {"recordId": link_id},
            "links.anchor": {"documentId": sheet, "ownerId": label, "kind": "net"},
            "macros.run": macro, "macros.run-step": dict(macro, index=0), "macros.set-track-width": width,
            "macros.place-power-port": {"documentId": S, "ids": ["s-C1"], "pin": "1", "net": "GND"},
            "numericFields.set": {"target": value, "source": "= 6 k\u03a9"}, "numericFields.clear": {"target": value},
            "query.save-query": {"name": "Pads", "source": "pad"}, "query.delete-saved": {"id": query},
            "savedViews.capture": view, "savedViews.rename": {"id": view_id, "name": "Copper"}, "savedViews.remove": {"id": view_id},
            "slides.add": slide, "slides.update": {"id": slides[0], "notes": "Begin"}, "slides.remove": {"id": slides[0]}, "slides.reorder": {"ids": slides[::-1]},
            "tables.create": {"documentId": sheet, "x": 100, "y": 200}, "tables.upgrade": {"documentId": sheet, "itemId": old},
            "tables.edit-cells": dict(grid, cells=[{**cell, "content": {"kind": "literal", "text": "2"}}]), "tables.edit-axis": dict(grid, axis="rows", action="insert"),
            "tables.configure": dict(grid, banded=True), "tables.merge": dict(grid, **cell, endColumnId=columns[1], action="merge"), "tables.fill": dict(grid, **cell, endRowId=rows[1]),
            "tables.import": dict(grid, **cell, format="csv", data="3"), "tables.bind-query": {**grid, **bind, "fields": [{"field": "designator", "columnId": columns[0]}]},
            "tables.refresh-query": found, "tables.clear-removed": found, "tables.unbind-query": found}.items()}

    def servers(self, folder, engine):
        """The sample as the open draft Rev D, with another draft parked and imported copper no read has finished, and the
        same design released."""
        smoke = load("headless_parity", "tests/automation/headless-parity.py").Smoke
        smoke.setUpClass()
        self.addCleanup(smoke.doClassCleanups)
        design = read_design(smoke.template / "Sensor.waffle")
        resistor = next(d for d in design["library"] if d["id"] == "std-r")
        part = {"kind": "part", "def": "std-r", "value": "1k", "x": 10, "angle": 0, "pinNets": {}}
        frame = {"kind": "textframe", "x": 6, "w": 40, "h": 16}
        design["id"], design["library"] = OWN % 0, design["library"] + [dict(resistor, id=OWN % 8)]
        design["documents"].append({"id": OWN % 1, "kind": "schematic", "name": "Own IDs", "grid": 1.27, "outline": [], "notes": [], "items": [
            *(dict(part, id=OWN % n, ref=f"R{n}2", y=20 * n) for n in (2, 3, 4)), {"kind": "netlabel", "id": OWN % 5, "text": "VIN", "x": 60, "y": 10},
            dict(frame, id=OWN % 6, y=100, text="Calc = R22", calculation={"assertions": [], "bindings": [], "languageVersion": 1}),
            dict(frame, id=OWN % 7, y=130, text="Table", widget={"type": "table", "fallback": {"type": "text", "text": "Table"}, "state": {"columns": [{"id": "a", "title": "A"}], "rows": []}})]})
        path = write_design(folder / "draft" / "S.waffle", design)
        for file in "kicad/Lab_Amp.kicad_sym", "butter-acceptance/drop/body.step", "butter-acceptance/drop/input.csv":
            shutil.copy(ROOT / "tests/fixtures" / file, path.parent)
        pdf = folder / "Part.pdf"
        pdf.write_bytes(subprocess.check_output(["node", "-p", 'require("./tests/support/datasheet-pdf.cjs").fixture(1).toString()'], cwd=ROOT))
        flags = ["--allow-write", "--datasheet-input", f"part={pdf}", *(flag for name in FEATURE_HANDLERS for flag in ("--enable-butter", name))]
        env = {"XDG_CACHE_HOME": str(folder / "cache"), "LOCALAPPDATA": str(folder / "cache"), **({"ATRIUM_MCP_ENGINE": engine} if engine else {})}
        draft = Server(self, path, flags, **env)
        draft.path = path
        violation = lambda: self.call(draft, "check", {})[1]["items"][0]["key"]
        self.names = {"<comment>": self.edit(draft, "add_comment", {"component": "R1", "text": "Early"})["comment_id"],
                      "<waiver>": self.edit(draft, "waive", {"violation_key": violation()})["waiver"]["id"]}
        design = read_design(path)
        board = next(d for d in design["documents"] if d["id"] == P)
        board["pcbDrawing"] = {"annotations": {}, "sourceFill": "pour"}  # as import-eagle.js leaves a board
        board.pop("sourcePourSignature", None)
        write_design(path, design)
        butter = self.butter(draft)
        for name, args in (("place_generic_part", {"document_id": S, "family": "resistor", "x": 60.96, "y": 40.64, "value": "1k", "designator": "R9"}),
                           ("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "Lite"}}),
                           ("run_command", {"command": "new_revision", "args": {"letter": "F"}}), (self.MOVE["tool"], self.MOVE["args"]),
                           ("run_command", {"command": "new_revision", "args": {"letter": "D"}}), (self.MOVE["tool"], self.MOVE["args"])):
            self.edit(draft, name, args)
        self.names["<violation>"] = violation()
        path = folder / "released" / "S.waffle"
        shutil.copytree(draft.path.parent, path.parent)
        released = Server(self, path, flags, **env)
        released.path = path
        self.edit(released, "run_command", self.RELEASE["args"])
        for server in draft, released:
            server.files = authored_files(server.path.parent)
        return draft, released, smoke("cases").cases(), butter

    def test_a_released_design_changes_only_through_a_revision_operation(self):
        """With the engine this platform ships, and in process, where an edit that awaits something lands after its call."""
        ensure_native_host()
        for engine in ["", "inprocess"] if jsc_cli_path() else [""]:
            with self.subTest(engine=engine):
                self.changes_only_through_a_revision_operation(engine)

    def changes_only_through_a_revision_operation(self, engine):
        with tempfile.TemporaryDirectory() as temp:
            draft, released, smoke, butter = self.servers(Path(temp).resolve(), engine)
            tools = draft.request("tools/list", {})["tools"]
            steps = set(next(t for t in tools if t["name"] == "pipeline")["inputSchema"]["properties"]["steps"]["items"]["properties"]["tool"]["enum"])
            cases = [(name, args) for name, rows in LockedObjects.CASES.items() for args, expected in rows if not expected.startswith("no ")]
            cases += [case for writes in LockedObjects.ELSEWHERE.values() if isinstance(writes, dict) for case in writes.items()]
            cases += [("run_command", {"command": name, "args": args}) for name, args, mode, works in smoke
                      if mode in ("plan", "proposal") and name != "erc" and name not in self.OPERATIONS]
            cases += [("run_command", {"command": name, "args": args}) for name, args in butter.items()]
            alone = {name for name, (_, spec) in discover(FEATURE_HANDLERS).items() if spec.get("mcpAdapter")}  # no pipeline takes them
            if engine:  # the calls that await something; the rest is the same code on either engine
                cases = [(name, args) for name, args in cases if name in ("find_objects", "run_script") or args.get("command") in butter]
            unmade = [{"command": name, "args": args} for name, args, _, works in smoke if not works]  # may fail: the sample lacks what they need
            base = json.loads(Path(self.edit(released, "run_command", {"command": "set_revision_status", "args": self.OPERATIONS["set_revision_status"]}, "proposal")["proposal_file"]).read_text())["format2_base"]

            ways_run, still, edits, ran = Counter(), [self.CHECK], [], set(self.OPERATIONS)
            for name, args in cases:
                args = json.loads(re.sub("<[a-z]+>", lambda m: self.names[m[0]], json.dumps(args)))
                step, in_steps = {"tool": name, "args": args}, name in steps and args.get("command") not in alone
                with self.subTest(tool=name, args=args):
                    code, result = self.call(draft, name, args, "proposal")
                    if code and args in unmade:
                        continue
                    self.assertIsNone(code, result)
                    ran.add(args.get("command"))
                    self.assertTrue(result["changes"] or args.get("command") not in butter, "a case of butter() changes the draft")
                    if not result["changes"]:
                        self.assertIsNone(self.call(released, name, args, "proposal")[0])
                        still += [step] if in_steps else []
                        continue
                    if in_steps and args.get("command") not in butter:  # those remove what others of them work on
                        edits.append(step)
                    ways = {"proposal": lambda: self.call(released, name, args, "proposal"),
                            "reviewed proposal": lambda: self.apply(released, dict(json.loads(Path(result["proposal_file"]).read_text()), source_sha256=self.revision(released), format2_base=base))}
                    if name != "propose_component_edits":
                        ways["write"] = lambda: self.call(released, name, args, "write")
                    if args.get("command") in butter:
                        ways["plan"] = lambda: self.call(released, name, args, "plan")
                    if in_steps:
                        ways["pipeline"] = lambda: self.call(released, "pipeline", {"steps": [self.CHECK, step]}, "write")
                        ways["pipeline that releases it"] = lambda: self.call(draft, "pipeline", {"steps": [self.RELEASE, self.CHECK, step]}, "write")
                    for way, run in ways.items():
                        ways_run[way] += 1
                        with self.subTest(way=way):
                            code, text = run()
                            same = [self.restore(server) for server in (draft, released)]
                            self.assertEqual((code, same), ("read_only_revision", [True, True]), str(text)[:400])
                            self.assertIn("Rev D is released and read-only", text)
            commands = {c["command"] for c in self.call(draft, "list_commands", {"detail": "full"})[1]["commands"] if c["kind"] == "edit"}
            if not engine:
                self.assertEqual(commands - ran, {"diffpair_retrace"},
                                 "a new edit command needs a case in headless-parity.py, or in butter() here (the sample has no differential pair)")
            # Every tool that only reads, as far as the sample has what it reads, and every edit that found nothing to change.
            still += [{"tool": t["name"], "args": {}} for t in tools if t["annotations"]["readOnlyHint"] and t["name"] in steps and
                      not t["inputSchema"].get("required") and self.call(draft, t["name"], {})[0] is None]
            still.append({"tool": "run_script", "args": {"code": "const found = await api.drc(); return api.items.count()"}})
            print("released design:", engine or "default engine", len(cases), "cases,", dict(ways_run), "refused,", len(still), "steps that change nothing", file=sys.stderr)
            self.assertTrue(ways_run["proposal"] > (40 if engine else 130) and ways_run["pipeline that releases it"] > (30 if engine else 105) and len(still) > (15 if engine else 25), (ways_run, len(still)))
            was = read_design(draft.path)["documents"]
            for part in still[::2], still[1::2]:  # a pipeline takes 32 steps
                with self.subTest(changes_nothing=[step["tool"] for step in part]):
                    self.assertEqual(self.edit(released, "pipeline", {"steps": part})["changes"], 0)
                    self.assertTrue(self.restore(released))
                    self.edit(draft, "pipeline", {"steps": [self.RELEASE, *part]})
                    self.assertEqual(read_design(draft.path)["documents"], was)
                    self.assertTrue(self.edit(draft, "run_command", {"command": "compare_revisions", "args": {"before": "D"}}, None)["identical"])
                self.restore(draft)

            # A design is released with its last edits by a reviewed proposal too, whichever tools made them.
            deletes = [step for step in edits if step["args"].get("command") == "delete_document"]  # each alone: the others work on that document
            edits = [step for step in edits if step not in deletes]
            for part in [edits[n:n + 31] for n in range(0, len(edits), 31)] + [[step] for step in deletes]:
                with self.subTest(released_with=[step["args"].get("command", step["tool"]) for step in part]):
                    made = self.edit(draft, "pipeline", {"steps": [*part, self.RELEASE]}, "proposal")
                    code, text = self.apply(draft, json.loads(Path(made["proposal_file"]).read_text()))
                    self.assertIsNone(code, text)
                    self.assertEqual(read_design(draft.path)["revision"]["status"], "released")
                    self.assertTrue(self.edit(draft, "run_command", {"command": "compare_revisions", "args": {"before": "D"}}, None)["identical"])
                self.restore(draft)

            def state():
                p = read_design(released.path)
                return p["revision"]["letter"], p["revision"]["status"], sorted((r["letter"], r["status"], r["root"]) for r in p["revisions"]), p["documents"]
            before = state()
            for name, args in self.OPERATIONS.items():
                step = {"tool": "run_command", "args": {"command": name, "args": args}}
                with self.subTest(operation=name):
                    found = []
                    for way in "write", "reviewed proposal", "pipeline":
                        if way == "reviewed proposal":
                            file = Path(self.edit(released, step["tool"], step["args"], "proposal")["proposal_file"])
                            code, text = self.apply(released, json.loads(file.read_text()))
                        else:
                            code, text = self.call(released, *(("pipeline", {"steps": [step]}) if way == "pipeline" else (step["tool"], step["args"])), "write")
                        self.assertIsNone(code, (way, text))
                        self.assertEqual(text["changes"] > 0, name != "set_variant", "a folder does not store the variant shown")
                        letter, status, revisions, documents = state()
                        found.append([letter, status, [r[:2] for r in revisions], documents])
                        self.assertIn(next(r[2] for r in before[2] if r[0] == "D"), [r[2] for r in revisions], "the frozen copy of Rev D stays")
                        self.restore(released)
                    self.assertEqual(found[1:], found[:1] * 2, "every way does the same")
                    # The next step answers to the revision open by then.
                    code, text = self.call(released, "pipeline", {"steps": [step, self.MOVE]}, "write")
                    self.assertEqual(code, None if found[0][1] == "draft" else "read_only_revision", text)
                    self.restore(released)


class LockedRevision(unittest.TestCase):
    """Which statuses lock a design is WaffleRevisionRecord's decision, for the engine as for the editor. A status this
    Waffle does not know is refused as invalid unless the project is from a newer Waffle (tests/project/variants-revisions.cjs)."""
    def test_every_status_gets_the_record_decision(self):
        ensure_native_host()
        invalid = "the working revision status must be draft, released or obsolete"
        with tempfile.TemporaryDirectory() as temp:
            for status, edit, variant in ((None, None, None), ("draft", None, None), ("released", "read-only", None),
                                          ("obsolete", "read-only", None), ("approved", invalid, invalid)):
                with self.subTest(status=status):
                    path, design = Path(temp) / str(status) / "S.waffle", json.loads(sample_project())
                    if status:
                        design["revision"] = {"letter": "A", "status": status}
                    write_design(path, design)
                    server = Server(self, path)
                    for (name, args), refusal in (
                            (("move_component", {"component": "R1", "dx": 2, "dy": 1, "mode": "proposal"}), edit),
                            (("run_command", {"command": "set_variant", "args": {"variant": None}, "mode": "proposal"}), variant)):
                        failed, text = server.call(name, args)
                        self.assertEqual(failed, refusal is not None, text[:400])
                        if refusal:
                            self.assertIn(refusal, text)

class FolderDocumentLocks(unittest.TestCase):
    """MCP folder commits refuse writes to documents actively locked by another editing session
    via <manifest>.d-*.waffle-lock sidecars unless WAFFLE_MCP_FORCE_LOCKED=1."""

    def test_check_document_locks_unit(self):
        import threading
        from unittest.mock import patch
        import folder_files
        now_ms = 1_700_000_000_000
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = root / "Board.waffle"
            manifest.write_text(
                '{"kind":"project","formatVersion":"2.0","id":"p1"}\n'
                '{"kind":"document","id":"pcb","name":"Main Board","path":"Main Board.wpcb"}\n'
                '{"kind":"document","id":"sch","name":"Main Sheet","path":"Main Sheet.wsch"}\n'
                '{"kind":"document","id":"odd/doc id","name":"Odd","path":"Odd.wsch"}\n',
                encoding="utf-8",
            )
            pcb_plan = [{"path": "Main Board.wpcb", "text": '{"kind":"pcb","id":"pcb","name":"Main Board"}\n'}]
            sch_plan = [{"path": "Main Sheet.wsch", "text": '{"kind":"schematic","id":"sch","name":"Main Sheet"}\n'}]
            odd_plan = [{"path": "Odd.wsch", "text": '{"kind":"schematic","id":"odd/doc id","name":"Odd"}\n'}]

            # 1. Active <manifest>.d-pcb.waffle-lock blocks pcb write, allows sch write.
            sidecar = root / "Board.waffle.d-pcb.waffle-lock"
            sidecar.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-1234", "session": "sess-alice", "pid": 42,
                "written": now_ms - 5_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Alice"}
            }), encoding="utf-8")
            with self.assertRaises(folder_files.FolderError) as ctx:
                folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
            self.assertEqual(ctx.exception.code, "document_locked")
            self.assertEqual(ctx.exception.state, "locked")
            self.assertIn("Alice", str(ctx.exception))
            self.assertEqual(folder_files.check_document_locks(manifest, sch_plan, now_ms=now_ms), [])
            # Override via force_locked=True allows writing.
            self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, force_locked=True, now_ms=now_ms), [])
            # Stale lock (> LOCK_STALE_MS) from another machine FAILS CLOSED (clock skew / sleep protection).
            stale_now = now_ms + folder_files.LOCK_STALE_MS + 60_000
            with self.assertRaises(folder_files.FolderError) as stale_ctx:
                folder_files.check_document_locks(manifest, pcb_plan, now_ms=stale_now)
            self.assertEqual(stale_ctx.exception.code, "document_locked")
            self.assertIn("stale", str(stale_ctx.exception).lower())
            self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, force_locked=True, now_ms=stale_now), [])
            # Real OS dead-PID liveness check on THIS machine (no monkeypatch of _process_alive_on_this_machine).
            boot = folder_files._darwin_boot_mark() if sys.platform == "darwin" else folder_files.linux_boot_mark() if sys.platform.startswith("linux") else ""
            if boot:
                child = subprocess.Popen([sys.executable, "-c", ""])
                child.wait()
                own_started = folder_files._darwin_process_started(os.getpid()) if sys.platform == "darwin" else folder_files.linux_process_started(os.getpid())
                with patch.object(folder_files, "_local_machine_id", lambda: "remote-machine-1234"):
                    # Dead child PID on this boot -> skipped cleanly.
                    sidecar.write_text(json.dumps({
                        "atrium-lock": 1, "machine": "remote-machine-1234", "session": "sess-dead", "pid": child.pid,
                        "started": f"{boot}:1", "written": now_ms - 1_000,
                        "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Dead"}
                    }), encoding="utf-8")
                    self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms), [])
                    # Live current PID with matching start time -> still blocks.
                    sidecar.write_text(json.dumps({
                        "atrium-lock": 1, "machine": "remote-machine-1234", "session": "sess-live", "pid": os.getpid(),
                        "started": f"{boot}:{own_started}", "written": now_ms - 1_000,
                        "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Live"}
                    }), encoding="utf-8")
                    with self.assertRaises(folder_files.FolderError) as live_ctx:
                        folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                    self.assertEqual(live_ctx.exception.code, "document_locked")
                    self.assertIn("Live", str(live_ctx.exception))
            sidecar.unlink()

            # 2. Hashed sidecar key for non-alphanumeric doc IDs (<manifest>.d-h*.waffle-lock) blocks write.
            odd_key = folder_files.doc_lock_key("odd/doc id")
            self.assertTrue(odd_key.startswith("d-h"))
            odd_lock = root / f"Board.waffle.{odd_key}.waffle-lock"
            odd_lock.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-5678", "session": "sess-bob", "pid": 99,
                "written": now_ms - 2_000, "data": {"kind": "edit", "doc": "odd/doc id", "docName": "Odd", "name": "Bob"}
            }), encoding="utf-8")
            with self.assertRaises(folder_files.FolderError) as ctx2:
                folder_files.check_document_locks(manifest, odd_plan, now_ms=now_ms)
            self.assertEqual(ctx2.exception.code, "document_locked")
            self.assertIn("Bob", str(ctx2.exception))
            odd_lock.unlink()

            # 3. Case-insensitive prefix/suffix/key matching on macOS/Windows (fold=True).
            mixed = root / "board.waffle.D-PCB.WAFFLE-LOCK"
            mixed.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-case", "session": "sess-case", "pid": 55,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Carol"}
            }), encoding="utf-8")
            with patch.object(folder_files.sys, "platform", "darwin"):
                # Valid record with mixed-case manifest prefix/suffix/key matches pcb and reports owner Carol (not corrupt/unreadable).
                with self.assertRaises(folder_files.FolderError) as case_ctx:
                    folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                self.assertEqual(case_ctx.exception.code, "document_locked")
                self.assertIn("Carol", str(case_ctx.exception))
                self.assertNotIn("unreadable", str(case_ctx.exception))
            mixed.unlink()
            mixed_prefix = root / "board.waffle.d-pcb.WAFFLE-LOCK"
            mixed_prefix.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-case", "session": "sess-case", "pid": 55,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Carol"}
            }), encoding="utf-8")
            with patch.object(folder_files.sys, "platform", "darwin"):
                with self.assertRaises(folder_files.FolderError) as prefix_ctx:
                    folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                self.assertEqual(prefix_ctx.exception.code, "document_locked")
                self.assertIn("Carol", str(prefix_ctx.exception))
            mixed_prefix.unlink()

            # 4. Corrupt/unreadable sidecars: 0-byte, >16 KiB oversized, and symlink ignored.
            corrupt = root / "Board.waffle.d-pcb.waffle-lock"
            corrupt.write_bytes(b"")
            os.utime(corrupt, (now_ms / 1000, now_ms / 1000))
            with self.assertRaises(folder_files.FolderError) as ctx3:
                folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
            self.assertEqual(ctx3.exception.code, "document_locked")
            self.assertIn("unreadable", str(ctx3.exception))
            with self.assertRaises(folder_files.FolderError) as ctx3_old:
                folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms + folder_files.LOCK_STALE_MS + 120_000)
            self.assertEqual(ctx3_old.exception.code, "document_locked")
            self.assertIn("unreadable", str(ctx3_old.exception))
            # Oversized (> LOCK_TEXT_CAP = 16 KiB) regular sidecar fails closed as unreadable (never silently skipped).
            corrupt.write_bytes(b"x" * (folder_files.LOCK_TEXT_CAP + 512))
            self.assertEqual(folder_files._read_lock_sidecar(corrupt)[0], None)
            with self.assertRaises(folder_files.FolderError) as big_ctx:
                folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
            self.assertEqual(big_ctx.exception.code, "document_locked")
            self.assertIn("unreadable", str(big_ctx.exception))
            corrupt.unlink()

            # 5. Heartbeat atomic-rename race:
            # (a) Sidecar unlinked between listdir and open is treated as absent (not corrupt).
            real_listdir = os.listdir
            with patch.object(folder_files.os, "listdir", lambda p: [*real_listdir(p), "Board.waffle.d-pcb.waffle-lock"]):
                self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms), [])
            # (b) Concurrent atomic os.replace heartbeat never produces a false-open or false-unreadable read.
            stop = threading.Event()
            writer_err = []
            payload = lambda seq: json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-race", "session": "sess-race", "pid": 77,
                "written": now_ms + seq, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Alice"}
            }).encode("utf-8")
            sidecar.write_bytes(payload(0))

            def heartbeat():
                try:
                    seq = 1
                    while not stop.is_set():
                        tmp = root / f".waffle.pending-race-{seq}.waffle-lock"
                        tmp.write_bytes(payload(seq))
                        os.replace(tmp, sidecar)
                        seq += 1
                except Exception as exc:  # pragma: no cover
                    writer_err.append(exc)

            worker = threading.Thread(target=heartbeat, daemon=True)
            worker.start()
            try:
                for _ in range(40):
                    with self.assertRaises(folder_files.FolderError) as race_ctx:
                        folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                    self.assertEqual(race_ctx.exception.code, "document_locked")
                    self.assertIn("Alice", str(race_ctx.exception))
                    self.assertNotIn("unreadable", str(race_ctx.exception))
            finally:
                stop.set()
                worker.join(timeout=5)
            self.assertEqual(writer_err, [])
            sidecar.unlink()

            if os.name != "nt":
                target = root / "outside.txt"
                target.write_text("secret", encoding="utf-8")
                corrupt.symlink_to(target)
                self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms), [])
                corrupt.unlink()

    def test_mcp_server_respects_active_folder_locks(self):
        ensure_native_host()
        import time
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "S.waffle"
            design = json.loads(sample_project())
            write_design(path, design)
            # Place an active .waffle-lock sidecar for the PCB document "pcb" from another machine.
            now_ms = int(time.time() * 1000)
            pcb_lock = path.parent / f"{path.name}.d-{P}.waffle-lock"
            pcb_lock.write_text(json.dumps({
                "atrium-lock": 1, "machine": "other-workstation-9999", "session": "other-win", "pid": 9999,
                "written": now_ms, "data": {"kind": "edit", "doc": P, "docName": "Board", "name": "Alice"}
            }), encoding="utf-8")
            before = authored_files(path.parent)
            server = Server(self, path, ["--allow-write"])
            res = server.request("tools/call", {"name": "move_component", "arguments": {"component": "R1", "dx": 1, "dy": 0, "mode": "write"}})
            self.assertTrue(res["isError"], res["content"][0]["text"])
            self.assertEqual(res["structuredContent"]["error"]["code"], "document_locked")
            self.assertIn("Alice", res["content"][0]["text"])
            self.assertEqual(authored_files(path.parent), before, "refused write leaves every authored file untouched")
            # Writing to the unlocked schematic sheet still succeeds while pcb is locked.
            sch_res = server.request("tools/call", {"name": "add_net_label", "arguments": {"sheet": S, "text": "UNLOCKED_OK", "x": 50, "y": 50, "mode": "write"}})
            self.assertFalse(sch_res["isError"], sch_res["content"][0]["text"])
            # With WAFFLE_MCP_FORCE_LOCKED=1, the locked PCB write is explicitly overridden.
            forced = Server(self, path, ["--allow-write"], WAFFLE_MCP_FORCE_LOCKED="1")
            forced_res = forced.request("tools/call", {"name": "move_component", "arguments": {"component": "R1", "dx": 1, "dy": 0, "mode": "write"}})
            self.assertFalse(forced_res["isError"], forced_res["content"][0]["text"])

    def test_packaged_stage_imports_folder_files(self):
        """Packaged payload stages native/collab_lock_common.py so mcp/folder_files.py imports without the repo root."""
        with tempfile.TemporaryDirectory() as temp:
            staged = Path(temp) / "staged"
            subprocess.run(
                [sys.executable, "-B", str(ROOT / "scripts" / "package_payload.py"), "stage", str(staged)],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertTrue((staged / "native" / "collab_lock_common.py").is_file())
            code = (
                "import sys; from pathlib import Path; "
                "staged = Path(sys.argv[1]).resolve(); "
                "sys.path.insert(0, str(staged / 'native')); "
                "sys.path.insert(0, str(staged / 'mcp')); "
                "import folder_files, collab_lock_common; "
                "assert Path(folder_files.__file__).resolve().parent == staged / 'mcp'; "
                "assert Path(collab_lock_common.__file__).resolve().parent == staged / 'native'; "
                "assert folder_files.doc_lock_key('pcb') == 'd-pcb'"
            )
            proc = subprocess.run(
                [sys.executable, "-I", "-B", "-c", code, str(staged)],
                cwd=str(staged),
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_windows_reparse_tag_filtering(self):
        """On Windows, non-surrogate reparse tags (Cloud Files / OneDrive 0x9000101A) still block,
        while name-surrogate reparse tags (symlink 0xA000000C) are ignored."""
        from types import SimpleNamespace
        from unittest.mock import patch
        import folder_files
        now_ms = 1_700_000_000_000
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = root / "Board.waffle"
            sidecar = root / "Board.waffle.d-pcb.waffle-lock"
            sidecar.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-win", "session": "sess-win", "pid": 88,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Alice"}
            }), encoding="utf-8")
            pcb_plan = [{"id": "pcb", "name": "Main Board", "path": "Main Board.wpcb"}]
            real_lstat = os.lstat

            def fake_lstat(tag):
                def _lstat(p):
                    st = real_lstat(p)
                    return SimpleNamespace(st_mode=st.st_mode, st_mtime=st.st_mtime, st_size=st.st_size, st_reparse_tag=tag)
                return _lstat

            # IO_REPARSE_TAG_CLOUD_1 (0x9000101A): bit 29 (IO_REPARSE_TAG_NAME_SURROGATE) is 0 -> still blocks!
            with patch.object(folder_files.os, "name", "nt"), patch.object(folder_files.os, "lstat", fake_lstat(0x9000101A)), \
                    patch.object(folder_files, "_local_machine_id", lambda: "local-machine-win"):
                found = folder_files._read_lock_sidecar(sidecar)
                self.assertIsNotNone(found)
                self.assertIsInstance(found[0], bytes)
                with self.assertRaises(folder_files.FolderError) as ctx:
                    folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                self.assertEqual(ctx.exception.code, "document_locked")
                self.assertIn("Alice", str(ctx.exception))

            # IO_REPARSE_TAG_SYMLINK (0xA000000C): bit 29 (IO_REPARSE_TAG_NAME_SURROGATE) is 1 -> ignored!
            with patch.object(folder_files.os, "name", "nt"), patch.object(folder_files.os, "lstat", fake_lstat(0xA000000C)), \
                    patch.object(folder_files, "_local_machine_id", lambda: "local-machine-win"):
                self.assertIsNone(folder_files._read_lock_sidecar(sidecar))
                self.assertEqual(folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms), [])

    def test_collab_lock_common_windows_import_skips_cdll(self):
        """On Windows, _init_rename_noreplace() returns None without calling ctypes.CDLL(None)."""
        from unittest.mock import MagicMock, patch
        import folder_files  # ensures native/ is on sys.path
        import collab_lock_common
        cdll_mock = MagicMock(side_effect=TypeError("LoadLibrary() argument 1 must be str, not None"))
        with patch.object(collab_lock_common.sys, "platform", "win32"), patch.object(collab_lock_common.ctypes, "CDLL", cdll_mock):
            self.assertIsNone(collab_lock_common._init_rename_noreplace())
            cdll_mock.assert_not_called()
        with patch.object(collab_lock_common.sys, "platform", "linux"), patch.object(collab_lock_common.ctypes, "CDLL", cdll_mock):
            self.assertIsNone(collab_lock_common._init_rename_noreplace())
            cdll_mock.assert_called_once_with(None, use_errno=True)

    def test_commit_without_documents_resolves_splice_delete_base64_and_fails_closed(self):
        """FolderFiles.commit(documents=None) still blocks locked docs on splice/remove/base64 plans
        and fails closed if an edited document member path cannot be resolved against the manifest."""
        import base64
        from unittest.mock import MagicMock
        import folder_files
        now_ms = 1_700_000_000_000
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = root / "Board.waffle"
            manifest.write_text(
                '{"kind":"project","formatVersion":"2.0","id":"p1"}\n'
                '{"kind":"document","id":"pcb","name":"Main Board","path":"Main Board.wpcb"}\n'
                '{"kind":"document","id":"sch","name":"Main Sheet","path":"Main Sheet.wsch"}\n',
                encoding="utf-8",
            )
            sidecar = root / "Board.waffle.d-pcb.waffle-lock"
            sidecar.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-splice", "session": "sess-alice", "pid": 42,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Alice"}
            }), encoding="utf-8")

            ff = folder_files.FolderFiles.__new__(folder_files.FolderFiles)
            ff.path = manifest
            ff.pipe = MagicMock()
            ff.native = None

            b64_pcb = base64.b64encode(b'{"kind":"pcb","id":"pcb","name":"Main Board"}\n').decode("ascii")
            b64_no_header = base64.b64encode(b"opaque-binary-or-partial").decode("ascii")
            cases = [
                ("splice", [{"path": "Main Board.wpcb", "splice": {"base": "abc", "edits": []}}]),
                ("remove", [{"path": "Main Board.wpcb", "remove": True}]),
                ("base64-header", [{"path": "Main Board.wpcb", "data": b64_pcb}]),
                ("base64-manifest", [{"path": "Main Board.wpcb", "data": b64_no_header}]),
            ]
            for label, plan in cases:
                with self.subTest(plan=label):
                    with self.assertRaises(folder_files.FolderError) as ctx:
                        ff.commit("p1", plan, {}, documents=None)
                    self.assertEqual(ctx.exception.code, "document_locked")
                    self.assertIn("Alice", str(ctx.exception))
            ff.pipe.call.assert_not_called()

            # Unresolvable document member path (not in manifest, no inline id) fails closed!
            with self.assertRaises(folder_files.FolderError) as unknown_ctx:
                ff.commit("p1", [{"path": "Unknown.wpcb", "splice": {"base": "abc", "edits": []}}], {}, documents=None)
            self.assertEqual(unknown_ctx.exception.code, "document_locked")
            self.assertIn("Unknown.wpcb", str(unknown_ctx.exception))
            ff.pipe.call.assert_not_called()

            # Unlocked schematic splice resolves via manifest and proceeds cleanly.
            ff.pipe.call.return_value = {"transaction": "tx1", "hashes": {}}
            self.assertEqual(
                ff.commit("p1", [{"path": "Main Sheet.wsch", "splice": {"base": "abc", "edits": []}}], {}, documents=None),
                {"transaction": "tx1", "hashes": {}},
            )
            ff.pipe.call.assert_called_once()

            # Non-document manifest splice does not fail closed.
            self.assertEqual(
                folder_files.check_document_locks(manifest, [{"path": "Board.waffle", "splice": {"base": "abc", "edits": []}}], now_ms=now_ms),
                [],
            )

    def test_lock_check_ignores_256_cap_for_unrelated_sidecars(self):
        """More than LOCK_LIST_CAP (256) unrelated .waffle-lock files never cause check_document_locks to fail open."""
        from unittest.mock import patch
        import folder_files
        now_ms = 1_700_000_000_000
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            manifest = root / "Board.waffle"
            manifest.write_text(
                '{"kind":"project","formatVersion":"2.0","id":"p1"}\n'
                '{"kind":"document","id":"pcb","name":"Main Board","path":"Main Board.wpcb"}\n',
                encoding="utf-8",
            )
            # Create 300 unrelated sidecars sorting alphabetically before d-pcb.
            for idx in range(300):
                (root / f"Board.waffle.d-aaa{idx:03d}.waffle-lock").write_text("{}", encoding="utf-8")
            sidecar = root / "Board.waffle.d-pcb.waffle-lock"
            sidecar.write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-cap", "session": "sess-cap", "pid": 42,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Alice"}
            }), encoding="utf-8")
            pcb_plan = [{"id": "pcb", "name": "Main Board", "path": "Main Board.wpcb"}]

            for plat in ("linux", "darwin"):
                with self.subTest(platform=plat), patch.object(folder_files.sys, "platform", plat):
                    with self.assertRaises(folder_files.FolderError) as ctx:
                        folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                    self.assertEqual(ctx.exception.code, "document_locked")
                    self.assertIn("Alice", str(ctx.exception))

            # Also verify case-variant sidecar past 300 unrelated files on fold=True.
            sidecar.unlink()
            (root / "board.waffle.D-PCB.WAFFLE-LOCK").write_text(json.dumps({
                "atrium-lock": 1, "machine": "remote-machine-cap", "session": "sess-cap", "pid": 42,
                "written": now_ms - 1_000, "data": {"kind": "edit", "doc": "pcb", "docName": "Main Board", "name": "Carol"}
            }), encoding="utf-8")
            with patch.object(folder_files.sys, "platform", "darwin"):
                with self.assertRaises(folder_files.FolderError) as ctx2:
                    folder_files.check_document_locks(manifest, pcb_plan, now_ms=now_ms)
                self.assertEqual(ctx2.exception.code, "document_locked")
                self.assertIn("Carol", str(ctx2.exception))

    def test_doc_lock_key_utf16_parity_with_js(self):
        """Python doc_lock_key matches JS WaffleCollabLock.docKey on ASCII, BMP, and non-BMP Unicode IDs."""
        import folder_files  # ensures native/ is on sys.path
        import collab_lock_common
        samples = [
            "pcb",
            "sheet-1_main",
            "odd/doc id",
            "x" * 65,
            "café-Ω",
            "board-😀",
            "pcb-🚀/1",
            "𐐷-sheet",
        ]
        jsc = jsc_cli_path()
        node = shutil.which("node")
        if jsc:
            js_code = (
                f"load({json.dumps(str(ROOT / 'app/kernel/trace/kernel-host.js'))});\n"
                f"load({json.dumps(str(ROOT / 'app/packages/collab-ui/collab-lock.js'))});\n"
                f"print(JSON.stringify({json.dumps(samples)}.map(s => WaffleCollabLock.docKey(s))));\n"
            )
            out = subprocess.check_output([jsc, "-e", js_code], text=True).strip()
            expected = json.loads(out)
        elif node:
            js_code = (
                f"require({json.dumps(str(ROOT / 'app/packages/collab-ui/collab-lock.js'))});\n"
                f"console.log(JSON.stringify({json.dumps(samples)}.map(s => globalThis.WaffleCollabLock.docKey(s))));\n"
            )
            out = subprocess.check_output([node, "-e", js_code], text=True).strip()
            expected = json.loads(out)
        else:
            self.skipTest("Neither jsc nor node available to cross-check JS WaffleCollabLock.docKey")
        actual = [collab_lock_common.doc_lock_key(s) for s in samples]
        self.assertEqual(actual, expected)

    def test_windows_dead_pid_detection(self):
        """Windows dead-PID liveness compares HKCU\\Software\\WaffleSignIn\\mark and GetProcessTimes ticks."""
        import ctypes
        from types import SimpleNamespace
        from unittest.mock import patch
        import folder_files  # ensures native/ is on sys.path
        import collab_lock_common

        boot_mark = "win-signin-mark-abc"
        creation_ft = 133_500_000_000_000_000  # FILETIME (100ns since 1601-01-01)
        expected_ticks = str(creation_ft + 504_911_232_000_000_000)

        class FakeKey:
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def make_winreg(mark):
            return SimpleNamespace(
                HKEY_CURRENT_USER=0x80000001,
                OpenKey=lambda root, sub: FakeKey(),
                QueryValueEx=lambda key, name: (mark, 1),
            )

        def make_kernel32(*, handle=101, last_error=0, exit_code=259, filetime=creation_ft, times_ok=1):
            closed = []

            def open_process(access, inherit, pid):
                self.assertEqual(access, 0x1000)
                return handle

            def get_exit_code(h, out_ptr):
                out_ptr._obj.value = exit_code
                return 1

            def get_process_times(h, creation_ptr, exit_ptr, kernel_ptr, user_ptr):
                if not times_ok:
                    return 0
                creation_ptr._obj.dwLowDateTime = filetime & 0xFFFFFFFF
                creation_ptr._obj.dwHighDateTime = (filetime >> 32) & 0xFFFFFFFF
                return 1

            def close_handle(h):
                closed.append(h)
                return 1

            k32 = SimpleNamespace(
                OpenProcess=open_process,
                GetLastError=lambda: last_error,
                GetExitCodeProcess=get_exit_code,
                GetProcessTimes=get_process_times,
                CloseHandle=close_handle,
                closed=closed,
            )
            return k32

        base_rec = {
            "machine": "win-machine-1",
            "pid": 4242,
            "started": f"{boot_mark}:{expected_ticks}",
        }

        with patch.object(collab_lock_common.os, "name", "nt"), \
                patch.object(collab_lock_common.sys, "platform", "win32"):
            # 1. Non-existent PID (OpenProcess -> 0, ERROR_INVALID_PARAMETER = 87) -> dead (False).
            k32 = make_kernel32(handle=0, last_error=87)
            with patch.dict(sys.modules, {"winreg": make_winreg(boot_mark)}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertFalse(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))

            # 2. Exited process (GetExitCodeProcess != STILL_ACTIVE 259) -> dead (False), handle closed.
            k32 = make_kernel32(handle=202, exit_code=0)
            with patch.dict(sys.modules, {"winreg": make_winreg(boot_mark)}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertFalse(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))
                self.assertEqual(k32.closed, [202])

            # 3. Live process with matching start ticks -> alive (True), handle closed.
            k32 = make_kernel32(handle=303, exit_code=259, filetime=creation_ft)
            with patch.dict(sys.modules, {"winreg": make_winreg(boot_mark)}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertTrue(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))
                self.assertEqual(k32.closed, [303])

            # 4. Reused PID with different creation time -> dead (False).
            k32 = make_kernel32(handle=404, exit_code=259, filetime=creation_ft + 5_000_000)
            with patch.dict(sys.modules, {"winreg": make_winreg(boot_mark)}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertFalse(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))
                self.assertEqual(k32.closed, [404])

            # 5. Access denied (ERROR_ACCESS_DENIED = 5) -> cannot tell -> fail closed (True).
            k32 = make_kernel32(handle=0, last_error=5)
            with patch.dict(sys.modules, {"winreg": make_winreg(boot_mark)}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertTrue(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))

            # 6. Different Windows sign-in mark -> fail closed (True).
            k32 = make_kernel32(handle=0, last_error=87)
            with patch.dict(sys.modules, {"winreg": make_winreg("other-signin-mark")}), \
                    patch.object(ctypes, "windll", SimpleNamespace(kernel32=k32), create=True):
                self.assertTrue(collab_lock_common.process_alive_on_this_machine(base_rec, "win-machine-1"))


if __name__ == "__main__":
    unittest.main()
