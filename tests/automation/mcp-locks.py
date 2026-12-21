"""Object locks in the MCP server: every tool that can change the open design runs on the sample with every object
locked and on the same sample unlocked. A new editing tool fails the test until it has a case or a reason.

tests/core/object-locks.cjs has the rule (Waffle.locks in app/kernel/model/model.js).

Run: python3 tests/automation/mcp-locks.py
"""
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
from mcp_stdio import Client, HeadlessFixture, SERVER, close_stdio
from native_sample import ensure_native_host, read_design, revision, write_design

S, P = "sch", "pcb"
IDF = """.HEADER
BOARD_FILE 3.0 "Mechanical" 2026/12/20.00:00:00 1
Board MM
.END_HEADER
.PLACEMENT
Resistor "10k" R1
15 15 0 90 TOP PLACED
.END_PLACEMENT
"""


def sample_project():
    spec = importlib.util.spec_from_file_location("mcp_tests", ROOT / "tests/automation/mcp.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.sample_project()


def open_fields():
    """The fields a lock leaves open, from the list in Waffle.locks."""
    text = (ROOT / "app/kernel/model/model.js").read_text(encoding="utf-8")
    return set(re.findall(r"^ {6}(\w+): \"", re.search(r"const OPEN = Object\.freeze\(\{(.*?)\n    \}", text, re.S).group(1), re.M))


class Server(Client):
    def __init__(self, test, path, flags=()):
        self.test, self.seq = test, 0
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(path), *flags], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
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
        "pour_polygons": [({"document_id": P, "polygon_ids": ["gndpour"], "settings": {"net": "VDD", "layer": "Top"}}, "refused"),
                          ({"document_id": P, "polygon_ids": ["gndpour"], "settings": {"name": "Plane"}}, "refused"),
                          ({"document_id": P, "action": "shelve"}, "refused"), ({"document_id": P, "action": "repour"}, "kept")],
        "propose_component_edits": [({"changes": [{"component_id": "b-R1", "field": "x", "value": 12}]}, "refused"), ({"changes": [{"component_id": "b-R1", "field": "value", "value": "9k"}]}, "open")],
        "move_component": [({"component": "R1", "dx": 2, "dy": 1}, "refused")],
        "delete_items": [({"document_id": P, "ids": ["thin"]}, "refused")],
        "run_script": [({"code": "await api.transaction('Move', tx => tx.update('b-R1', {x: 12}));"}, "refused"),
                       ({"code": "await api.transaction('Value', tx => tx.update('b-R1', {value: '9k'}));"}, "open")],
        "pipeline": [({"steps": [{"tool": "annotate", "args": {}}, {"tool": "pour_polygons", "args": {"document_id": P, "action": "shelve"}}]}, "refused")],
        "edit_generic_part": [({"designator": "R9", "value": "47k"}, "open"), ({"designator": "R9", "package": "0805"}, "refused")],
        "annotate": [({}, "open")], "optimise_bom": [({}, "kept")],
        "run_command": [({"command": "edit_components", "args": {"document_id": P, "changes": [{"component_id": "b-R1", "value": "9k"}]}}, "open"),
                        ({"command": "edit_components", "args": {"document_id": P, "changes": [{"component_id": "b-R1", "value": "9k", "x": 12}]}}, "refused"),
                        ({"command": "delete_document", "args": {"document_id": P}}, "deleted")],
        "autoroute": [({"document_id": P, "time_limit_ms": 2000}, "kept")], "fanout": [({"document_id": P}, "kept")],
        "route_connection": [({"document_id": P, "from": {"component": "J1", "pad": "1"}, "to": {"component": "C2", "pad": "1"}, "net": "VDD"}, "kept")],
        "multi_route": [({"document_id": P, "starts": [{"component": "R2", "pad": "1"}, {"component": "J2", "pad": "1"}], "to": [24, 15]}, "kept")], "route_bus": [({"document_id": P, "nets": ["VDD", "VIN"], "from": [6, 4], "waypoints": [[8, 3]]}, "kept")],
        "propose_placement": [({"document_id": P, "scope": "all", "constraints": {"rip_up": True}, "seed": 3}, "refused")], "place_support_components": [({"document_id": P}, "kept")],
        "propose_routing": [({"document_id": P, "time_limit_ms": 2000}, "kept")], "propose_planes": [({"document_id": P}, "kept")],
        "place_part": [({"def": "std-r", "x": 92.71, "y": 78.74, "sheet": S}, "kept")],
        "place_generic_part": [({"family": "resistor", "x": 92.71, "y": 78.74, "document_id": S, "split_wire": True}, "kept")],
        "add_wire": [({"sheet": S, "points": [[92.71, 78.74], [92.71, 120.65]], "allow_join": True}, "kept")],
        "add_net_label": [({"sheet": S, "text": "VIN", "x": 92.71, "y": 78.74}, "kept")], "add_power_port": [({"sheet": S, "net": "GND", "x": 92.71, "y": 78.74}, "kept")],
        "connect": [({"sheet": S, "net": "VIN", "pins": [{"designator": "R2", "pin": "1"}, {"designator": "C1", "pin": "1"}], "allow_join": True}, "kept")],
        "update_pcb": [({"document_id": P}, "kept")], "import_netlist": [({"text": "[\nR1\n0603\n1k\n]\n(\nA\nR1-1\n)\n", "format": "protel"}, "kept")],
        "update_parts_from_library": [({"def_id": "std-r"}, "kept")], "replicate_layout": [({"document_id": P}, "no rooms")],
        "stackup_propose": [({"document_id": P, "preset": "4"}, "kept")], "set_board_outline": [({"document_id": P, "rect": [0, 0, 50, 40]}, "kept")],
        "topology": [({"document_id": P, "action": "set_order", "net": "GND", "order": ["C1.2", "C2.2"]}, "kept")], "xsignals": [({"document_id": P, "action": "add", "xsignals": [{"name": "X", "from": {"ref": "J1", "pin": "2"}, "to": {"ref": "R1", "pin": "1"}}]}, "kept")],
        "signals": [({"document_id": P, "action": "declare", "name": "CLK", "nets": ["VIN"]}, "kept")],
        "transplant_layout_block": [({"document_id": P, "source": {"document_id": P, "components": ["R1", "C1"]}, "at": [60, 10]}, "kept")], "import_mcad_changes": [({"document_id": P, "text": IDF, "format": "idf", "accept": "all"}, "refused")],
        "notebook_widgets": [({"action": "add", "document_id": S, "type": "todo", "x": 10, "y": 100}, "kept")], "run_extension_command": [({"command": "none"}, "no extension")],
    }
    # Tools that cannot change an object of the open design, and what they write.
    ELSEWHERE = {
        "files beside the design": {"generate_fabrication", "generate_bom", "export_drawing", "import_design", "export_design", "export_kicad", "export_altium", "export_step", "render",
                                    "export_pdf", "release", "run_output_job", "export_netlist", "export_idx"},
        "records of the project or a document": {"query", "waive", "waivers", "constraints", "propose_rule_change", "apply_fab_preset", "add_comment", "resolve_comment", "extract_layout_block"},
        "the library": {"create_footprint", "create_symbol", "create_symbol_from_table", "library_import", "add_library_part"},
        "a document of its own": {"panelize", "edit_drawing"},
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


class LockedRevision(HeadlessFixture):
    """The board revision lock: the gate in automation.py reads WaffleRevisionRecord's decision from the load. A design
    edit to a released or obsolete revision is refused; the active-variant switch is not. A status this Waffle does not
    know is refused as invalid unless the project is from a newer Waffle (tests/project/variants-revisions.cjs: locked).
    tests/core/revision-lock.cjs has the rule; tests/project/variants-revisions.cjs runs apply_proposal on it."""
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

    def test_a_valid_proposal_to_a_released_design_is_refused_as_read_only(self):
        """apply_proposal with write, after a real release: a design edit the revision checks accept is refused with
        read_only_revision and nothing is written (a proposal the checks refuse says why: tests/automation/mcp.py)."""
        self.start("--allow-write")
        overrides = [{"check": c, "reason": "lock"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"letter": "D", "overrides": overrides}}, timeout=120)
        saved, doc = self.path.read_bytes(), read_design(self.path)["documents"][0]
        # A proposal file for this saved folder (set_revision_status may run on a released design), made a design edit.
        path = Path(self.tool("run_command", {"command": "set_revision_status", "args": {"revision": "D", "status": "obsolete"}})["proposal_file"])
        proposal = json.loads(path.read_text())
        proposal["ops"] = [{"op": "set", "target": "document", "id": doc["id"], "path": ["name"], "before": doc["name"], "after": doc["name"] + " late"}]
        path.write_text(json.dumps(proposal))
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        planned = self.tool("apply_proposal", {"file": path.name, "mode": "plan"}, timeout=120)
        self.assertEqual(planned["total"], 1, "a released design can still be reviewed")
        result = self.request("tools/call", {"name": "apply_proposal", "arguments": {"file": path.name, "mode": "write",
                              "proposal_sha256": digest, "source_sha256": revision(self.path)}}, 180)["result"]
        self.assertTrue(result.get("isError"))
        self.assertEqual(result["structuredContent"]["error"]["code"], "read_only_revision")
        self.assertIn("Rev D is released and read-only", result["content"][0]["text"])
        self.assertEqual(self.path.read_bytes(), saved, "nothing was written")

if __name__ == "__main__":
    unittest.main()
