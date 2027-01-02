"""Black-box JSON-RPC tests for the project-bound MCP stdio server."""
import base64
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
import zipfile
import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import authored_files, evaluate, make_sample, read_design, revision, write_design
from board_runner import resolve
from mcp_stdio import Client, HeadlessFixture, SERVER

HEADLESS_TOOLS = {"create_footprint", "create_symbol", "validate_library_def", "update_parts_from_library", "run_output_job", "run_erc", "run_drc", "list_rules", "get_rule", "propose_rule_change", "generate_fabrication", "generate_bom",
                  "annotate", "stackup_get", "stackup_propose", "net_lengths", "matched_length_report", "pour_copper",
                  "route_connection", "autoroute_nets", "fanout", "replicate_layout", "run_script", "export_kicad", "export_step", "show_picture", "export_pdf", "pipeline", "optimise_bom",
                  "place_part", "add_wire", "add_net_label", "add_power_port", "set_board_outline", "update_board", "move_parts", "delete_objects"}

HEADLESS_TOOLS |= {"via_stub_report", "list_rule_sets", "apply_proposal"}

HEADLESS_TOOLS |= {"list_translators", "import_design", "export_design"}
HEADLESS_TOOLS |= {"calculate"}
HEADLESS_TOOLS |= {"panelize"}  # panelization
HEADLESS_TOOLS |= {"assembly_report", "edit_assembly", "export_assembly_step", "release_assembly"}  # product assemblies
HEADLESS_TOOLS |= {"edit_drawing", "export_drawing"}  # draftsman drawings
HEADLESS_TOOLS |= {"run_command", "list_commands"}  # headless-parity
HEADLESS_TOOLS |= {"find_objects"}  # Design Query search and count as a tool

HEADLESS_TOOLS |= {"via_stub_report", "list_rule_sets"}
HEADLESS_TOOLS |= {"constraints"}
HEADLESS_TOOLS |= {"mcad_status", "import_mcad_changes", "export_idx"}  # ECAD-MCAD (mcp/mcad.py; tests/formats/mcad-mcp.py)
HEADLESS_TOOLS |= {"si_analysis", "stress_check"}  # SI-lite, component stress
HEADLESS_TOOLS |= {"pdn_analyze"}  # PDN Analyzer
HEADLESS_TOOLS |= {"thermal_analyze", "current_capacity_check"}  # thermal: temperature rise map, IPC-2152
HEADLESS_TOOLS |= {"extract_parasitics", "emc_screen"}  # PEEC parasitics, EMC screening
HEADLESS_TOOLS |= {"si_simulate"}  # Signal Integrity extension engine (extensions/si)
HEADLESS_TOOLS |= {"xsignals", "topology", "field_solve"}  # high-speed suite
HEADLESS_TOOLS |= {"signals"}  # signals and tags (signals-panel.js)
HEADLESS_TOOLS |= {"suggest_route"}  # Route Suggestions (read-only)
HEADLESS_TOOLS |= {"propose_placement", "propose_routing", "propose_planes"}  # AI placement
HEADLESS_TOOLS |= {"place_support_components"}  # schematic <-> PCB sync, support placement
HEADLESS_TOOLS |= {"drc_waivers"}  # DRC waivers saved with the board
HEADLESS_TOOLS |= {"impedance_plan"}  # impedance-directives §10 (read-only)
HEADLESS_TOOLS |= {"export_altium"}  # Altium ASCII project export (preview)
HEADLESS_TOOLS |= {"find_parts", "add_library_part", "connect_pins", "read_netlist", "validate_netlist", "export_netlist", "import_netlist", "multi_route", "route_bus"}  # authoring v2, netlists, multi-route
HEADLESS_TOOLS |= {"list_comments", "add_comment", "resolve_comment"}  # design review comments (mcp/review.py)
HEADLESS_TOOLS |= {"diff_designs"}  # design diff (mcp/diff_designs.py)
HEADLESS_TOOLS |= {"create_symbol_from_table"}  # Symbol Wizard
HEADLESS_TOOLS |= {"list_fab_presets", "apply_fab_preset", "dfm_check"}  # fab-presets
HEADLESS_TOOLS |= {"place_generic_part", "edit_generic_part", "list_generic_parts"}  # generic parts
HEADLESS_TOOLS |= {"release", "list_releases"}  # output-jobs-v2: Release page
HEADLESS_TOOLS |= {"list_insights"}  # Design Insights (read-only advice)
HEADLESS_TOOLS |= {"footprint_wizard"}  # footprint wizard: list / describe / generate / batch (read-only)
HEADLESS_TOOLS |= {"library_sources", "library_import"}  # folder libraries and KiCad/Altium library import (mcp/library_sources.py)
HEADLESS_TOOLS |= {"check", "waive", "waivers"}  # unified checks (app/shell/problems-diagnostics/checks.js); run_drc ... drc_waivers stay as aliases
HEADLESS_TOOLS |= {"notebook_widgets", "list_extensions", "run_extension_command"}  # notebook widgets & sandboxed extensions
HEADLESS_TOOLS |= {"round_trip_report", "extract_layout_block", "transplant_layout_block"}  # foreign bridge & eval-kit layout transplant

class MCPTests(Client, unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "Board.waffle"
        records = [
            {"kind": "part", "id": f"c{i}", "ref": f"R{i}", "value": "10k",
             "x": i, "y": 0, "angle": 0, "def": "r",
             "pinNets": {"1": "GND", "2": "SIG"}}
            for i in range(1, 5)
        ]
        records.append({"kind": "track", "id": "t", "net": "GND"})
        self.design = {
            "format": "atrium", "version": 1, "id": "mcp-test-board", "name": "Board",
            "documents": [{"id": "board", "kind": "pcb", "name": "Top", "items": records}],
            "library": [{"id": "r", "name": "Resistor", "footprint": {"name": "0603"}},
                        {"id": "cap", "name": "Capacitor", "symbol": {"pins": []}}]
        }
        write_design(self.path, self.design)
        self.original = authored_files(self.path.parent)
        self.digest = revision(self.path)
        self.open_project(self.path)

    def open_project(self, path, *flags):
        if hasattr(self, "proc"):
            self.stop_server()
        self.path = path
        self.proc = subprocess.Popen(
            [sys.executable, str(SERVER), "--project", str(self.path), *flags],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1,
        )
        self.addCleanup(self.stop_server)
        self.seq = 0

    def test_lifecycle_and_paginated_readers(self):
        self.assertEqual(self.request("tools/list", {})["error"]["code"], -32002)
        self.initialize()
        tools = {tool["name"]: tool for tool in self.request("tools/list", {})["result"]["tools"]}
        self.assertEqual(set(tools), {"list_documents", "list_sheets", "list_workspace_projects", "open_project",
                                     "project_summary", "inspect_board", "list_items", "inspect_item",
                                     "inspect_library_def", "list_components", "list_library", "list_nets",
                                     "inspect_part", "propose_component_edits", "board_connectivity", "check_board_rules",
                                     "list_source_rules", "compare_git_head", "project_history", "list_notebook", "git_commit_plan"} | HEADLESS_TOOLS)
        self.assertNotIn("git_commit", tools, "a connection without write permission only sees the plan")
        self.assertEqual(tools["git_commit_plan"]["inputSchema"], {
            "type": "object", "properties": {}, "required": [], "additionalProperties": False,
        })
        self.assertEqual(tools["git_commit_plan"]["annotations"], {
            "readOnlyHint": True, "destructiveHint": False, "openWorldHint": False,
        })
        editor_only = {"collab-live", "collab_live", "show-problems", "show_problems"}
        self.assertTrue(editor_only.isdisjoint(tools))
        for name in ("list_commands", "run_command"):
            self.assertTrue(editor_only.isdisjoint(tools[name]["inputSchema"]["properties"]["command"]["enum"]))
        self.assertTrue(tools["compare_git_head"]["annotations"]["readOnlyHint"])
        for name in ("read_netlist", "validate_netlist", "list_notebook"):
            self.assertTrue(tools[name]["annotations"]["readOnlyHint"])
            self.assertFalse(tools[name]["annotations"]["destructiveHint"])

        summary = self.tool("project_summary")
        self.assertEqual(summary["file_revision"], self.digest)
        self.assertEqual(summary["documents"][0]["counts"], {"part": 4, "track": 1})
        args = {"document_id": "board", "limit": 2}
        first = self.tool("list_components", args)
        second = self.tool("list_components", dict(args, offset=first["next_offset"]))
        self.assertEqual([i["id"] for i in first["items"] + second["items"]], ["c1", "c2", "c3", "c4"])
        self.assertIsNone(second["next_offset"])
        self.assertEqual(self.tool("list_components", dict(args, offset=99))["items"], [])
        self.tool("list_components", dict(args, query="r2"), error=True)
        self.assertEqual(self.tool("inspect_component", {"component_id": "c1"})["definition"]["id"], "r")
        self.assertEqual(len(self.tool("list_library", {"limit": 1})["items"]), 1)
        self.tool("list_library", {"query": "CAP"}, error=True)
        nets = self.tool("list_nets", {"document_id": "board", "limit": 1})
        self.assertEqual(nets["items"], [{"name": "GND", "objects": 1, "pad_assignments": 4}])
        self.assertEqual(self.tool("list_nets", {"document_id": "board", "offset": nets["next_offset"]})["items"][0]["name"], "SIG")
        for options in [{"limit": 201}, {"offset": -2}, {"limit": True}]:
            self.tool("list_library", options, error=True)
        self.tool("project_summary", {"path": "../other.waffle"}, error=True)
        self.tool("inspect_component", {"component_id": "missing"}, error=True)
        self.tool("undefined_tool", error=True)
        self.assertEqual(self.request("unknown", {})["error"]["code"], -32601)
        self.assertEqual(authored_files(self.path.parent), self.original)

    def test_nets_are_read_with_signal_harnesses(self):
        # Without WaffleSchHarness the nets of a signal harness split in silence, so whatever compiles nets loads it.
        for name in ("hierarchy", "erc", "drc", "eco", "netlist", "bom", "board-runner", "import-link", "source-copy"):
            with self.subTest(module=name):
                self.assertIn("sch-harness", [module for module, _ in resolve((name,))])

    def test_net_tags_name_nets_as_the_app_does(self):
        # list_items(net=) and list_nets read power ports, ports and off-sheet connectors as net labels;
        # server.net_tag_name must agree with Waffle.isNetTag and Waffle.netTagName (app/kernel/model/model.js).
        sys.path.insert(0, str(SERVER.parent))
        import server
        texts = [("GND", {}), (" D[0..7] ", {}), ("USB{DP DM}", {}), ("H1", {"harnessType": "USB"}), ("", {}), (7, {})]
        kinds = sorted(server.NET_TAG_KINDS | {"wire", "part", "label", "textframe", "bus", "busentry", "sheetsymbol", "junction", "harnessconnector"})
        samples = [{"kind": k, "text": t, **extra} for k in kinds for t, extra in texts]
        setup = "".join("require(" + json.dumps(str(path)) + ");\n" for _, path in resolve(("sch-objects",)))
        script = "console.log(JSON.stringify(" + json.dumps(samples) + ".map(i => [Waffle.isNetTag(i), Waffle.netTagName(i)])))"
        app = json.loads(subprocess.run(["node", "-"], input=setup + script, text=True, capture_output=True, check=True).stdout)
        self.assertEqual([[i["kind"] in server.NET_TAG_KINDS, server.net_tag_name(i)] for i in samples], app)
        items = [{"kind": "wire", "id": "w", "points": [[0, 0], [40, 0]]},
                 {"kind": "netlabel", "id": "nl", "x": 0, "y": 0, "text": "GND"},
                 {"kind": "power", "id": "pw", "x": 10, "y": 0, "text": "GND", "style": "ground"},
                 {"kind": "port", "id": "pt", "x": 20, "y": 0, "text": "GND", "io": "unspecified"},
                 {"kind": "offsheet", "id": "os", "x": 30, "y": 0, "text": "GND"},
                 {"kind": "power", "id": "vcc", "x": 50, "y": 0, "text": "VCC"}]
        self.design["documents"].append({"id": "sheet", "kind": "schematic", "name": "Sheet", "items": items})
        write_design(self.path, self.design)
        self.open_project(self.path)
        self.initialize()
        self.assertEqual(sorted(i["id"] for i in self.tool("list_items", {"document_id": "sheet", "net": "GND"})["items"]), ["nl", "os", "pt", "pw"])
        self.assertEqual([(n["name"], n["objects"]) for n in self.tool("list_nets", {"document_id": "sheet"})["items"]], [("GND", 4), ("VCC", 1)])

    def test_list_items_chooses_fields_and_pages_within_a_byte_budget(self):
        # 1,200 tracks of 30 points each are about 600 KB, so a 1,000-item page ends early near 200 KB.
        tracks = [{"kind": "track", "id": f"t{n}", "net": "GND", "layer": "Top", "width": 0.2,
                   "points": [[n + k / 7, k / 3] for k in range(30)]} for n in range(1200)]
        self.design["documents"][0]["items"] = self.design["documents"][0]["items"][:-1] + tracks
        write_design(self.path, self.design)
        self.open_project(self.path)
        self.initialize()
        ids, offset, pages = [], 0, 0
        while offset is not None:
            listed = self.tool("list_items", {"kinds": ["track"], "limit": 1000, "offset": offset})
            self.assertLess(len(json.dumps(listed["items"])), 210_000)
            ids += [i["id"] for i in listed["items"]]
            offset, pages = listed["next_offset"], pages + 1
            if offset is not None:
                self.assertEqual(offset, len(ids))
        self.assertEqual(ids, [t["id"] for t in tracks])
        self.assertGreater(pages, 2)
        slim = self.tool("list_items", {"kinds": ["track"], "fields": ["width", "net"], "limit": 1000})
        self.assertEqual((len(slim["items"]), slim["next_offset"], slim["total"]), (1000, 1000, 1200))
        self.assertEqual(slim["items"][0], {"id": "t0", "kind": "track", "width": 0.2, "net": "GND"})
        parts = self.tool("list_items", {"fields": ["ref", "pinNets"], "limit": 1000})["items"]
        self.assertEqual(parts[0], {"id": "c1", "kind": "part", "ref": "R1", "pinNets": {"1": "GND", "2": "SIG"}})
        self.assertEqual(parts[4], {"id": "t0", "kind": "track"})
        error = self.tool("list_items", {"kinds": ["track"], "fields": ["ref", "drill"]}, error=True)
        self.assertIn("Unknown field(s) drill, ref", error)
        self.assertIn("points", error)
        # Kinds with no items have no fields to check the names against: the page is empty, not an error.
        none = self.tool("list_items", {"kinds": ["dimension"], "fields": ["drill"]})
        self.assertEqual((none["items"], none["total"]), ([], 0))
        self.tool("list_items", {"limit": 1001}, error=True)
        self.tool("list_components", {"limit": 201}, error=True)

    def test_run_command_description_groups_the_commands(self):
        sys.path.insert(0, str(SERVER.parent))
        import commands
        instructions = self.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}})["result"]["instructions"]
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        for name in ("add_items", "slide_track", "route_gloss", "stitch_vias", "align", "distribute", "set_values", "list_commands"):
            self.assertIn(name, instructions)
        tool = next(t for t in self.request("tools/list", {})["result"]["tools"] if t["name"] == "run_command")
        description = tool["description"]
        self.assertLess(len(description), 2000)
        for group in commands.GROUPS:
            self.assertIn(group + ": ", description)
        self.assertIn("routing clean-up: diffpair_gloss, diffpair_retrace, length_tune, route_gloss", description)
        named = set(re.findall(r"[a-z_]+", description))
        self.assertEqual({n for n in tool["inputSchema"]["properties"]["command"]["enum"] if not n.startswith("butter.")} - named, set())
        self.assertIn("butter.<feature>.<command>", description)

    def test_headless_performance_session_uses_the_shared_snapshot(self):
        self.open_project(make_sample(Path(self.temp.name) / "performance", "Sensor.waffle"),
                          "--read-only", "--enable-butter", "motion")
        original = authored_files(self.path.parent)
        project = read_design(self.path)
        pcb = next(doc["id"] for doc in project["documents"] if doc["kind"] == "pcb")
        names = {project["name"], "VDD", "VOUT", *(doc["name"] for doc in project["documents"]), *(doc["id"] for doc in project["documents"])}
        method = "waffle/diagnostics/performance"
        self.assertEqual(self.request(method, {"action": "start"})["error"]["code"], -32002)
        init = self.request("initialize", {"protocolVersion": "2025-06-18"})["result"]
        capability = init["capabilities"]["experimental"][method]
        self.assertEqual(capability["actions"], ["start", "snapshot", "stop"])
        self.assertEqual(capability["projections"], ["shareable", "exact"])
        for bad in ({"action": "begin"}, {"action": "start", "projection": "exact"},
                    {"action": "snapshot", "projection": "private"}):
            self.assertEqual(self.request(method, bad)["error"]["code"], -32602)

        def capture(action, **options):
            return self.request(method, {"action": action, **options})["result"]

        secret = "PERFORMANCE_PRIVATE_COMPONENT_FILTER"
        args = {"document_id": pcb, "net": secret}
        self.assertEqual(self.tool("list_items", args)["total"], 0)
        self.assertEqual(capture("snapshot"), {"version": 1, "recording": False, "rows": []})
        self.assertEqual(capture("start"), {"version": 1, "recording": True, "rows": []})
        self.assertEqual(self.tool("list_items", args)["total"], 0)
        self.assertEqual(self.tool("run_drc", {"rules": ["width"]}, timeout=30)["total"], 1)
        command = "butter.motion.policy"
        self.assertEqual(self.tool("run_command", {"command": command, "args": {"requested": "full", "osReduced": True}})
                         ["untrusted_design_text"]["level"], "reduced")
        self.tool("pdn_analyze", {"net": "VDD"}, timeout=30)
        self.assertIn("read-only", self.tool("propose_component_edits", {"changes": []}, error=True))
        snapshot = capture("snapshot")
        self.assertEqual(snapshot["version"], 1)
        self.assertTrue(snapshot["recording"])
        by_key = {(row["component"], row["operation"]): row for row in snapshot["rows"]}
        automation = by_key["automation", "request"]
        self.assertEqual(automation["counts"]["completed"], "1-to-4")
        self.assertEqual(automation["counts"]["failed"], "1-to-4")
        self.assertIsNotNone(automation["runP95"])
        self.assertEqual(by_key["automation", "command"]["counts"]["completed"], "1-to-4")
        self.assertEqual(by_key["drc", "check"]["counts"]["completed"], "1-to-4")
        exact = capture("snapshot", projection="exact")
        self.assertEqual(set(exact), {*snapshot, "trace"})
        self.assertRegex(exact["trace"], r"(?m)^request \(automation\) x4, completed, \d+ ms$")
        self.assertRegex(exact["trace"], r"(?m)^job pdn\.rail \(pdn, now\), done, \d+ ms\n  request pdn\.solve ")
        self.assertEqual(exact["version"], snapshot["version"])
        exact_rows = {(row["component"], row["operation"]): row for row in exact["rows"]}
        self.assertEqual(exact_rows.keys(), by_key.keys())
        self.assertEqual(exact_rows["automation", "request"]["counts"]["completed"], 4)
        self.assertEqual(exact_rows["automation", "request"]["counts"]["failed"], 1)
        self.assertEqual(exact_rows["automation", "command"]["counts"]["completed"], 1)
        self.assertEqual(exact_rows["drc", "check"]["counts"]["completed"], 1)
        self.assertIsInstance(automation["runP95"], str)
        self.assertIsInstance(exact_rows["automation", "request"]["runP95"], (int, float))
        for projection in (snapshot, exact):
            encoded = json.dumps(projection)
            for value in (*names, secret, "list_items", "run_drc", command, project["id"], pcb, str(self.path), revision(self.path)):
                self.assertNotIn(value, encoded)
        stopped = capture("stop", projection="exact")
        self.assertEqual(stopped, {**exact, "recording": False})
        self.tool("list_items", args)
        self.assertEqual(capture("snapshot"), {**snapshot, "recording": False})
        self.assertEqual(capture("start")["rows"], [])
        self.assertEqual(capture("stop")["rows"], [])
        self.assertEqual(authored_files(self.path.parent), original)

    def test_compare_git_head_reads_committed_to_saved_changes(self):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(self.path.parent), "-c", "user.name=Test",
                "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", *args], text=True).strip()

        def track(i, net):
            return {"kind":"track", "id":i, "width":0.2, "layer":"Top", "points":[[0,0],[2,0]], "net":net}

        board = {"name":"Main", "id":"b", "kind":"pcb", "grid":0.25, "outline":[], "notes":[],
                 "items":[track("t", "VIN"), track("old", "RET")]}
        project = {"id":"test-power", "name":"Power", "format":"atrium", "version":1, "documents":[board], "library":[]}
        write_design(self.path, project)
        self.initialize()
        self.assertIn("worktree", self.tool("compare_git_head", error=True))
        self.assertFalse(self.tool("project_history")["repository"])
        git("init", "--quiet")
        git("add", "--", self.path.name, "Main.wpcb")
        git("commit", "--quiet", "-m", "First saved board")
        head = git("rev-parse", "HEAD")
        self.assertEqual(self.tool("compare_git_head")["items"], [])
        history = self.tool("project_history", {"limit": 1})
        first_commit = history["commits"][0]
        self.assertEqual(first_commit["revision"], head)
        self.assertEqual(first_commit["parents"], [])
        self.assertIsNone(first_commit["before_blob"])
        self.assertEqual(first_commit["untrusted_design_text"]["subject"], "First saved board")
        self.assertIn("Main", first_commit["untrusted_design_text"]["summary"])

        board["items"][0]["width"] = 0.4
        write_design(self.path, project)
        git("add", "--", self.path.name, "Main.wpcb")
        index = self.path.parent / ".git" / "index"
        staged = index.read_bytes()
        board["items"] = [dict(board["items"][0], width=0.6, net="VOUT"), track("new", "SENSE")]
        project["name"] = "Power supply"
        write_design(self.path, project)
        current = authored_files(self.path.parent)
        saved_revision = revision(self.path)
        changes = self.tool("compare_git_head", {"limit":2})
        self.assertEqual((changes["commit"], changes["file_revision"], changes["path"]),
                         (head, saved_revision, self.path.name))
        self.assertEqual((changes["total"], changes["next_offset"]), (4,2))
        rest = self.tool("compare_git_head", {"offset":changes["next_offset"]})
        self.assertEqual(len(rest["items"]), 2)
        self.assertIsNone(rest["next_offset"])

        first = self.tool("compare_git_head", {"section":"categories", "limit":1})
        self.assertEqual(first["items"], [{"area":"PCB","Added":1,"Changed":1,"Removed":1}])
        self.assertEqual(self.tool("compare_git_head", {"section":"categories", "offset":first["next_offset"]})["items"],
                         [{"area":"Project","Added":0,"Changed":1,"Removed":0}])
        match = self.tool("compare_git_head", {"area":"PCB","status":"Changed","query":"0.2 mm"})
        self.assertEqual(match["total"], 1)
        row = match["items"][0]
        self.assertEqual((row["document_id"],row["locate_id"],row["status"]), ("b","t","Changed"))
        fields = {"section":"fields", "key":row["key"], "limit":1}
        values = self.tool("compare_git_head", fields)
        self.assertEqual(values["items"], [{"label":"Net","before":"VIN","after":"VOUT"}])
        for result in (changes, first, match, values):  # field values and names come from the design
            self.assertIs(result["untrusted_design_text"], True)
        self.assertEqual(self.tool("compare_git_head",dict(fields,offset=values["next_offset"]))["items"],
                         [{"label":"Width","before":"0.2 mm","after":"0.6 mm"}])
        self.assertIsNone(self.tool("compare_git_head", {"status":"Removed"})["items"][0]["locate_id"])
        for invalid in ({"limit":201},{"section":"fields"},{"key":row["key"]},{"area":"bad"},{"query":True},
                        {"section":"fields","key":"bad"},{"path":"another.waffle"},{"revision":"HEAD~1"}):
            self.tool("compare_git_head", invalid, error=True)
        self.assertEqual(index.read_bytes(), staged)
        self.assertEqual(git("rev-parse", "HEAD"), head)
        self.assertEqual(authored_files(self.path.parent), current)

        git("commit", "--quiet", "-m", "Staged track width")
        moved = self.tool("compare_git_head", dict(fields,offset=1))
        self.assertEqual(moved["file_revision"], saved_revision)
        self.assertNotEqual(moved["commit"], head)
        self.assertEqual(moved["commit"], git("rev-parse", "HEAD"))
        self.assertEqual(moved["items"][0]["before"], "0.4 mm")
        board["items"][0]["width"] = 0.75
        write_design(self.path, project)
        saved = self.tool("compare_git_head", dict(fields,offset=1))
        self.assertEqual(saved["commit"], moved["commit"])
        self.assertNotEqual(saved["file_revision"], moved["file_revision"])
        self.assertEqual(saved["items"], [{"label":"Width","before":"0.4 mm","after":"0.75 mm"}])
        self.assertEqual(self.tool("project_summary")["file_revision"], saved["file_revision"])

    def test_board_geometry_and_rules_are_paged_and_read_only(self):
        tracks = [
            {"id":"a","kind":"track","width":0.2,"points":[[0,0],[2,0]],"layer":"Top","net":"VIN"},
            {"id":"b","kind":"track","width":0.2,"points":[[4,0],[6,0]],"layer":"Top","net":"VIN"},
            {"id":"c","kind":"track","width":0.2,"points":[[1,-1],[1,1]],"layer":"Top","net":"GND"},
        ]
        board = {"id":"board","kind":"pcb","grid":0.25,"outline":[],"notes":["Omitted polygons6 (1)."],
                 "name":"Top","items":tracks}
        sch = {"id":"sch","name":"Schematic","kind":"schematic","grid":1.27,"outline":[],"notes":[],"items":[]}
        p={"format":"atrium","version":1,"id":self.design["id"],"name":"Geometry","library":[],"documents":[board,sch],"rules":rules_book(0.3)}
        write_design(self.path, p)
        snapshot=authored_files(self.path.parent)
        saved_revision=revision(self.path)
        self.initialize()
        args={"document_id":"board","limit":1}
        report=self.tool("board_connectivity", args)
        self.assertEqual(report["total"],2)
        self.assertEqual(report["section"],"nets")
        self.assertEqual(report["totals"],{"nets":2,"airwires":1,"shorts":1,"source_notes":1})
        self.assertIsNone(report["file_revision"])
        self.assertTrue(report["version_pending"])
        self.assertEqual(report["document_sha256"],hashlib.sha256(snapshot["Top.wpcb"]).hexdigest())
        self.assertEqual(self.tool("project_summary")["file_revision"],saved_revision)
        self.assertEqual(report["items"][0]["name"],"GND")
        second=self.tool("board_connectivity",dict(args,offset=report["next_offset"]))
        self.assertEqual(second["items"][0]["name"],"VIN");self.assertIsNone(second["next_offset"])
        self.assertEqual(self.tool("board_connectivity",dict(args,section="shorts"))["items"][0]["nets"],["GND","VIN"])
        self.assertEqual(self.tool("board_connectivity",dict(args,section="airwires"))["items"][0]["distance"],2)
        self.assertEqual(self.tool("board_connectivity",dict(args,section="source_notes"))["items"],board["notes"])
        rr=self.tool("check_board_rules",args)
        self.assertEqual(rr["rules_source"],"project");self.assertEqual(rr["total"],4)
        self.assertEqual(len(rr["items"]),1);self.assertEqual(rr["next_offset"],1)
        for tool in ("board_connectivity","check_board_rules"):
            for bad in ({"document_id":"sch"},{"document_id":"board","limit":201},{"document_id":"board","offset":-1}):
                self.tool(tool,bad,error=True)
        self.tool("board_connectivity",dict(args,section="bad"),error=True)
        self.assertEqual(authored_files(self.path.parent),snapshot)
        p["rules"]=rules_book(0.1);tracks[1]["points"]=[[2,0],[4,0]]
        write_design(self.path, p);new_report=self.tool("board_connectivity",args)
        self.assertNotEqual(report["document_sha256"],new_report["document_sha256"])
        self.assertEqual(self.tool("project_summary")["file_revision"],revision(self.path))
        self.assertEqual(new_report["totals"]["airwires"],0)
        updated=self.tool("check_board_rules",args)
        self.assertEqual(updated["rules_source"],"project");self.assertEqual(updated["total"],1)
        del p["rules"];write_design(self.path, p)
        self.assertEqual(self.tool("check_board_rules",args)["rules_source"],"defaults")

    def test_altium_source_rules_explain_without_changing_effective_rules(self):
        base = "|SCOPE2EXPRESSION=All|NETSCOPE=AnyNet|LAYERKIND=SameLayer|PRIORITY=3"
        records = [
            "RULEKIND=Width|NAME=Fine USB|ENABLED=TRUE|SCOPE1EXPRESSION=InNet('USB+')|MINLIMIT=8mil|VENDOR_FLAG=yes"+base,
            "RULEKIND=Width|NAME=Complex USB|ENABLED=TRUE|SCOPE1EXPRESSION=InNetClass('USB bus')|MINLIMIT=8mil"+base,
            "RULEKIND=RoutingVias|NAME=Drills|ENABLED=FALSE|SCOPE1EXPRESSION=All|MINHOLEWIDTH=12mil"+base.replace("PRIORITY=3","PRIORITY=2")
        ]
        source = self.path.parent / "USB.PcbDoc"
        outline = "|RECORD=Board|VX0=0mm|VY0=0mm|VX1=10mm|VY1=0mm|VX2=10mm|VY2=10mm|VX3=0mm|VY3=10mm"
        track = "|RECORD=Track|LAYER=TOP|X1=1mm|Y1=1mm|X2=9mm|Y2=1mm|WIDTH=8mil"
        source.write_text("\n".join([outline, track, *("|RECORD=DXPRule|" + row for row in records)]) + "\n",
                          encoding="utf-8")
        self.initialize()
        imported = self.tool("import_design", {"paths": [source.name], "mode": "save-as"}, timeout=30)
        self.open_project(Path(imported["path"]))
        snapshot = authored_files(self.path.parent)
        self.initialize()
        summary=next(d for d in self.tool("project_summary")["documents"] if d["kind"] == "pcb")
        self.assertEqual(summary["source_rule_count"],3)
        self.assertEqual(summary["rules_source"],"defaults")
        args={"document_id":summary["id"],"priority":3,"limit":1}
        report=self.tool("list_source_rules",args);self.assertEqual(report["source_rule_count"],3)
        self.assertEqual(report["total"],2);self.assertEqual(report["minimum_units"],"mm")
        first=report["items"][0];self.assertEqual(first["source_index"],0);self.assertEqual(first["fields"]["VENDOR_FLAG"],"yes")
        self.assertEqual(first["candidate"],{"key":"trackWidth","label":"Track width","value":0.2032,"net":"USB+","sourceField":"MINLIMIT"})
        self.assertEqual(first["priority"],"3");self.assertTrue(first["enabled"])
        other=self.tool("list_source_rules",dict(args,offset=report["next_offset"]))["items"][0]
        self.assertIsNone(other["candidate"]);self.assertEqual(other["first"],"InNetClass('USB bus')")
        row=self.tool("list_source_rules",dict(document_id=summary["id"],priority="2"))["items"][0]
        self.assertFalse(row["enabled"]);self.assertIsNone(row["candidate"])
        self.assertEqual(self.tool("list_source_rules",dict(document_id=summary["id"],priority="99"))["items"],[])
        self.tool("list_source_rules",dict(args,priority=False),error=True)
        self.tool("list_source_rules",dict(args,query="usb"),error=True)
        self.assertEqual(authored_files(self.path.parent),snapshot)
        editable = read_design(self.path)
        editable["rules"] = rules_book(0.15)
        clean = self.path.parent.parent / "Authored" / self.path.name
        self.open_project(write_design(clean, editable))
        self.initialize()
        changed=next(d for d in self.tool("project_summary")["documents"] if d["kind"] == "pcb")
        self.assertEqual(changed["rules_source"],"project")
        self.assertEqual(changed["source_rule_count"],0)
        self.assertEqual(self.tool("list_source_rules",args)["items"],[])

    def test_proposal_never_writes_bound_project_and_reloads_new_revision(self):
        self.initialize()
        change = {"component_id": "c1", "field": "value", "value": "22k"}
        for changes in [[], [change, change], [dict(change, field="unsupported")],
                        [dict(change, component_id="bad")], [dict(change, field="x", value=False)],
                        [dict(change, value="10k")]]:
            self.tool("propose_component_edits", {"changes": changes}, error=True)
        self.assertEqual(list(self.path.parent.glob("*.waffle-ai")), [])
        result = self.tool("propose_component_edits", {"changes": [change, dict(change, field="x", value=2)]})
        proposal_path = Path(result["proposal_file"])
        self.assertEqual(proposal_path.parent.resolve(), self.path.parent.resolve())
        self.assertEqual(proposal_path.suffix, ".waffle-ai")
        proposal = json.loads(proposal_path.read_text())
        self.assertEqual(proposal["source_sha256"], self.digest)
        self.assertEqual(proposal["project"], "Board")
        self.assertEqual(proposal["changes"][0]["before"], "10k")
        self.assertEqual(proposal["changes"][1]["after"], 2)
        self.assertEqual(authored_files(self.path.parent), self.original)
        self.design["documents"][0]["items"][0]["value"] = "different"
        write_design(self.path, self.design)
        latest = authored_files(self.path.parent)
        self.assertEqual(self.tool("project_summary")["file_revision"], revision(self.path))
        self.assertEqual(self.tool("inspect_component", {"component_id": "c1"})["component"]["value"], "different")
        self.assertEqual(authored_files(self.path.parent), latest)


ROOT = Path(__file__).resolve().parents[2]


def rules_book(track_width, clearance=0.2):
    """A project rule book holding the rules these tests check."""
    all_scope = {"languageVersion": 1, "source": "object"}

    def rule(rid, kind, name, **fields):
        return dict(id=rid, type=kind, name=name, comment="", enabled=True, priority=1, scope=dict(all_scope), **fields)

    return {"format": "atrium-rules", "version": 3, "units": "mm", "list": [
        rule("clearance-1", "clearance", "Clearance", scope2=dict(all_scope), gap=clearance),
        rule("short-1", "short", "ShortCircuit", scope2=dict(all_scope), allowed=False),
        rule("unrouted-1", "unrouted", "UnRoutedNet"),
        rule("width-1", "width", "Width", min=track_width, preferred=None, max=None)]}


def sample_project():
    """Read the sample as a live engine model through a disposable native folder."""
    with tempfile.TemporaryDirectory(prefix="waffle-sample-") as directory:
        return json.dumps(read_design(make_sample(directory))).encode()


def apply_proposal(model, proposal):
    """Review the operation with the editor's engine and read its native projection."""
    script = "(() => { const p = %s; WaffleProposal.apply(p, %s); Waffle.validate(p); return JSON.stringify(p); })()" % (
        json.dumps(model), json.dumps(proposal))
    from board_runner import JavaScriptCore, load_jsc, resolve
    lib = load_jsc()
    if lib:
        js = JavaScriptCore(lib, ("core", "eco"))
        try:
            changed = json.loads(js.value_text(js.evaluate(script)))
        finally:
            js.close()
    else:
        modules = "".join("require(%s);" % json.dumps(str(p)) for _, p in resolve(("core", "eco")))
        changed = json.loads(subprocess.check_output(["node", "-e", modules + "process.stdout.write(" + script + ")"]))
    with tempfile.TemporaryDirectory(prefix="waffle-proposal-") as directory:
        return read_design(write_design(Path(directory) / "Board.waffle", changed))


def retained_provenance(manifest):
    from server import Server
    server = Server(manifest, read_only=True)
    try:
        server.saved_bytes(require=True)
        head, body = server.folder.run("export_provenance")
        if head["source_sha256"] != server.digest:
            raise AssertionError("Import provenance came from a different saved closure.")
        return json.loads(body)
    finally:
        server.close()


class HeadlessToolTests(HeadlessFixture):
    def proposals(self):
        return sorted(self.dir.glob("*.waffle-ai"))

    def _use_library_cache(self, name="cache"):
        cache = self.dir / name
        old = {k: os.environ.get(k) for k in ("ATRIUM_LIBRARY_CACHE", "ATRIUM_LIBRARY_FOLDERS")}
        os.environ["ATRIUM_LIBRARY_CACHE"] = str(cache)
        os.environ.pop("ATRIUM_LIBRARY_FOLDERS", None)
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])
        return cache

    def test_revision_suggests_the_checked_release(self):
        self.start("--allow-write")
        args = {"job": "JLCPCB order", "variants": "base", "notes": "Archive",
                "overrides": [{"check": c, "reason": "test board"} for c in ("drc", "erc", "bom", "outputs")]}
        command = {"command": "release_revision", "mode": "plan", "args": args}
        self.assertIn("Manufacturability (DFM)", self.tool("run_command", command, error=True, timeout=120))
        args["job"] = "Documentation only"
        review = self.tool("run_command", command, timeout=120)["untrusted_design_text"]
        suggested = review["outputs"]["args"]
        self.assertEqual({k: suggested[k] for k in args}, args)
        plan = self.tool("release", dict(suggested, mode="plan"), timeout=120)
        checks = {c["id"]: c["status"] for c in review["checks"]}
        self.assertEqual(checks, {c["id"]: c["status"] for c in plan["checks"] if c["id"] != "git"})

    def test_folder_project_keeps_a_released_revision(self):
        """Issue 577: a released revision survives the save. Release in plan mode previews it; in write mode the manifest
        gains its boardRevision.<id> setting, and one chunk pack is written under assets/. Reading it again
        lists Rev D, and a second release writes a second pack with the chunks the first lacks only. compare_revisions
        reads the packs on demand. A pipeline that releases and a reviewed proposal that holds a release plan and apply."""
        self.start("--allow-write")
        listed = lambda: self.tool("run_command", {"command": "list_revisions"})["untrusted_design_text"]
        self.assertEqual(listed()["revisions"], [])
        overrides = [{"check": c, "reason": "issue 577"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        release = lambda letter: {"command": "release_revision", "args": {"letter": letter, "notes": "Engineering archive", "overrides": overrides}}
        packs = lambda: sorted(p.name for p in (self.dir / "assets").glob("*") if p.read_bytes()[:10] == bytes([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 2, 255]))
        planned = self.tool("run_command", dict(release("D"), mode="plan"), timeout=120)
        self.assertGreater(planned["changes"], 0)
        self.assertEqual(authored_files(self.dir), self.fixture, "a plan writes nothing")
        digest = revision(self.path)
        written = self.tool("run_command", dict(release("D"), mode="write", source_sha256=digest), timeout=120)
        self.assertEqual(written["untrusted_design_text"]["revision"], "D")
        manifest = self.path.read_text(encoding="utf-8")
        self.assertTrue(manifest.startswith('{"kind":"project","formatVersion":"2.0"'), "the manifest stays 2.0")
        self.assertIn('"key":"boardRevision.', manifest)
        self.assertIn('"format":"waffle-revision-2"', manifest)
        first = packs()
        self.assertEqual(len(first), 1, "one chunk pack")
        state = listed()
        self.assertEqual([(r["letter"], r["status"]) for r in state["revisions"]], [("D", "released")])
        self.assertEqual(state["working"]["status"], "released")
        compared = self.tool("run_command", {"command": "compare_revisions", "args": {"before": "D"}}, timeout=120)
        self.assertTrue(compared["identical"], "the released design reads back as frozen")
        self.assertEqual(compared["untrusted_design_text"]["text"], "No design changes")
        # The next revision, edited and released: a second pack with only the chunks the first lacks.
        self.tool("run_command", {"command": "new_revision", "mode": "write", "source_sha256": revision(self.path), "args": {"letter": "E"}}, timeout=60)
        self.tool("run_command", dict(release("E"), mode="write", source_sha256=revision(self.path)), timeout=120)
        second = packs()
        self.assertEqual(len(second), 2, second)
        self.assertTrue(set(first) <= set(second), "the first pack is kept as it is")
        [added] = set(second) - set(first)
        self.assertLess((self.dir / "assets" / added).stat().st_size, (self.dir / "assets" / first[0]).stat().st_size * 0.8,
                        "the second pack holds only what changed")
        self.assertNotIn("unavailable", listed(), "every pack reads")
        # A fresh server whose first command reads a revision (the packs are read before any other command ran).
        self.start("--allow-write")
        self.assertIn("identical", self.tool("run_command", {"command": "compare_revisions", "args": {"before": "D", "after": "E"}}, timeout=120))
        self.assertEqual([r["letter"] for r in listed()["revisions"]], ["D", "E"])
        self.assertIn("identical", self.tool("run_command", {"command": "compare_revisions", "args": {"before": "D", "after": "E"}}, timeout=120))
        # A pipeline that releases, and a reviewed proposal that holds a release, plan and apply.
        self.tool("run_command", {"command": "new_revision", "mode": "write", "source_sha256": revision(self.path), "args": {"letter": "F"}}, timeout=60)
        result = self.tool("pipeline", {"steps": [
            {"tool": "run_command", "args": release("F")},
            {"tool": "run_command", "args": {"command": "list_revisions"}},
            {"tool": "run_command", "args": {"command": "compare_revisions", "args": {"before": "E"}}}]}, timeout=180)
        path = Path(result["proposal_file"])
        proposal_digest = hashlib.sha256(path.read_bytes()).hexdigest()
        self.tool("apply_proposal", {"file": path.name, "mode": "plan"}, timeout=120)
        self.tool("apply_proposal", {"file": path.name, "mode": "write", "proposal_sha256": proposal_digest, "source_sha256": revision(self.path)}, timeout=180)
        self.assertEqual([r["letter"] for r in listed()["revisions"]], ["D", "E", "F"])
        described = self.tool("list_commands", {"command": "release_revision"})["commands"][0]["description"]
        self.assertNotIn("refused", described)

    def test_folder_project_keeps_several_drafts(self):
        """Issue 586: several drafts at once through MCP. new_revision parks the open draft, switch_revision opens a
        parked one, release_revision {revision} releases a parked draft where it is, delete_revision deletes one; each
        write is read back from the folder."""
        self.start("--allow-write")
        write = lambda command, **args: self.tool("run_command", {"command": command, "mode": "write", "source_sha256": revision(self.path), "args": args}, timeout=120)
        listed = lambda: self.tool("run_command", {"command": "list_revisions"})["untrusted_design_text"]
        drafts = lambda: (listed()["working"]["letter"], [(r["letter"], r["status"]) for r in listed()["revisions"]])
        write("new_revision", letter="A")
        self.assertEqual(write("new_revision")["untrusted_design_text"]["parked"], "A")
        self.assertEqual(drafts(), ("B", [("A", "draft")]))
        write("variant_edit", op="create", name="Only on B")
        write("new_revision", letter="C")
        self.assertEqual(write("switch_revision", revision="A")["untrusted_design_text"], {"working": "A", "status": "draft", "parked": "C"})
        self.assertEqual(drafts(), ("A", [("B", "draft"), ("C", "draft")]))
        overrides = [{"check": c, "reason": "issue 586"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        bypass = self.tool("run_command", {"command": "set_revision_status", "mode": "plan",
                                           "args": {"revision": "B", "status": "released"}}, error=True)
        self.assertIn("is a draft", bypass)
        result = write("release_revision", revision="B", overrides=overrides)
        self.assertTrue(result["checks_ran"])
        released = result["untrusted_design_text"]
        self.assertEqual((released["revision"], released["status"]), ("B", "released"))
        self.assertNotIn("args", released["outputs"], "release packages the open design, which is A")
        self.assertIn("working design", released["outputs"]["note"])
        self.assertEqual(write("delete_revision", revision="C")["untrusted_design_text"], {"deleted": "C"})
        self.assertEqual(drafts(), ("A", [("B", "released")]), "the open draft stays open")
        bom = self.tool("run_command", {"command": "variant_bom", "args": {"revision": "B", "variant": "Only on B"}})
        self.assertEqual(bom["untrusted_design_text"]["variant"], "Only on B")
        active = self.tool("run_command", {"command": "list_variants"})["untrusted_design_text"]
        self.assertNotIn("Only on B", [v["name"] for v in active["variants"]])
        self.assertFalse(self.tool("run_command", {"command": "compare_revisions", "args": {"before": "B"}}, timeout=120)["identical"])
        self.assertEqual(self.path.read_text(encoding="utf-8").count('"key":"boardRevision.'), 1, "B released; A, the open draft, has no setting and C is deleted")
        self.assertNotIn("unavailable", listed())
    def test_folder_project_released_revisions_are_immutable(self):
        """Review of #577, P1: after a real release, a reviewed proposal that deletes the released revision, or rewrites
        its label, notes or root, is refused in write mode and the folder keeps it as released."""
        self.start("--allow-write")
        overrides = [{"check": c, "reason": "review"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"letter": "D", "overrides": overrides}}, timeout=120)
        saved = self.path.read_bytes()
        entries = read_design(self.path)["revisions"]
        for after in ([], [dict(entries[0], letter="Q")], [dict(entries[0], notes="rewritten")], [dict(entries[0], root="f" * 32)]):
            prop = self.tool("run_command", {"command": "set_revision_status", "args": {"revision": "D", "status": "obsolete"}})
            path = Path(prop["proposal_file"])
            proposal = json.loads(path.read_text())
            proposal["ops"] = [{"op": "set", "target": "project", "path": ["revisions"], "before": entries, "after": after}]
            path.write_text(json.dumps(proposal))
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            refused = self.request("tools/call", {"name": "apply_proposal", "arguments": {"file": path.name, "mode": "write",
                                   "proposal_sha256": digest, "source_sha256": revision(self.path)}}, 180)["result"]
            self.assertTrue(refused.get("isError"), after)
            self.assertRegex(refused["content"][0]["text"], "never deleted|frozen: only its status")
            self.assertEqual(self.path.read_bytes(), saved, "nothing was written")
        # What the window found unreadable is no proposal's to set: dropping or forging it is refused (review 2, P1).
        prop = self.tool("run_command", {"command": "set_revision_status", "args": {"revision": "D", "status": "obsolete"}})
        path = Path(prop["proposal_file"])
        proposal = json.loads(path.read_text())
        proposal["ops"] = [{"op": "set", "target": "project", "path": ["revisionsUnavailable"],
                            "after": [{"key": "boardRevision.Z", "value": {"format": "waffle-revision-2"}}]}]
        path.write_text(json.dumps(proposal))
        refused = self.request("tools/call", {"name": "apply_proposal", "arguments": {"file": path.name, "mode": "write",
                               "proposal_sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "source_sha256": revision(self.path)}}, 180)["result"]
        self.assertTrue(refused.get("isError"))
        self.assertIn("protected field", refused["content"][0]["text"])
        self.assertEqual(self.path.read_bytes(), saved, "nothing was written")
        # Obsolete stays the way to retire it.
        self.tool("run_command", {"command": "set_revision_status", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"revision": "D", "status": "obsolete"}}, timeout=120)
        self.assertEqual([(r["letter"], r["status"]) for r in read_design(self.path)["revisions"]], [("D", "obsolete")])

    def test_folder_project_releases_what_a_save_leaves(self):
        """Third review of #577: a project that can be edited and saved can be released and compared. forward-bytes
        holds foreign numbers a full write refuses; its snapshot is its saved files, so the release, the compare with
        the working design and a Start from all work, and the saved members stay byte for byte."""
        source = Path(__file__).resolve().parents[1] / "fixtures/format-2/forward-bytes"
        folder = self.dir / "forward"
        shutil.copytree(source, folder)
        self.path = next(folder.glob("*.waffle"))
        members = {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file() and p.suffix != ".waffle"}
        self.start("--allow-write")
        overrides = [{"check": c, "reason": "fidelity"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        released = self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                             "args": {"letter": "A", "overrides": overrides}}, timeout=180)["untrusted_design_text"]
        self.assertEqual(released["revision"], "A")
        compared = self.tool("run_command", {"command": "compare_revisions", "args": {"before": "A"}}, timeout=180)
        self.assertTrue(compared["identical"], compared)
        self.tool("run_command", {"command": "new_revision", "mode": "write", "source_sha256": revision(self.path), "args": {"from": "A"}}, timeout=180)
        for command, args in (("new_revision", {"letter": "C"}), ("switch_revision", {"revision": "B"})):
            self.tool("run_command", {"command": command, "mode": "write", "source_sha256": revision(self.path), "args": args}, timeout=180)
        self.assertEqual({p.name: p.read_bytes() for p in folder.iterdir() if p.is_file() and p.suffix != ".waffle"}, members, "members untouched")

    def test_folder_project_revision_asset_missing(self):
        """Third review of #577, P3: an asset only a revision names that is gone leaves that revision unavailable (it is
        not restored with a reference the project cannot find), and the project works."""
        overrides = [{"check": c, "reason": "review"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        self.start("--allow-write")
        self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"letter": "D", "overrides": overrides}}, timeout=120)
        self.stop_server()
        # (By hand, as a lost file leaves it: Rev D names an image the folder does not have.)
        rows = [json.loads(line) for line in self.path.read_text(encoding="utf-8").splitlines()]
        row = next(r for r in rows if r.get("key", "").startswith("boardRevision."))
        row["value"]["entry"]["assets"] = [{"byteLength": 4, "mediaType": "image/png", "sha256": "ab" * 32}]
        self.path.write_text("".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows), encoding="utf-8")
        self.start("--allow-write")
        refused = self.request("tools/call", {"name": "run_command", "arguments": {"command": "new_revision", "mode": "write",
                               "source_sha256": revision(self.path), "args": {"from": "D"}}}, 120)["result"]
        self.assertTrue(refused.get("isError"))
        self.assertIn("Rev D is unavailable: an asset it names (assets/abababab", refused["content"][0]["text"])
        self.assertGreater(len(self.tool("list_documents", {})["documents"]), 0, "the project works")

    def test_folder_project_incomplete_revision_pack(self):
        """Review 2, P2: a revision whose packs are intact but do not hold every chunk it needs is unavailable, and saves
        go on (the next release saves, the revision stays)."""
        import gzip
        overrides = [{"check": c, "reason": "review"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        self.start("--allow-write")
        self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"letter": "D", "overrides": overrides}}, timeout=120)
        self.stop_server()
        rows = [json.loads(line) for line in self.path.read_text(encoding="utf-8").splitlines()]
        row = next(r for r in rows if r.get("key", "").startswith("boardRevision."))
        [ref] = row["value"]["packs"]
        lines = gzip.decompress((self.dir / "assets" / ref["sha256"]).read_bytes()).decode("utf-8").splitlines(keepends=True)
        root = row["value"]["entry"]["root"]
        smaller = gzip.compress("".join(line for line in lines if not line.startswith(root)).encode("utf-8"))
        name = hashlib.sha256(smaller).hexdigest()
        (self.dir / "assets" / name).write_bytes(smaller)
        row["value"]["packs"] = [{"byteLength": len(smaller), "mediaType": ref["mediaType"], "sha256": name}]
        self.path.write_text("".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows), encoding="utf-8")
        self.start("--allow-write")
        compared = self.request("tools/call", {"name": "run_command", "arguments": {"command": "compare_revisions", "args": {"before": "D"}}}, 120)["result"]
        self.assertTrue(compared.get("isError"))
        self.assertIn("Rev D is unavailable: its frozen copy is incomplete", compared["content"][0]["text"])
        self.tool("run_command", {"command": "new_revision", "mode": "write", "source_sha256": revision(self.path), "args": {"letter": "E"}}, timeout=60)
        self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                  "args": {"letter": "E", "overrides": overrides}}, timeout=120)
        self.assertEqual([r["letter"] for r in read_design(self.path)["revisions"]], ["D", "E"], "D is kept, E saved")

    def test_folder_project_damaged_revision_pack(self):
        """Review of #577, P3: a missing or damaged chunk pack leaves that revision unavailable; every other tool works,
        list_revisions says why, and the next release still saves."""
        overrides = [{"check": c, "reason": "review"} for c in ("drc", "erc", "bom", "variants", "outputs")]
        header = bytes([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 2, 255])
        for damage in ("missing", "damaged"):
            with self.subTest(damage):
                self.setUp()
                self.start("--allow-write")
                self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                          "args": {"letter": "D", "overrides": overrides}}, timeout=120)
                self.stop_server()
                [pack] = [p for p in (self.dir / "assets").glob("*") if p.read_bytes()[:10] == header]
                if damage == "missing":
                    pack.unlink()
                else:
                    raw = bytearray(pack.read_bytes()); raw[40] ^= 1; pack.write_bytes(bytes(raw))
                self.start("--allow-write")
                self.assertGreater(len(self.tool("list_documents", {})["documents"]), 0, "the project opens")
                listed = self.tool("run_command", {"command": "list_revisions"})["untrusted_design_text"]
                self.assertEqual([r["letter"] for r in listed["revisions"]], ["D"])
                self.assertEqual(listed.get("unavailable", []), [], "unavailable is known once a command reads the packs")
                compared = self.request("tools/call", {"name": "run_command", "arguments": {"command": "compare_revisions", "args": {"before": "D"}}}, 120)["result"]
                self.assertTrue(compared.get("isError"))
                self.assertIn("Rev D is unavailable: its frozen copy", compared["content"][0]["text"])
                listed = self.tool("run_command", {"command": "list_revisions"})["untrusted_design_text"]
                self.assertIn(damage, listed["unavailable"][0]["reason"])
                self.tool("run_command", {"command": "new_revision", "mode": "write", "source_sha256": revision(self.path), "args": {"letter": "E"}}, timeout=60)
                self.tool("run_command", {"command": "release_revision", "mode": "write", "source_sha256": revision(self.path),
                                          "args": {"letter": "E", "overrides": overrides}}, timeout=120)
                self.assertEqual([r["letter"] for r in read_design(self.path)["revisions"]], ["D", "E"], "D is kept, E saved")
                self.stop_server()

    def test_add_items_accepts_the_items_it_describes(self):
        """Closed beta 0.8.5, B3: the smallest item of every kind, as add_items' own description gives it, is accepted."""
        import commands
        text = commands.COMMANDS["add_items"]["description"]
        sheet = next(d for d in self.design["documents"] if d["kind"] == "schematic")
        part = next(i for i in sheet["items"] if i["kind"] == "part")
        sample = {"x": 1.27, "y": 2.54, "text": "N1", "points": [[0, 0], [5.08, 0], [5.08, 5.08]], "layer": "Top", "width": 0.25,
                  "diameter": 0.6, "drill": 0.3, "w": 2.54, "h": 2.54, "def": part["def"], "ref": "J90", "value": "1k",
                  "src": "data:image/png;base64,iVBORw0KGgo="}

        def split(body):
            out, depth, start = [], 0, 0
            for k, ch in enumerate(body):
                depth += ch in "([{" and 1 or ch in ")]}" and -1 or 0
                if ch == "," and depth == 0:
                    out.append(body[start:k].strip()); start = k + 1
            return out + [body[start:].strip()]

        shapes, pos = {}, 0
        while m := re.compile(r"([a-z]+(?: and [a-z]+)?) \{kind").search(text, pos):
            depth, end = 0, m.end() - 5
            for end in range(m.end() - 5, len(text)):
                depth += {"{": 1, "}": -1}.get(text[end], 0)
                if depth == 0:
                    break
            fields, pos = split(text[m.end() - 4:end]), end
            kinds = [re.match(r"kind:'(\w+)'", fields[0]).group(1)] if fields[0] != "kind" else m.group(1).split(" and ")
            item = {}
            for field in fields[1:]:
                name, optional, spec = re.match(r"(\w+)(\??)(.*)$", field, re.S).groups()
                if not optional:
                    choice = re.search(r"'(\w+)'", spec)
                    self.assertTrue(name in sample or choice, "no sample value for " + name)
                    item[name] = sample[name] if name in sample else choice.group(1)
            for kind in kinds:
                shapes[kind] = {"kind": kind, **item}
        self.assertEqual(set(shapes), set(commands.ITEM_KINDS), "every kind add_items takes is described")
        self.start("--allow-write")
        for kind, item in shapes.items():
            doc = self.pcb if kind in ("track", "via", "pad", "label", "graphic", "polygon") else sheet["id"]
            result = self.tool("run_command", {"command": "add_items", "mode": "plan", "args": {"document_id": doc, "items": [item]}}, timeout=60)
            self.assertEqual((result["mode"], len(result["untrusted_design_text"]["added"])), ("plan", 1), kind)

    def test_schemas_name_what_a_tool_needs_and_checks_what_they_examined(self):
        """A tool declares the arguments it needs one of (automation.needs): tools/list states them in its description (the API
        refuses a top-level anyOf or oneOf), and a refusal names them and what it received. Every check result states
        what it examined, in one shape (Waffle.examined)."""
        self.start()
        tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        self.assertEqual([t for t in tools.values() if {"anyOf", "oneOf", "allOf"} & set(t["inputSchema"])], [])
        self.assertTrue(tools["add_net_label"]["description"].endswith(" Needs x and y, or at."))
        self.assertTrue(tools["calculate"]["description"].endswith(" Needs exactly one of calculator, expression or block_id."))
        self.assertEqual(tools["add_net_label"]["inputSchema"]["required"], ["text"])
        self.assertEqual(self.tool("add_net_label", {"text": "N1", "x": 1}, error=True), "arguments needs x and y, or at; it received text, x.")
        self.assertEqual(self.tool("calculate", {"calculator": "ohm", "expression": "1"}, error=True),
                         "arguments takes only one of calculator, expression or block_id; it received calculator \"ohm\", expression \"1\".")
        shape = {"documents", "checks", "objects", "document_ids", "check_names"}
        sheet = next(d for d in self.design["documents"] if d["kind"] == "schematic")
        for name, args in [("check", {}), ("dfm_check", {}), ("list_insights", {}), ("stress_check", {}), ("matched_length_report", {}),
                           ("validate_library_def", {"all": True}), ("validate_netlist", {"text": "netlist v1\n"})]:
            out = self.tool(name, args, timeout=60)
            self.assertEqual(set(out["examined"]), shape, name)
        self.assertEqual(self.tool("check", {"documents": [sheet["id"]], "domains": ["schematic"], "hints": False}, timeout=60)["examined"],
                         {"documents": 1, "checks": 1, "objects": len(sheet["items"]), "document_ids": [sheet["id"]], "check_names": ["erc"]})
        for command, args in [("panel_report", {}), ("butter.query.lint", {"source": "track"})]:
            out = self.tool("run_command", {"command": command, "args": args}, timeout=60)
            examined = out["examined"]  # with the IDs and counts, not under untrusted_design_text
            self.assertEqual(set(examined), shape, command)
            self.assertGreater(examined["objects"], 0, command)

    def test_bom_board_identity(self):
        """#661: BOM generation, optimisation and translated jobs use the same selected PCB."""
        docs = self.design["documents"]
        first = next(d for d in docs if d["id"] == self.pcb)
        part = next(i for i in first["items"] if i["kind"] == "part")
        first["name"] = "side"  # The second board’s ID wins over this name.
        sheet = next(d for d in docs if d["kind"] == "schematic")
        sheet["name"] = "Side"
        docs.append({"id": "side", "kind": "pcb", "name": "Auxiliary",
                     "items": [dict(part, id="aux-part", ref="R661")]})
        write_design(self.path, self.design)
        self.start("--allow-write")
        args = {"source": "pcb", "board": "AUXILIARY"}
        bom = self.tool("generate_bom", args)
        self.assertEqual(bom["total_parts"], 1)
        self.assertIn("R661", Path(bom["files"][0]["path"]).read_text())
        self.assertEqual(self.tool("optimise_bom", args)["summary"]["parts"], 1)
        selected = {"board": args["board"], "definition": {
            "name": "Selected", "board": self.pcb, "outputs": [{"kind": "bom", "options": {"source": "pcb"}}]}}
        job = self.tool("run_output_job", selected)
        self.assertEqual(job["report"]["board_id"], "side")
        checks = self.tool("release", selected)["checks"]
        self.assertIn("on Auxiliary.", next(c["summary"] for c in checks if c["id"] == "drc"))
        self.assertIn("1 fitted line", next(c["summary"] for c in checks if c["id"] == "bom"))
        self.assertIn("R661", Path(job["files"][0]["path"]).read_text())
        self.assertEqual(self.tool("optimise_bom", dict(args, board="side"))["summary"]["parts"], 1)
        self.assertEqual(self.tool("inspect_board", {"document_id": "side"})["document_id"], "side")
        self.assertEqual(self.tool("inspect_component", {"document_id": "Side", "component_id": "J1"})["document"], sheet["id"])
        # Typed reads match only PCB names, even when a sheet name matches exactly.
        self.assertEqual(self.tool("inspect_board", {"document_id": "Side"})["document_id"], self.pcb)
        self.assertGreater(self.tool("optimise_bom", dict(args, board="Side"))["summary"]["parts"], 1)
        self.assertIn("this tool needs a PCB layout", self.tool("generate_bom", dict(args, board=sheet["id"]), error=True))
        self.assertIn("Choose a PCB", self.tool("inspect_board", {"document_id": sheet["id"]}, error=True))
        for tool, params in (("list_components", {}), ("query", {"query": "pad"})):
            self.assertIn("Ambiguous document name SIDE", self.tool(tool, dict(params, document_id="SIDE"), error=True))

    def test_errors_say_what_to_fix(self):
        """Closed beta 0.8.5, B4, B6 and B8a: a refused call says what was wrong, where it looked and what lists the choices."""
        sheet = next(d for d in self.design["documents"] if d["kind"] == "schematic")
        self.start("--allow-write")
        # B4: a value out of range states the bounds tools/list publishes.
        self.assertEqual(self.tool("run_erc", {"limit": 501}, error=True), "arguments.limit is 501, out of range (0 to 500).")
        # B6: components by designator; a designator on the sheet and the board is ambiguous; a miss says what lists them.
        self.assertEqual(self.tool("inspect_component", {"component_id": "j1", "document_id": sheet["name"]})["component"]["ref"], "J1")
        both = self.tool("inspect_component", {"component_id": "J1"}, error=True)
        self.assertRegex(both, r"^Several components are called J1 in the project: J1 on .+ \(ID .+\), J1 on .+ \(ID .+\)\. Pass one ID, or a document_id\.$")
        self.assertEqual(self.tool("inspect_component", {"component_id": "R999"}, error=True),
                         "No component R999 is in the project (by ID or designator). list_components lists the components with their IDs and designators.")
        self.assertIn("J1 is a component designator: use inspect_part", self.tool("inspect_item", {"item_id": "J1", "document_id": sheet["id"]}, error=True))
        self.assertIn("No component R999 is in the project", self.tool(
            "propose_component_edits", {"changes": [{"component_id": "R999", "field": "value", "value": "1k"}]}, error=True))
        self.assertEqual(self.tool("list_components", {"document_id": "Nowhere"}, error=True),
                         "The project has no document Nowhere. list_documents lists the documents with their IDs.")
        # B8a: run_erc narrows to a sheet by ID or name; a board or an unknown document is refused, never a pass.
        self.assertTrue(self.tool("run_erc", {"document_id": sheet["name"], "limit": 0}, timeout=60)["summary"].startswith("Selected document:"))
        self.assertIn("is a PCB layout; this tool needs a schematic sheet", self.tool("run_erc", {"document_id": self.pcb}, error=True, timeout=60))
        self.assertIn("The project has no document Nowhere.", self.tool("run_erc", {"document_id": "Nowhere"}, error=True, timeout=60))
        self.assertIn("No schematic sheet or PCB layout is called Nowhere.", self.tool("check", {"documents": ["Nowhere"]}, error=True, timeout=60))
        self.assertIn("No board layout " + sheet["id"], self.tool("list_fab_presets", {"document_id": sheet["id"]}, error=True))
        self.assertIn("The project has no document Nowhere.", self.tool("list_notebook", {"document_id": "Nowhere"}, error=True, timeout=60))
        self.assertIn("The project has no document Nowhere.", self.tool("round_trip_report", {"document_id": "Nowhere", "target_format": "kicad"}, error=True, timeout=60))

    def test_tool_schemas_are_tight_and_writing_is_opt_in(self):
        self.start()
        tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        self.assertLessEqual(HEADLESS_TOOLS, set(tools))
        for name in HEADLESS_TOOLS:
            schema = tools[name]["inputSchema"]
            self.assertFalse(schema["additionalProperties"], name)
            if "mode" in schema["properties"]:
                self.assertNotIn("write", schema["properties"]["mode"]["enum"])
                self.assertFalse(tools[name]["annotations"]["readOnlyHint"])
        self.assertTrue(tools["run_drc"]["annotations"]["readOnlyHint"])
        self.assertIn("allow-write", self.tool("pour_polygons", {"mode": "write"}, error=True))
        for name, args in [("run_drc", {"bogus": 1}), ("run_drc", {"limit": 0}), ("run_erc", {"classes": ["Severe"]}),
                           ("generate_fabrication", {"units": "cm"}), ("generate_fabrication", {"output_dir": "../escape"}),
                           ("annotate", {"order": "random"}), ("pipeline", {"steps": []}),
                           ("pipeline", {"steps": [{"tool": "pipeline"}]}), ("run_script", {"code": ""}),
                           ("pour_polygons", {"source_sha256": "0" * 64}), ("generate_bom", {"columns": ["nope"]})]:
            self.tool(name, args, error=True)
        self.assertEqual(self.proposals(), [])
        self.assertEqual(revision(self.path), self.digest)
        self.stop_server()
        self.start("--allow-write")
        tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        self.assertEqual(tools["pour_copper"]["inputSchema"]["properties"]["mode"]["enum"], ["proposal", "write"])
        self.assertTrue(tools["pour_copper"]["annotations"]["destructiveHint"])

    def test_ai_placement_routing_and_planes(self):
        self.start()
        plan = self.tool("propose_placement", {"scope": "all", "constraints": {"rip_up": True}, "mode": "plan", "seed": 3}, timeout=60)
        self.assertEqual(plan["mode"], "plan")
        self.assertGreaterEqual(len(plan["alternatives"]), 1)
        self.assertIn("wirelength_mm", plan["alternatives"][0]["score"])
        self.assertIn("designators", plan["untrusted_design_text"])
        self.assertEqual(self.proposals(), [])
        again = self.tool("propose_placement", {"scope": "all", "constraints": {"rip_up": True}, "mode": "plan", "seed": 3}, timeout=60)
        self.assertEqual(again["moves"], plan["moves"], "deterministic for a seed")
        placed = self.tool("propose_placement", {"scope": "all", "constraints": {"rip_up": True}, "seed": 3}, timeout=60)
        self.assertEqual(bool(placed["moved"]), bool(placed["proposal_file"]))
        routing = self.tool("propose_routing", {"mode": "plan", "time_limit_ms": 5000}, timeout=60)
        self.assertEqual(routing["routed"] + routing["unrouted_count"], routing["connections"])
        planes = self.tool("propose_planes", {"mode": "plan"}, timeout=60)
        self.assertTrue(planes["copper"] and "untrusted_design_text" in planes)
        # Track widths come from IPC-2152 (calculators.js through ipc2152.js), not the IPC-2221 fallback (#239).
        self.assertTrue(planes["nets"] and all(n["method"].startswith("IPC-2152") for n in planes["nets"]), [n["method"] for n in planes["nets"]])
        self.assertIn("allow-write", self.tool("propose_planes", {"mode": "write"}, error=True))
        self.assertIn("unknown field", self.tool("propose_placement", {"constraints": {"magic": 1}}, error=True))
        support = self.tool("place_support_components", {"mode": "plan", "scope": "all"}, timeout=60)  # sync-placement
        self.assertEqual((support["mode"], support["moved"]), ("plan", 0))
        self.assertTrue(all("ref" in m["untrusted_design_text"] for m in support["moves"]))
        self.assertIn("allow-write", self.tool("place_support_components", {"mode": "write"}, error=True))
        self.assertIn("unknown field", self.tool("place_support_components", {"magic": 1}, error=True))
        self.assertEqual(revision(self.path), self.digest)

    def test_library_sources_and_import(self):
        import library_sources as ls_mod
        self.assertEqual(ls_mod._cap("LICENSE.md"), 64 << 10)
        self.assertEqual(ls_mod._cap("Lab.pretty/R0603.kicad_mod"), 8 << 20)
        self.assertEqual(ls_mod._cap("Vendor/Parts.IntLib"), 128 << 20)
        self.assertEqual(ls_mod._cap("Vendor/Legacy.lbr"), 64 << 20)
        self.assertEqual(ls_mod._cap("components/part.json"), 16 << 20)
        self.assertEqual(ls_mod._cap("library.json"), 4 << 20)
        self.assertIsNotNone(ls_mod._cap("/".join(["d"] * 23 + ["a.kicad_sym"])))
        self.assertIsNone(ls_mod._cap("/".join(["d"] * 24 + ["a.kicad_sym"])))
        deep_ok = self.dir / "depth-check" / Path(*(["d"] * 23))
        deep_ok.mkdir(parents=True)
        (deep_ok / "ok.kicad_sym").write_text("(kicad_symbol_lib)")
        deep_bad = deep_ok / "d24"
        deep_bad.mkdir()
        (deep_bad / "too_deep.kicad_sym").write_text("(kicad_symbol_lib)")
        self.assertEqual([row["path"] for row in ls_mod._listing(self.dir / "depth-check")],
                         ["/".join(["d"] * 23 + ["ok.kicad_sym"])])
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "kicad"
        shutil.copytree(fixtures, self.dir / "lib")
        cache = self._use_library_cache("cache")
        self.start()
        first = self.tool("library_sources", {"folders": ["lib"], "query": "OPA"}, timeout=60)
        folder = first["folders"][0]
        self.assertEqual((folder["components"], folder["paired"], folder["symbol_only"], folder["footprint_only"]), (7, 5, 1, 1))
        self.assertEqual(folder["scan"]["read"], 8)
        self.assertEqual(sorted(m["name"] for m in folder["untrusted_design_text"]["matches"]), ["OPA_DUAL", "OPA_DUAL_DFN"])
        self.assertTrue(list(cache.glob("*.json")), "the index is cached outside the folder")
        self.assertFalse(any(p.name.startswith(".waffle") for p in (self.dir / "lib").rglob("*")), "nothing is written into the folder")
        # An older search projection is rebuilt even if the listed file stamps still match.
        cached = next(cache.glob("*.json"))
        index = json.loads(cached.read_text())
        for legacy in (1, 2):
            cached.write_text(json.dumps(dict(index, version=legacy)))
            self.assertEqual(self.tool("library_sources", {"folders": ["lib"]}, timeout=60)["folders"][0]["scan"]["read"], 8)
        future = json.dumps(dict(index, version=index["version"] + 1))
        cached.write_text(future)
        self.assertIn("newer version", self.tool("library_sources", {"folders": ["lib"]}, error=True))
        self.assertEqual(cached.read_text(), future)
        cached.write_text(json.dumps(index))
        # A second listing reads nothing; an edit to one file reads that file only.
        self.assertEqual(self.tool("library_sources", {"folders": ["lib"]}, timeout=60)["folders"][0]["scan"]["read"], 0)
        mod = self.dir / "lib" / "Lab_Package.pretty" / "TestPad_Test.kicad_mod"
        mod.write_text(mod.read_text().replace("(size 1 1)", "(size 1.2 1.2)"))
        os.utime(mod, (time.time() + 5, time.time() + 5))
        self.assertEqual(self.tool("library_sources", {"folders": ["lib"]}, timeout=60)["folders"][0]["scan"]["read"], 1)
        self.assertIn("relative", self.tool("library_sources", {"folders": ["/etc"]}, error=True))
        # Import: KiCad symbols paired with the footprints in the given files, as drafts, in a proposal.
        r = self.tool("library_import", {"paths": ["lib/Lab_Amp.kicad_sym", "lib/Lab_Package.pretty"], "components": ["OPA_DUAL", "LDO_Test"]}, timeout=60)
        self.assertEqual(r["added"], 2)
        self.assertEqual(r["ids"], [c["id"] for c in r["untrusted_design_text"]["components"]], "the new definitions' IDs, trusted")
        self.assertEqual(r["pin_pad_mismatches"], 1)
        self.assertEqual(sorted(c["name"] for c in r["untrusted_design_text"]["components"]), ["LDO_Test", "OPA_DUAL"])
        self.assertEqual(len(self.proposals()), 1)
        self.assertEqual(revision(self.path), self.digest)
        self.assertIn("inside the project folder", self.tool("library_import", {"paths": ["/etc/hosts"]}, error=True))
        # Closed beta 0.8.5, B7: with components, the totals and notes describe the imported components; scanned has the files.
        r = self.tool("library_import", {"paths": ["lib/Lab_Amp.kicad_sym", "lib/Lab_Package.pretty"], "components": ["R_Test"]}, timeout=60)
        self.assertEqual({k: r[k] for k in ("added", "paired", "symbol_only", "footprint_only", "pin_pad_mismatches", "unmatched_footprints")},
                         {"added": 1, "paired": 1, "symbol_only": 0, "footprint_only": 0, "pin_pad_mismatches": 0, "unmatched_footprints": 0})
        self.assertEqual({k: r["scanned"][k] for k in ("components", "paired", "pin_pad_mismatches", "unmatched_footprints")},
                         {"components": 5, "paired": 3, "pin_pad_mismatches": 1, "unmatched_footprints": 1})
        self.assertNotIn("OPA_DUAL_DFN", json.dumps(r["untrusted_design_text"]["notes"]), "the warnings name only selected parts")
        self.assertIn("OPA_DUAL_DFN", json.dumps(r["untrusted_design_text"]["scanned_notes"]))

    def test_library_import_altium_design(self):
        """The components an Altium design uses, as the app's Add components to a library… reads them; twice adds them once."""
        source = ROOT / "tests/fixtures/altium/pidp11-io-expander"
        names = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]
        for name in names:
            shutil.copy(source / name, self.dir / name)
        self.start("--allow-write")
        first = self.tool("library_import", {"paths": names, "mode": "write"}, timeout=120)
        self.assertEqual((first["added"], first["paired"], first["pin_pad_mismatches"]), (14, 14, 0))
        self.assertTrue(all(c["pins"] and c["pads"] for c in first["untrusted_design_text"]["components"]))
        self.assertEqual(first["ids"], [c["id"] for c in first["untrusted_design_text"]["components"]])
        again = self.tool("library_import", {"paths": names, "mode": "write"}, timeout=120)
        self.assertEqual((again["added"], again["already_in_project"]), (0, 14))
        # A project names its sheets from its own folder: one in a subfolder is not a missing one.
        (self.dir / "Sheets").mkdir()
        shutil.move(self.dir / names[1], self.dir / "Sheets" / names[1])
        project = (self.dir / names[0]).read_bytes()
        self.assertIn(b"DocumentPath=" + names[1].encode(), project)
        (self.dir / names[0]).write_bytes(project.replace(b"DocumentPath=" + names[1].encode(), b"DocumentPath=Sheets\\" + names[1].encode()))
        moved = [names[0], "Sheets/" + names[1], names[2]]
        notes = self.tool("library_import", {"paths": moved, "mode": "write"}, timeout=120)["untrusted_design_text"]["notes"]
        self.assertFalse([n for n in notes if "could not be opened" in n])
        notes = self.tool("library_import", {"paths": [names[0], names[2]], "mode": "write"}, timeout=120)["untrusted_design_text"]["notes"]
        self.assertTrue([n for n in notes if "could not be opened" in n])

    def test_library_sources_and_import_orcad_olb(self):
        """OrCAD Capture .OLB libraries index via library_sources, import via library_import, and are not offered as standalone design projects."""
        # Fixture: tests/fixtures/orcad/clay/SYMLIB.OLB (Clay R6, https://github.com/ah-cog/Clay, commit 31a84237d09eb93affb9b2587ff1d5b9a2b8c6a6, MIT License)
        import foreign_design
        olb_dir = self.dir / "orcad-lib"
        olb_dir.mkdir()
        olb_path = olb_dir / "SYMLIB.OLB"
        shutil.copy(ROOT / "tests/fixtures/orcad/clay/SYMLIB.OLB", olb_path)
        # .olb is a library extension and must not be offered as a standalone design project to open_project.
        self.assertFalse(foreign_design.is_foreign_design(olb_path))
        listed_ws = foreign_design.list_workspace_projects([self.dir.resolve()])
        self.assertFalse(any(p["path"].lower().endswith(".olb") for p in listed_ws), listed_ws)
        self._use_library_cache("olb-cache")
        self.start("--allow-write")
        first = self.tool("library_sources", {"folders": ["orcad-lib"]}, timeout=60)
        folder = first["folders"][0]
        self.assertEqual((folder["components"], folder["symbol_only"], folder["unreadable_files"]), (39, 39, 0))
        self.assertEqual(folder["scan"]["read"], 1)
        # Second listing hits the cache and reads zero files.
        second = self.tool("library_sources", {"folders": ["orcad-lib"]}, timeout=60)
        self.assertEqual(second["folders"][0]["scan"]["read"], 0)
        # Proposal mode adds all 39 draft symbols without modifying the saved project.
        proposal = self.tool("library_import", {"paths": ["orcad-lib/SYMLIB.OLB"]}, timeout=60)
        self.assertEqual((proposal["added"], proposal["symbol_only"]), (39, 39))
        self.assertEqual(proposal["ids"], [c["id"] for c in proposal["untrusted_design_text"]["components"]])
        self.assertEqual(len(self.proposals()), 1)
        self.assertEqual(revision(self.path), self.digest)
        # Selective write mode persists one draft symbol into the project library.
        sample_name = proposal["untrusted_design_text"]["components"][0]["name"]
        written = self.tool("library_import", {"paths": ["orcad-lib/SYMLIB.OLB"], "components": [sample_name], "mode": "write"}, timeout=60)
        self.assertEqual((written["added"], written["symbol_only"]), (1, 1))
        self.assertEqual(written["scanned"]["components"], 39)
        self.assertEqual(written["ids"], [c["id"] for c in written["untrusted_design_text"]["components"]])
        saved = next(d for d in read_design(self.path)["library"] if d["id"] == written["ids"][0])
        self.assertEqual((saved["name"], saved["state"]), (sample_name, "draft"))
        self.assertTrue(saved.get("symbol"))

    def test_calculate(self):
        self.start()
        names = [c["id"] for c in self.tool("calculate", {"calculator": "list"})["calculators"]]
        self.assertIn("track_width", names)
        r = self.tool("calculate", {"calculator": "track_width", "inputs": {"current": 1, "rise": 10, "copper": 1}})
        self.assertAlmostEqual(r["values"]["width_ipc2221"], 0.304, delta=0.006)
        self.assertTrue(r["formula"] and r["assumptions"] and r["sources"])
        imp = self.tool("calculate", {"calculator": "impedance", "inputs": {"width": 0.3}})
        self.assertEqual(imp["values"]["layer"], "Top")
        self.assertGreater(imp["values"]["impedance"], 20)
        self.assertEqual(self.tool("calculate", {"calculator": "eseries", "inputs": {"value": 5000}})["values"]["nearest"], 5100)
        self.assertEqual(self.tool("calculate", {"calculator": "eseries", "inputs": {"value": "4k7"}})["values"]["nearest"], 4700)
        derating = self.tool("calculate", {"calculator": "derating", "inputs": {"rated": 32, "knee": 64, "tmax": 128, "ambient": 80}})
        self.assertEqual(derating["values"]["allowed"], 24)
        self.assertIn("Unknown input", self.tool("calculate", {"calculator": "ohm", "inputs": {"x": 1}}, error=True))
        self.assertEqual(revision(self.path), self.digest)

    def test_rule_sets_and_via_stubs(self):
        self.start()
        sets = self.tool("list_rule_sets")
        self.assertEqual([s["name"] for s in sets["items"]], ["JLC 2-layer", "JLC 4-layer", "PCBWay standard"])
        self.assertTrue(all(s["approximate"] and s["builtin"] for s in sets["items"]))
        self.assertIsNone(sets["active"])
        drc = self.tool("run_drc", {"rule_set": "JLC 2-layer", "rules": ["clearance"]})
        self.assertEqual(drc["rule_set"], "JLC 2-layer")
        self.assertEqual(drc["rules_source"], "rule_set")
        self.assertIsNone(self.tool("run_drc", {"rules": ["width"]})["rule_set"])
        self.assertIn("No rule set", self.tool("run_drc", {"rule_set": "Nope"}, error=True))
        stubs = self.tool("via_stub_report")
        self.assertEqual(stubs["counts"]["vias"], stubs["total"])
        self.assertGreater(stubs["total"], 0)
        self.assertTrue(all(v["status"] == "ok" and v["used_layers"] == ["Top", "Bottom"] for v in stubs["items"]))
        self.assertEqual(self.tool("via_stub_report", {"only_flagged": True})["total"], 0)
        # With nets, matching_counts is those nets alone; counts stays the whole board.
        self.assertNotIn("matching_counts", stubs)
        net = stubs["items"][0]["net"]
        some = self.tool("via_stub_report", {"nets": [net]})
        self.assertEqual((some["counts"], some["matching_counts"]["vias"]), (stubs["counts"], some["total"]))
        flagged = self.tool("via_stub_report", {"nets": [net], "only_flagged": True})
        self.assertEqual((flagged["total"], flagged["matching_counts"]), (0, some["matching_counts"]), "counted before only_flagged")
        none = self.tool("via_stub_report", {"nets": ["no such net"]})
        self.assertEqual((none["total"], none["matching_counts"]), (0, dict.fromkeys(stubs["counts"], 0)))
        self.assertEqual(revision(self.path), self.digest)

    def test_constraint_manager(self):
        self.start()
        nets = self.tool("constraints", {"action": "list", "tab": "nets", "limit": 200})
        by = {r["name"]: r for r in nets["items"]}
        self.assertIn("VDD", by)
        self.assertGreater(by["VDD"]["length"], 0)
        self.assertTrue(any(c["key"] == "widthMin" and c["editable"] for c in nets["columns"]))
        set_ = self.tool("constraints", {"action": "set", "tab": "nets", "name": "VDD", "key": "widthMin", "value": 0.6})
        self.assertTrue(set_["proposal_file"])
        self.assertIn("Width_VDD", set_["applied"][0])
        tpl = self.tool("constraints", {"action": "apply_template", "template": "Power", "create_from": {"net": "VDD"}, "members": ["GND"]})
        self.assertEqual(len(tpl["applied"]), 2)
        dfa = self.tool("constraints", {"action": "list", "tab": "dfa"})
        self.assertIsNone(dfa["rule"])
        self.assertTrue(any(t["type"] == "0603" for t in dfa["package_types"]))
        self.assertEqual(revision(self.path), self.digest)

    def test_suggest_route(self):
        if "route-suggest" not in dict(resolve(("route-suggest",))):
            self.skipTest("Route suggestions are unavailable in this build")
        self.start()
        r = self.tool("suggest_route", {"from": {"component": "R1", "pad": "2"}, "to": {"component": "C1", "pad": "1"}}, timeout=30)
        self.assertTrue(r["read_only"])
        self.assertEqual(r["net"], "FILTER")
        self.assertGreaterEqual(len(r["alternatives"]), 1)
        best = r["alternatives"][0]
        self.assertTrue(best["proposal"]["add"] and all(i["net"] == "FILTER" for i in best["proposal"]["add"]))
        self.assertGreater(best["length"], 0)
        self.assertEqual(revision(self.path), self.digest)  # read-only

    def test_si_simulate(self):
        self.start()
        with self.assertRaises(Exception) as missing:
            self.tool("si_simulate", {"net": "NO_SUCH_NET"})
        self.assertIn("no routed tracks", str(missing.exception))
        routed = [i["net"] for d in self.design["documents"] if d["kind"] == "pcb" for i in d["items"] if i["kind"] == "track" and i.get("net") and i["net"] != "GND"]
        if routed:
            r = self.tool("si_simulate", {"net": routed[0], "corners": ["typ"], "crosstalk": False})
            self.assertEqual(r["net"], routed[0])
            self.assertTrue(r["metrics"])
        self.assertEqual(revision(self.path), self.digest)

    def test_high_speed_tools(self):
        self.start()
        fs = self.tool("field_solve", {"geometry": {"structure": "microstrip", "w": 0.3, "h": 0.2, "t": 0.035, "er": 4.2}, "quality": "fast"})
        self.assertTrue(fs["result"]["ok"])
        self.assertLess(abs(fs["result"]["z"] - fs["closed_form"]["z"]) / fs["closed_form"]["z"], 0.05)
        plan = self.tool("impedance_plan", {"spec": {"target": 50, "kind": "se"}})
        self.assertTrue(plan["read_only"])
        self.assertEqual([r["key"] for r in plan["layers"]], ["Top", "Bottom"])
        self.assertTrue(all(r["reachable"] and r["width"] > 0 for r in plan["layers"]))
        far = self.tool("impedance_plan", {"spec": {"target": 200, "kind": "se", "layers": ["Top"]}})
        self.assertFalse(far["reachable"])
        row = far["layers"][0]
        self.assertEqual(row["reason"], "width")
        kinds = [x["kind"] for x in row["suggestions"]]
        self.assertEqual(kinds[-1], "target")
        self.assertEqual([x["rank"] for x in row["suggestions"]], list(range(1, len(kinds) + 1)))
        self.assertLess(row["suggestions"][-1]["target"], 200)
        self.assertIn("needs spec, profile, signal or tag; it received nothing", self.tool("impedance_plan", {}, error=True))
        self.assertIn("No impedance profile", self.tool("impedance_plan", {"profile": "nope"}, error=True))
        xs = self.tool("xsignals", {"action": "list"})
        self.assertEqual(xs["classes"], {})
        topo = self.tool("topology", {"net": "VDD", "topology": "starburst"})
        self.assertEqual(topo["nets"][0]["net"], "VDD")
        self.assertIn(topo["nets"][0]["shape"], ("chain", "star", "T", "tree", "partial", "unrouted", "point"))
        add = self.tool("xsignals", {"action": "add", "xsignals": [{"name": "X1", "from": {"ref": "U1", "pin": "1"}, "to": {"ref": "C1", "pin": "1"}}], "class": "TEST"})
        self.assertTrue(add["proposal_file"])
        self.assertEqual(revision(self.path), self.digest)

    def test_unified_check_waive_and_pinned_aliases(self):
        """check lists every engine's findings in one shape; waive/waivers write proposals; the old tools' output is pinned."""
        self.start()
        everything = self.tool("check", {"limit": 500})
        self.assertEqual(everything["file_revision"], self.digest)
        self.assertEqual(everything["total"], sum(everything["counts"].values()))
        domains = {v["domain"] for v in everything["items"]}
        self.assertEqual(domains, {"schematic", "layout"})
        for v in everything["items"]:
            self.assertTrue(v["key"].startswith(v["check"] + ":") or v["check"].startswith("layout.") or v["check"].startswith("schematic."), v)
            self.assertIn(v["severity"], ("fatal", "error", "warning", "hint"))
        # The old tools are aliases of the same engines: their findings appear in check.
        drc = self.tool("run_drc", {"limit": 200})
        erc = self.tool("run_erc", {"limit": 200})
        layout = self.tool("check", {"domains": ["layout"], "hints": False, "merge": False, "limit": 500})
        board = [v for v in layout["items"] if not v["check"].startswith("layout.fab.")]
        antennae = [v for v in board if v["check"] == "layout.netAntennae"]
        self.assertEqual(len(board) - len(antennae), drc["total"])
        # The unified check includes the native warning. Legacy callers opt in to its rows.
        requested = self.tool("run_drc", {"rules": ["netAntennae"], "limit": 200})
        self.assertEqual(requested["total"], 1)
        self.assertCountEqual(
            [(v["objects"], v["at"], v["rule_id"], v["severity"]) for v in antennae],
            [([v["id"]], [v["at"]], v["rule_id"], v["severity"]) for v in requested["items"]],
        )
        schematic = self.tool("check", {"domains": ["schematic"], "hints": False, "limit": 500})
        self.assertEqual(schematic["total"], erc["counts"]["Fatal"] + erc["counts"]["Error"] + erc["counts"]["Warning"])
        only = self.tool("check", {"checks": ["schematic.unannotated"]})
        self.assertTrue(only["items"] and all(v["check"] == "schematic.unannotated" for v in only["items"]))
        # Pinned: the alias tools' output is what it was before the unified engine (tests/goldens/mcp-aliases.json).
        golden = json.loads((Path(__file__).parents[1] / "goldens" / "mcp-aliases.json").read_text())
        ids = {d["id"]: "<" + d["kind"] + str(i) + ">" for i, d in enumerate(self.design["documents"])}
        ids.update({it["id"]: "<" + d["kind"] + str(i) + ":" + str(k) + ">" for i, d in enumerate(self.design["documents"]) for k, it in enumerate(d["items"]) if it.get("id")})

        def normalize_ids(value, field=None):
            if isinstance(value, dict):
                return {key: normalize_ids(item, key) for key, item in value.items()}
            if isinstance(value, list):
                return [normalize_ids(item, field) for item in value]
            if isinstance(value, str) and field in {"id", "object_id", "other_id", "document_id", "objects"}:
                return ids.get(value, value)
            if isinstance(value, str) and field == "key":
                return re.sub(r"^(\w+):[0-9a-f]{16}$", r"\1:<hash>", value)
            return value

        def strip(d):
            # Map owner and object IDs to the positions used by the existing golden.
            out = normalize_ids({k: v for k, v in d.items() if k not in ("file_revision", "ms", "stats")})
            for item in out.get("items", []):
                if isinstance(item, dict) and isinstance(item.get("objects"), list):
                    item["objects"] = sorted(item["objects"], key=str)
            return out
        self.assertEqual(strip(drc), golden["run_drc"])
        self.assertEqual(strip(erc), golden["run_erc"])
        self.assertEqual(strip(self.tool("drc_waivers")), golden["drc_waivers"])
        self.assertEqual(strip(self.tool("dfm_check")), golden["dfm_check"])
        self.assertEqual(strip(self.tool("list_insights", {"limit": 200})), golden["list_insights"])
        # waive: a proposal (the file is unchanged); the waiver holds in the proposed project.
        target = next(v for v in everything["items"] if v["domain"] == "layout" and v["objects"] and v["severity"] != "hint")
        waived = self.tool("waive", {"violation_key": target["key"], "note": "checked with the fab"})
        self.assertTrue(waived["waived"]); self.assertTrue(waived["proposal_file"])
        self.assertEqual(revision(self.path), self.digest)
        self.assertIn("No problem with key", self.tool("waive", {"violation_key": "layout.clearance:0"}, error=True))
        # Several at once: a waiver each, or none when one key names no problem.
        keys = [v["key"] for v in everything["items"] if v["objects"] and v["severity"] != "hint"][:2]
        several = self.tool("waive", {"violation_keys": keys, "note": "reviewed together"})
        self.assertEqual([w["key"] for w in several["waivers"]], keys)
        self.assertEqual(len({w["waiver"]["id"] for w in several["waivers"]}), 2)
        self.assertIn("No problem with key", self.tool("waive", {"violation_keys": [keys[0], "layout.clearance:0"]}, error=True))
        listed = self.tool("waivers")
        self.assertEqual((listed["total"], listed["stale"]), (0, 0), "the saved file has no waivers yet")

    def test_checks_rules_and_lengths(self):
        self.start()
        erc = self.tool("run_erc")
        self.assertFalse(erc["passed"])
        self.assertEqual(erc["file_revision"], self.digest)
        self.assertGreaterEqual(erc["counts"]["Error"] + erc["counts"]["Warning"], 1)
        self.assertIn("unannotated", erc["by_check"])
        listed = [m for group in erc["classes"].values() for m in group["items"]]
        self.assertTrue(any(m["check"] == "unannotated" and m["object_id"] for m in listed))
        self.assertEqual(set(self.tool("run_erc", {"classes": ["Info"]})["classes"]) - {"Info"}, set())
        drc = self.tool("run_drc", {"rules": ["width"]})
        thin = [v for v in drc["items"] if v["id"] == "thin"]
        self.assertEqual(len(thin), 1)
        self.assertEqual((thin[0]["actual"], thin[0]["required"], thin[0]["limit"]), (0.05, 0.15, "min"))
        self.assertEqual(len(thin[0]["at"]), 2)
        self.assertEqual(drc["rules"], [{"id": "width-1", "name": "Width", "type": "width", "count": 1}])
        everything = self.tool("run_drc", {"limit": 1})
        self.assertGreaterEqual(everything["total"], drc["total"])
        if everything["total"] > 1:
            self.assertEqual(everything["next_offset"], 1)
        self.assertEqual(self.tool("run_drc", {"rules": ["Width"]})["matching"], 1)
        self.tool("run_drc", {"document_id": next(d["id"] for d in self.design["documents"] if d["kind"] == "schematic")}, error=True)
        rules = self.tool("list_rules", {"type": "width"})
        self.assertEqual(rules["rules_source"], "defaults")
        self.assertEqual(rules["items"][0]["id"], "width-1")
        rule = self.tool("get_rule", {"rule_id": "width-1"})
        self.assertEqual(rule["rule"]["min"], 0.15)
        self.assertIn("min", [f["key"] for f in rule["type"]["fields"]])
        # A number says its unit, and a value with a meaning of its own (0 = off) says that.
        corner = next(f for f in self.tool("get_rule", {"rule_id": "bendCrossing-1"})["type"]["fields"] if f["key"] == "cornerAngle")
        self.assertEqual((corner["unit"], corner["help"]), ("°", "0 turns the warning off."))
        self.assertEqual(self.tool("get_rule")["net_classes"], {})
        self.tool("get_rule", {"rule_id": "missing"}, error=True)
        lengths = self.tool("net_lengths", {"nets": ["GND"]})
        self.assertEqual(lengths["items"][0]["net"], "GND")
        self.assertGreater(lengths["items"][0]["length"], 0)
        self.assertGreater(self.tool("net_lengths")["total"], 1)
        self.assertEqual(self.tool("matched_length_report")["groups"], 0)
        stack = self.tool("stackup_get")
        self.assertEqual(stack["copper_layers"], ["Top", "Bottom"])
        self.assertTrue(stack["derived"])
        self.assertEqual(self.proposals(), [])
        self.assertEqual(revision(self.path), self.digest)

    def test_render_loads_rich_text_for_sheet_names(self):
        sheet = next(d for d in self.design["documents"] if d["kind"] == "schematic")
        sheet["name"] = "Drawing notes"
        sheet["items"] = [{"id": "note", "kind": "textframe", "x": 0, "y": 0, "w": 40, "h": 18, "text": "Note",
                           "richText": {"blocks": [{"style": "paragraph", "runs": [{"type": "text", "text": "Note"}]}]}}]
        write_design(self.path, self.design)
        self.start()
        named = self.tool("render", {"document_id": "DRAWING NOTES"})
        by_id = self.tool("render", {"document_id": sheet["id"]})
        self.assertEqual(named["sha256"], by_id["sha256"])

    def test_render_resolves_board_text_from_the_open_project(self):
        board = next(d for d in self.design["documents"] if d["id"] == self.pcb)
        label = {"id": "test-title", "kind": "label", "layer": "Silk", "size": 1.5,
                 "x": 2, "y": 5, "text": ".ProjectTitle"}
        board["items"] = [label]
        self.design["parameters"] = {"ProjectTitle": "Sensor Rev A"}

        def render():
            write_design(self.path, self.design)
            self.start()
            result = self.tool("render", {"document_id": self.pcb, "region": [0, 0, 36, 22], "airwires": False})
            return Path(result["path"]).read_bytes()

        from_parameter = render()
        label["text"] = "Sensor Rev A"
        self.assertEqual(render(), from_parameter)
        label["text"] = ".ProjectTitle"
        self.design["parameters"]["ProjectTitle"] = "B"
        self.assertNotEqual(render(), from_parameter)

    def test_fabrication_reopens_and_checks_inherited_pour_rules(self):
        board = next(d for d in self.design["documents"] if d["id"] == self.pcb)
        zone = next(i for i in board["items"] if i["id"] == "gndpour")
        zone.update(layer="Top", points=[[1, 1], [30, 1], [30, 30], [1, 30]], removeDeadCopper=False)
        via = {"id": "other", "kind": "via", "layer": "Multi", "net": "B", "x": 7, "y": 7, "diameter": .8, "drill": .3}
        board = {"id": self.pcb, "kind": "pcb", "name": "Guard", "grid": .25, "notes": [],
                 "outline": [[0, 0], [50, 0], [50, 40], [0, 40]], "items": [zone, via]}
        project = {"format": "atrium", "version": 1, "name": "Guard",
                   "library": [], "documents": [board], "rules": rules_book(.15)}
        write_design(self.path, project)

        def repour(selected=False):
            self.start("--allow-write")
            args = {"mode": "write", "source_sha256": revision(self.path)}
            if selected:
                args["polygon_ids"] = [zone["id"]]
            self.tool("pour_polygons", args)

        def plot(folder):
            # A fresh server must recognise stale copper without an earlier command loading the solver.
            self.start()
            result = self.tool("generate_fabrication", {"include": ["gerber"], "output_dir": folder,
                               "date": "2026-01-02T03:04:05Z"})
            top = next(Path(f["path"]) for f in result["files"] if f["path"].endswith(".GTL"))
            return top.read_bytes(), result["warnings"]

        repour()
        original = authored_files(self.dir)
        initial, warnings = plot("initial")
        self.assertFalse(warnings)
        self.assertIn(b"G36*", initial)
        edited = read_design(self.path)
        next(r for r in edited["rules"]["list"] if r["type"] == "clearance")["gap"] = 1.4
        write_design(self.path, edited)
        edited_files = authored_files(self.dir)
        # Stale copper is never plotted or left out: the outputs carry the exact fill, the file is not changed.
        stale, warnings = plot("stale")
        self.assertIn(b"G36*", stale)
        self.assertTrue(any("filled again for these outputs" in w for w in warnings), warnings)
        # An output job on the same stale file (a fresh server) plots the same copper and reports the same note.
        self.start("--allow-write")
        job = self.tool("run_output_job", {"definition": {"name": "Fab", "folder": "job", "outputs": [{"kind": "gerber", "options": {"readme": False}}]},
                                           "date": "2026-01-02T03:04:05Z", "output_dir": "stale-job"})
        self.assertEqual(Path(next(f["path"] for f in job["files"] if f["path"].endswith(".GTL"))).read_bytes(), stale)
        self.assertTrue(any("filled again for these outputs" in w for w in job["report"]["warnings"]), job["report"]["warnings"])
        self.assertEqual(authored_files(self.dir), edited_files)
        repour(selected=True)
        fresh, warnings = plot("reopened-selected")
        self.assertFalse(warnings)
        self.assertIn(b"G36*", fresh)
        self.assertNotEqual(fresh, initial)
        self.assertEqual(stale, fresh)
        self.restore_authored_files(edited_files)
        repour()
        self.assertEqual(plot("reopened-all"), (fresh, []))
        self.restore_authored_files(original)
        self.assertEqual(plot("restored"), (initial, []))

    def test_copper_goes_with_the_pour_a_tool_or_a_script_takes_away(self):
        def pour(n, x):
            return {"id": n, "kind": "polygon", "layer": "Top", "net": "GND", "removeDeadCopper": False, "pourIndex": int(n == "b"),
                    "points": [[x, 2], [x + 15, 2], [x + 15, 18], [x, 18]]}

        board = {"id": self.pcb, "kind": "pcb", "name": "Gone", "grid": .25, "notes": [],
                 "outline": [[0, 0], [50, 0], [50, 40], [0, 40]], "items": [pour("a", 2), pour("b", 30)]}
        write_design(self.path, {"format": "atrium", "version": 1, "name": "Gone", "library": [], "documents": [board], "rules": rules_book(.15)})

        def write(tool, args):
            self.start("--allow-write")
            return self.tool(tool, {**args, "mode": "write", "source_sha256": revision(self.path)})

        def copper():
            return [r["polygon"] for r in next(d for d in read_design(self.path)["documents"] if d["kind"] == "pcb").get("pcbDrawing", {}).get("pours", [])]

        def regions(folder):
            result = self.tool("generate_fabrication", {"include": ["gerber"], "output_dir": folder, "date": "2026-01-02T03:04:05Z"})
            self.assertFalse(result["warnings"])
            return next(Path(f["path"]) for f in result["files"] if f["path"].endswith(".GTL")).read_bytes().count(b"G36*")

        write("pour_polygons", {})
        self.assertEqual((len(copper()), regions("both")), (2, 2))
        filled, ids = authored_files(self.dir), [i["id"] for i in next(d for d in read_design(self.path)["documents"] if d["kind"] == "pcb")["items"]]
        for name, tool, args in (
                ("deleted", "delete_items", {"document_id": self.pcb, "ids": ids[:1]}),
                ("shelved", "pour_polygons", {"action": "shelve", "polygon_ids": ids[:1]}),
                ("script", "run_script", {"code": "await api.transaction('Delete', tx => tx.remove(%s));" % json.dumps(ids[0])}),
                ("script-shelved", "run_script", {"code": "await api.transaction('Shelve', tx => tx.update(%s, {shelved: true}));" % json.dumps(ids[0])})):
            with self.subTest(name):
                self.restore_authored_files(filled)
                write(tool, args)
                self.assertEqual(regions(name), 1)
                self.assertEqual(copper(), ids[1:])

    def test_pour_clears_the_ink_of_copper_text_and_joins_a_pads_own_tab(self):
        def pour(n, net, y, height):
            return {"id": n, "kind": "polygon", "layer": "Top", "net": net, "clearance": .3, "connectStyle": "direct", "removeDeadCopper": False, "pourIndex": 0,
                    "points": [[2, y], [18, y], [18, y + height], [2, y + height]]}

        chip = {"id": "chip", "name": "Chip", "parameters": {}, "footprint": {
            "name": "Chip", "pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 1, "shape": "rect", "layer": "Top"}],
            "shapes": [{"kind": "path", "layer": "Top", "width": .4, "points": [[0, -6], [0, 6]]}]}}
        # The text runs across the first pour, further than its length times a letter's usual width: it parts the copper.
        # The tab runs across the second, from its pad, and does not.
        board = {"id": self.pcb, "kind": "pcb", "name": "Text", "grid": .25, "notes": [], "outline": [[0, 0], [50, 0], [50, 40], [0, 40]], "items": [
            pour("texts", "GND", 2, 10), {"id": "label", "kind": "label", "layer": "Top", "x": 1.5, "y": 8, "angle": 0, "size": 2, "text": "W" * 12},
            pour("tabs", "A", 20, 10), {"id": "part", "kind": "part", "def": "chip", "ref": "E1", "value": "", "x": 10, "y": 25, "angle": 0, "layer": "Top", "pinNets": {"1": "A"}}]}
        write_design(self.path, {"format": "atrium", "version": 1, "name": "Text", "library": [chip], "documents": [board], "rules": rules_book(.15)})
        self.start("--allow-write")
        self.tool("pour_polygons", {"mode": "write", "source_sha256": revision(self.path)})
        saved = next(d for d in read_design(self.path)["documents"] if d["kind"] == "pcb")
        names = {i["id"]: i.get("net") for i in saved["items"] if i["kind"] == "polygon"}
        self.assertEqual(sorted(names[r["polygon"]] for r in saved["pcbDrawing"]["pours"]), ["A", "GND", "GND"])

    def test_fabrication_nc_origin_and_atomic_range_check(self):
        board = next(d for d in self.design["documents"] if d["id"] == self.pcb)
        board.update(origin=[10, 30], outline=[[0, 0], [40, 0], [40, 40], [0, 40]],
                     items=[{"id": "via", "kind": "via", "layer": "Multi", "x": 12, "y": 23,
                             "diameter": 0.8, "drill": 0.4, "net": "GND"}])
        self.design["documents"].append({
            "id": "remote", "kind": "pcb", "name": "Remote", "grid": 0.25, "notes": [], "origin": [3000, 3000],
            "outline": [[3000, 2990], [3010, 2990], [3010, 3000], [3000, 3000]],
            "items": [{"id": "via-remote", "kind": "via", "layer": "Multi", "x": 3003, "y": 2995,
                       "diameter": 0.8, "drill": 0.4, "net": "GND"}],
        })
        write_design(self.path, self.design)
        saved = revision(self.path)
        self.start()
        args = {"document_id": self.pcb, "date": "2026-01-02T00:00:00Z", "include": ["gerber", "drill", "pnp"]}

        def generated(options):
            result = self.tool("generate_fabrication", {**args, **options})
            return result["options"], {Path(f["path"]).name: Path(f["path"]).read_text() for f in result["files"]}

        common, before = generated({"output_dir": "shared-nc"})
        separate, after = generated({"output_dir": "absolute-nc", "drill_origin": "absolute"})
        self.assertEqual((common["drillOrigin"], separate["drillOrigin"]), ("shared", "absolute"))
        self.assertEqual(before.keys(), after.keys())
        drill, = [name for name in before if name.endswith("-Plated.TXT")]
        self.assertIn("\nX2.0Y7.0\n", before[drill])
        self.assertIn("\nX12.0Y-23.0\n", after[drill])
        self.assertIn("\nT01C0.400\n", after[drill])
        self.assertEqual({k: v for k, v in before.items() if k != drill}, {k: v for k, v in after.items() if k != drill})

        profile_options, profiled = generated({"output_dir": "profile-width", "profile_width": 0.0254})
        profile, = [name for name in before if name.endswith(".GM1")]
        self.assertEqual(profile_options["profileWidth"], 0.0254)
        self.assertEqual(profiled[profile], before[profile].replace("C,0.1*%", "C,0.0254*%"))
        self.assertEqual({k: v for k, v in before.items() if k != profile}, {k: v for k, v in profiled.items() if k != profile})
        invalid_pen = self.tool("generate_fabrication", {**args, "units": "in", "profile_width": 1e-9, "output_dir": "invalid-pen"}, error=True)
        self.assertIn("profile stroke width", invalid_pen)
        self.assertFalse((self.dir / "Sensor-outputs" / "invalid-pen").exists())

        wide = {**args, "document_id": "remote", "drill_units": "in", "drill_format": "2:4"}
        legal = self.tool("generate_fabrication", {**wide, "output_dir": "remote-shared"})
        self.assertTrue(any(f["kind"] == "drill" for f in legal["files"]))
        invalid = self.tool("generate_fabrication", {**wide, "output_dir": "remote-failed", "drill_origin": "absolute"}, error=True)
        self.assertIn("exceeds the 2:4 format", invalid)
        self.assertFalse((self.dir / "Sensor-outputs" / "remote-failed").exists(), "format failure published no partial set")
        self.assertEqual(revision(self.path), saved)

    def test_outputs_are_written_beside_the_project(self):
        self.start()
        fab = self.tool("generate_fabrication", {"date": "2026-01-02T03:04:05Z", "units": "in", "include": ["gerber", "drill", "pnp"]})
        names = [Path(f["path"]).name for f in fab["files"]]
        self.assertTrue(any(n.endswith(".GTL") for n in names) and any(n.endswith(".TXT") for n in names) and any(n.endswith(".csv") for n in names))
        self.assertFalse(any(n.endswith(".svg") for n in names))
        # Named like File › Fabrication Outputs: the project name slugified ("Sensor interface" -> "Sensor-interface").
        self.assertIn("Sensor-interface.GTL", names)
        self.assertIn("Board.GTL", [Path(f["path"]).name for f in self.tool("generate_fabrication", {"include": ["gerber"], "file_stem": "Board", "output_dir": "stem"})["files"]])
        for f in fab["files"]:
            data = Path(f["path"]).read_bytes()
            self.assertEqual((len(data), hashlib.sha256(data).hexdigest()), (f["bytes"], f["sha256"]))
            self.assertEqual(Path(f["path"]).parent, self.dir.resolve() / "Sensor-outputs" / "fabrication")
        top = next(Path(f["path"]) for f in fab["files"] if f["path"].endswith(".GTL")).read_text()
        self.assertIn("%MOIN*%", top)
        # Gerber X3 component files, by option or by kind, of the parts that the rest of the set has.
        when = {"date": "2026-01-02T03:04:05Z"}
        named = lambda result: {Path(f["path"]).name: Path(f["path"]).read_text(encoding="utf-8") for f in result["files"]}
        self.assertFalse([n for n in named(fab) if n.endswith((".gbr", ".gbrjob"))])
        x3 = named(self.tool("generate_fabrication", {**when, "include": ["gerber", "components"], "output_dir": "x3"}))
        self.assertEqual(named(self.tool("generate_fabrication", {**when, "gerber_x3": True, "include": ["gerber", "components"], "output_dir": "x3b"})), x3)
        top = next(body for name, body in x3.items() if name.endswith("-Components-Top.gbr"))
        self.assertIn("%TF.FileFunction,Component,L1,Top*%", top)
        self.assertRegex(top, r"%TO\.C,\w+\*%\n%TO\.CRot,[\d.]+\*%")
        job = json.loads(next(body for name, body in x3.items() if name.endswith(".gbrjob")))
        self.assertEqual({n for n in x3 if not n.endswith(".gbrjob")}, {f["Path"] for f in job["FilesAttributes"]})
        packed = self.tool("generate_fabrication", {"zip": True, "output_dir": "release", "date": "2026-01-02T03:04:05Z", "units": "in",
                                                    "include": ["gerber", "drill", "pnp"]})
        import zipfile
        with zipfile.ZipFile(packed["zip"]["path"]) as archive:
            self.assertEqual(sorted(archive.namelist()), sorted(names))
            for entry in packed["zip"]["files"]:
                self.assertEqual(hashlib.sha256(archive.read(entry["name"])).hexdigest(), entry["sha256"])
        self.assertEqual({e["sha256"] for e in packed["zip"]["files"]}, {f["sha256"] for f in fab["files"]})
        self.assertEqual(Path(packed["zip"]["path"]).parent, self.dir.resolve() / "Sensor-outputs" / "release")
        self.assertEqual(Path(packed["zip"]["path"]).name, "Sensor-interface-Fabrication.zip")
        bom = self.tool("generate_bom", {"formats": ["csv", "xlsx", "html"], "group_by": ["comment"], "preview": 2,
                                         "columns": ["designator", "comment", "quantity"]})
        self.assertEqual(bom["columns"], ["designator", "comment", "quantity"])
        self.assertEqual(len(bom["preview"]), 2)
        files = {f["format"]: Path(f["path"]) for f in bom["files"]}
        self.assertIn("Designator", files["csv"].read_text(encoding="utf-8-sig"))
        with zipfile.ZipFile(files["xlsx"]) as archive:
            self.assertIn("xl/worksheets/sheet1.xml", archive.namelist())
        self.assertIn("<table>", files["html"].read_text())
        kicad = self.tool("export_kicad")
        self.assertEqual(sorted(Path(f["path"]).suffix for f in kicad["files"] if not f.get("companion")), [".kicad_pcb", ".kicad_sch"])
        self.assertIn(".kicad_pro", [Path(f["path"]).suffix for f in kicad["files"] if f.get("companion")])
        altium = self.tool("export_altium")
        self.assertEqual(sorted(Path(f["path"]).suffix for f in altium["files"]), [".PcbDoc", ".PrjPcb", ".SchDoc"])
        self.assertTrue(altium["preview"] and Path(altium["files"][1]["path"]).read_bytes().startswith(b"|"))
        self.assertTrue(Path(kicad["files"][0]["path"]).read_text().startswith("(kicad_"))
        view = self.tool("render", {"width": 800})
        drawing = Path(view["path"]).read_text()
        self.assertTrue(drawing.startswith("<svg") and drawing.rstrip().endswith("</svg>"))
        self.assertEqual((view["kind"], view["width"]), ("pcb", 800))
        self.assertGreater(view["elements"], 50)
        region = self.tool("render", {"region": [0, 0, 10, 10], "width": 400, "airwires": False})
        self.assertLess(region["elements"], view["elements"])
        sheet = next(d["id"] for d in self.design["documents"] if d["kind"] == "schematic")
        sheet_view = self.tool("render", {"document_id": sheet})
        self.assertEqual(sheet_view["kind"], "schematic")
        self.assertIn(">R?<", Path(sheet_view["path"]).read_text())
        assembly = self.tool("render", {"style": "assembly", "side": "Top"})
        self.assertIn("<svg", Path(assembly["path"]).read_text())
        pdf = self.tool("export_pdf", {"layer_sets": ["top", "bottom", "drill"], "date": "2026-11-18T00:00:00Z"}, timeout=30)
        data = Path(pdf["path"]).read_bytes()
        self.assertTrue(data.startswith(b"%PDF-1.4") and data.endswith(b"%%EOF\n"))
        self.assertEqual([p["kind"] for p in pdf["pages"]], ["schematic", "pcb", "pcb", "drill"])
        self.assertGreater(pdf["links"], 0)
        self.assertEqual(pdf["sha256"], self.tool("export_pdf", {"layer_sets": ["top", "bottom", "drill"], "date": "2026-11-18T00:00:00Z"}, timeout=30)["sha256"])
        self.assertEqual(self.proposals(), [])
        self.assertEqual(revision(self.path), self.digest)

    def test_rule_change_places_rules_and_compiles_scopes(self):
        """A rule added through MCP takes priority 1, as the editor's new rule does (Altium), unless the caller gives one, and the
        result says which rule decides its scope. query rule_applicability names the openings a mask rule decides. A scope the
        DRC's compiler refuses is refused by name before any proposal is written."""
        self.start("--allow-write")
        self.tool("apply_fab_preset", {"preset": "jlcpcb-2l", "mode": "write"})
        added = self.tool("propose_rule_change", {"mode": "write", "changes": [
            {"action": "add", "type": "solderMask", "name": "Tent all", "set": {"tentTop": True, "tentBottom": True}}]})
        self.assertEqual(added["priorities"], [{"rule": "Tent all", "type": "solderMask", "priority": 1, "decides_own_scope": "Tent all", "tried_before": []}])
        masks = sorted(self.tool("list_rules", {"type": "solderMask"})["items"], key=lambda r: r["priority"])
        self.assertEqual(masks[0]["name"], "Tent all")
        self.assertGreater(len(masks), 1, "the preset's own mask rule stays, behind it")
        later = self.tool("propose_rule_change", {"mode": "write", "changes": [
            {"action": "add", "type": "solderMask", "name": "Open top", "set": {"priority": 2, "tentTop": False}}]})["priorities"][0]
        self.assertEqual((later["priority"], later["decides_own_scope"], later["tried_before"]), (2, "Tent all", ["Tent all"]))
        # A rule added and removed in one call is gone: priorities lists only the rules that stay.
        gone = self.tool("propose_rule_change", {"changes": [{"action": "add", "type": "width", "name": "Brief"}, {"action": "remove", "rule_id": "Brief"}]})
        self.assertEqual(gone["priorities"], [])
        applies = lambda name: self.tool("query", {"action": "rule_applicability", "rule_id": name, "limit": 200})["untrusted_design_text"]
        vias = {i["id"] for i in next(d for d in read_design(self.path)["documents"] if d["kind"] == "pcb")["items"] if i["kind"] == "via"}
        self.assertTrue(vias, "the fixture board has vias")
        self.assertTrue(vias <= {row["id"] for row in applies("Tent all")["winners"]["rows"]})
        self.assertEqual(applies("Open top")["winners"]["count"], 0, "Tent all decides every opening first")

        def scoped(source, mode="proposal"):
            return {"mode": mode, "changes": [{"action": "add", "type": "width", "name": "Narrow", "set": {"scope": {"languageVersion": 1, "source": source}}}]}
        proposals = self.proposals()
        refused = self.tool("propose_rule_change", scoped("pad in component U1 where width < 0.3 mm"), error=True)
        self.assertIn("changes[0].set.scope does not compile", refused)
        self.assertIn("“where”", refused)
        self.assertIn("is followed by and", refused)
        self.assertIn("changes[0].set.scope", self.tool("propose_rule_change", scoped("pad where widht < 0.3 mm"), error=True))
        self.assertIn("changes[0].set.scope", self.tool("propose_rule_change", scoped("trak"), error=True))
        self.assertEqual(self.proposals(), proposals, "a refused change writes no proposal")
        self.tool("propose_rule_change", scoped("pad in component U1 and width < 0.3 mm", "write"))
        drc = self.tool("run_drc", {}, timeout=60)
        self.assertNotIn("complete", drc, drc.get("diagnostics"))

    def test_edit_tools_write_reviewable_proposals(self):
        self.start()
        plan = self.tool("annotate", {"action": "update"})
        self.assertEqual(plan["schematic_changes"], 1)
        self.assertEqual(plan["items"][0]["current"], "R?")
        self.assertEqual(self.proposals(), [])
        annotated = self.tool("annotate", {"mode": "proposal", "action": "update"})
        proposal = json.loads(Path(annotated["proposal_file"]).read_text())
        self.assertEqual((proposal["format"], proposal["version"], proposal["source_sha256"]), ("atrium-ai", 1, self.digest))
        self.assertEqual(proposal["changes"][0]["field"], "ref")
        self.assertEqual(proposal["changes"][0]["before"], "R?")
        name = Path(annotated["proposal_file"]).name
        review = self.tool("apply_proposal", {"file": name})
        self.assertEqual((review["total"], review["source_sha256"], review["proposal_sha256"]),
                         (1, self.digest, annotated["sha256"]))
        self.assertIn("--allow-write", self.tool("apply_proposal", {"file": name, "mode": "write"}, error=True))
        self.assertEqual(authored_files(self.dir), self.fixture)

        poured = self.tool("pour_polygons", {"source_sha256": self.digest}, timeout=20)
        self.assertGreater(poured["regions"], 0)
        proposal = json.loads(Path(poured["proposal_file"]).read_text())
        self.assertEqual((proposal["version"], proposal["tool"], proposal["source_sha256"]), (2, "pour_copper", self.digest))
        self.assertTrue(any(op["op"] == "set" and op["target"] == "document" and op["path"][0] == "pcbDrawing" for op in proposal["ops"]))
        self.assertEqual(apply_proposal(read_design(self.path), proposal), self.applied_by_write("pour_polygons", {}))
        # The Pours panel's settings and actions (pour-manager.js): list, Remove Necks, shelve.
        listed = self.tool("pour_polygons", {"action": "list"}, timeout=20)
        pid = listed["pours"][0]["id"]
        self.assertIn(listed["pours"][0]["state"], ("current", "stale", "unpoured"))
        self.assertIn("dead_islands", listed["pours"][0])
        necked = self.tool("pour_polygons", {"polygon_ids": [pid], "settings": {"neck_width": 0.3, "remove_dead_copper": False}, "source_sha256": self.digest}, timeout=30)
        row = next(r for r in necked["pours"] if r["id"] == pid)
        self.assertEqual((row["neck_width"], row["remove_dead_copper"], row["state"]), (0.3, False, "current"))
        shelved = self.tool("pour_polygons", {"polygon_ids": [pid], "action": "shelve", "source_sha256": self.digest}, timeout=20)
        self.assertEqual(shelved["shelved"], [pid])
        self.assertEqual(next(r for r in shelved["pours"] if r["id"] == pid)["state"], "shelved")
        self.tool("pour_polygons", {"settings": {"neck_width": 9}}, error=True)
        self.tool("pour_polygons", {"settings": {"fill": "outline"}}, error=True)

        change = self.tool("propose_rule_change", {"changes": [
            {"action": "update", "rule_id": "width-1", "set": {"min": 0.04}},
            {"action": "add", "type": "matchedLengths", "name": "Analog", "set": {"tolerance": 1, "scope": {"kind": "netclass", "value": "Analog"}}},
            {"action": "set_net_class", "name": "Analog", "nets": ["BUF", "FILTER"]}]})
        self.assertEqual(change["target"], "board")
        proposal = json.loads(Path(change["proposal_file"]).read_text())
        rules = next(op for op in proposal["ops"] if op["path"] == ["rules"])["after"]
        width = next(r for r in rules["list"] if r.get("origin") == {"kind":"default", "key":"width-1"})
        self.assertEqual((uuid.UUID(width["id"]).version, width["min"]), (7, 0.04))
        self.assertEqual([r["min"] for r in rules["list"] if (r["type"], r["name"]) == ("width", "Width")], [0.04])
        self.tool("propose_rule_change", {"changes": [{"action": "update", "rule_id": "width-1", "set": {"min": -1}}]}, error=True)
        self.tool("propose_rule_change", {"changes": [{"action": "update", "rule_id": "width-1", "set": {"gap": 1}}]}, error=True)

        stack = self.tool("stackup_propose", {"preset": "4"})
        self.assertEqual(stack["copper_layers"], ["Top", "Inner 1", "Inner 2", "Bottom"])
        self.assertEqual(json.loads(Path(stack["proposal_file"]).read_text())["ops"][0]["path"], ["stackup"])
        self.assertEqual(self.tool("stackup_propose", {"preset": "6", "mode": "plan"})["copper_layers"], 6)
        self.tool("stackup_propose", {"preset": "4", "layers": [{"type": "Signal"}] * 3}, error=True)

        if "scripting" in dict(resolve(("scripting",))):
            code = ("const parts = await api.items.list({kind: 'part', fields: ['id', 'ref', 'value']});\n"
                    "const c1 = parts.find(p => p.ref === 'C1'); console.log('was', c1.value);\n"
                    "await api.transaction('Value', tx => tx.update(c1.id, {value: args.value})); return c1.id;")
            count = "return (await api.items.list({kind: 'part'})).length > 0;"
        else:
            code = ("const c1 = project.documents.flatMap(d => d.items).find(i => i.kind === 'part' && i.ref === 'C1');\n"
                    "console.log('was', c1.value); c1.value = args.value; return c1.id;")
            count = "return project.documents.length > 0;"
        scripted = self.tool("run_script", {"code": code, "args": {"value": "47 nF"}})
        self.assertEqual(scripted["log"][0], "was 10 nF")
        self.assertIsNone(scripted["error"])
        proposal = json.loads(Path(scripted["proposal_file"]).read_text())
        self.assertEqual((proposal["tool"], proposal["source_sha256"]), ("run_script", self.digest))
        changed = proposal["changes"] if proposal["version"] == 1 else [dict(op, after=op["after"]) for op in proposal["ops"]]
        self.assertEqual([c["after"] for c in changed], ["47 nF"])
        failed = self.tool("run_script", {"code": "console.log('start'); throw Error('stop here');"})
        self.assertEqual((failed["error"], failed["log"][:1], failed["changes"]), ("stop here", ["start"], 0))
        unchanged = self.tool("run_script", {"code": count})
        self.assertEqual((unchanged["result"], unchanged["changes"]), (True, 0))
        if sys.platform == "darwin":
            looped = self.tool("run_script", {"code": "for (;;) {}", "timeout_ms": 200})
            self.assertIn("time limit", looped["error"])
            self.assertEqual(self.tool("run_erc", {"limit": 0})["passed"], False)  # The main engine still works.
        self.assertEqual(revision(self.path), self.digest)

    def test_library_tools_create_validate_and_update(self):
        self.start()
        made = self.tool("create_footprint", {"family": "gullwing", "preset": "SOIC-8", "density": "B", "value": "LM358"})
        self.assertEqual(made["ipc_name"], "SOIC127P600X175-8N")
        self.assertEqual((made["Z"], made["G"], made["X"]), (6.9, 3, 0.6))
        self.assertEqual((made["pads"], made["courtyard"], made["height"]), (8, [-3.7, -2.75, 3.7, 2.75], 1.75))
        proposal = json.loads(Path(made["proposal_file"]).read_text())
        self.assertTrue(any(op["op"] == "add" and op["target"] == "library" for op in proposal["ops"]))
        self.assertEqual(revision(self.path), self.digest)
        chip = self.tool("create_footprint", {"family": "chip", "preset": "0603", "dims": {"kind": "CAP"}})
        self.assertEqual((chip["ipc_name"], chip["Z"], chip["G"], chip["X"], chip["prefix"]), ("CAPC1608X55N", 2.45, 0.85, 0.95, "C"))
        pins = [{"number": "1", "name": "OUTA", "type": "output", "part": 1}, {"number": "2", "name": "-INA", "type": "input", "part": 1},
                {"number": "3", "name": "+INA", "type": "input", "part": 1}, {"number": "7", "name": "OUTB", "type": "output", "part": 2},
                {"number": "6", "name": "-INB", "type": "input", "part": 2}, {"number": "5", "name": "+INB", "type": "input", "part": 2},
                {"number": 8, "name": "V+", "type": "power", "part": 0}, {"number": 4, "name": "V-", "type": "power", "part": 0}]
        sym = self.tool("create_symbol", {"name": "Dual op amp", "prefix": "U", "gates": 2, "pins": pins})
        self.assertEqual((sym["gates"], sym["pins"]), (2, 8))
        self.assertEqual({p["number"]: p["gate"] for p in sym["pin_list"]}["8"], 0)
        text = self.tool("create_symbol", {"name": "LDO", "pins": "1\tVIN\tpower\n2\tGND\tpower\n3\tVOUT\toutput"})
        self.assertEqual({p["name"]: p["side"] for p in text["pin_list"]}, {"VIN": "up", "GND": "down", "VOUT": "right"})
        bad = self.tool("validate_library_def", {"def": {"id": "x", "name": "Bad", "footprint": {"pads": [
            {"number": "1", "x": 0, "y": 0, "w": 1, "h": 1}, {"number": "1", "x": 3, "y": 0, "w": 1, "h": 1}], "shapes": []}}})
        self.assertTrue(bad["ok"])
        self.assertIn("duplicate", [c["code"] for c in bad["footprint_checks"]])
        self.assertIn("courtyard", [c["code"] for c in bad["footprint_checks"]])
        worse = self.tool("validate_library_def", {"def": {"id": "y", "name": "", "symbol": {"pins": [], "shapes": []}}})
        self.assertFalse(worse["ok"])
        resistor = self.design["library"][0]["id"]
        self.assertTrue(self.tool("validate_library_def", {"def_id": resistor})["ok"])
        synced = self.tool("update_parts_from_library", {"def_id": resistor, "include_copies": True})
        self.assertGreaterEqual(synced["parts"], 1)
        for name, args in [("create_footprint", {"density": "D", "family": "chip"}), ("create_footprint", {}),
                           ("create_footprint", {"family": "chip", "footprint": {}}), ("create_symbol", {"pins": []}),
                           ("validate_library_def", {}), ("update_parts_from_library", {"def_id": "nope"})]:
            self.tool(name, args, error=True)
        # Footprint wizard (read-only): every family and preset, a generated land without touching the file, a CSV batch.
        listed = self.tool("footprint_wizard", {"action": "list"})["families"]
        schema = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}["create_footprint"]["inputSchema"]
        self.assertEqual([f["id"] for f in listed], schema["properties"]["family"]["enum"], "FP_FAMILIES matches the wizard")
        self.assertEqual({f["group"] for f in listed}, {"SMD", "THT", "Mechanical"})
        so16 = self.tool("footprint_wizard", {"action": "generate", "family": "sop", "preset": "SOIC-16"})
        self.assertEqual((so16["ipc_name"], so16["Z"], so16["G"], so16["X"], so16["pad_count"]), ("SOIC127P600X175-16N", 6.9, 3, 0.6, 16))
        self.assertEqual([i for i in so16["issues"] if i["level"] == "error"], [])
        spga = self.tool("footprint_wizard", {"action": "generate", "family": "pga", "preset": "SPGA-145 15×15 staggered"})
        self.assertEqual((spga["hole"], spga["ring_land"], spga["issues"]), (0.75, 1.25, []), "staggered lands from the real gap, round pads measured exactly")
        hdr = self.tool("footprint_wizard", {"action": "generate", "family": "connector", "preset": "IDC box header 2×5 2.54"})
        self.assertEqual(hdr["pad_count"], 10)
        self.assertIn("pull-back", self.tool("footprint_wizard", {"action": "describe", "family": "qfn"})["title"].lower())
        checked = self.tool("footprint_wizard", {"action": "batch", "csv": "family,preset,density\nqfp,LQFP-32 7×7 0.8,B\nnope,,B\n"})
        self.assertEqual((checked["ok"], checked["failed"]), (1, 1))
        self.tool("footprint_wizard", {"action": "generate"}, error=True)
        # A preset that is not the family's is refused; it used to fall back to the first one (sop + SOIC-8 gave SOIC-16).
        for name in ("footprint_wizard", "create_footprint"):
            self.assertIn("use family gullwing", self.tool(name, {"action": "generate", "family": "sop", "preset": "SOIC-8"} if name == "footprint_wizard" else {"family": "sop", "preset": "SOIC-8"}, error=True))
        self.assertIn("sop presets", self.tool("footprint_wizard", {"action": "generate", "family": "sop", "preset": "nonsense-xyz"}, error=True))
        self.assertEqual(self.tool("footprint_wizard", {"action": "generate", "family": "sop"})["ipc_name"], "SOIC127P600X175-16N")
        wrong = self.tool("create_footprint", {"batch": "family,preset\nsop,SOIC-8\ngullwing,SOIC-8\n"})
        self.assertEqual((wrong["added"], wrong["failed"]), (1, 1))
        self.assertIn("use family gullwing", wrong["batch"][0]["error"])
        # Round-off: KiCad's convention reproduces KiCad's R_0402_1005Metric land (0.54 × 0.64 at ±0.51).
        r0402 = self.tool("footprint_wizard", {"action": "generate", "family": "chip", "preset": "0402", "round_off": "kicad"})
        self.assertEqual((r0402["round_off"], r0402["land"]["length"], r0402["land"]["centre"], r0402["X"]), ("kicad", 0.54, 0.51, 0.64))
        fine = self.tool("create_footprint", {"family": "sop", "preset": "TSSOP-16", "round_off": 0.01})
        self.assertEqual(fine["round_off"], 0.01)
        self.tool("footprint_wizard", {"action": "generate", "family": "chip", "round_off": 0.2}, error=True)
        self.assertEqual(revision(self.path), self.digest)
        batch = self.tool("create_footprint", {"batch": "family,preset,density,pins\nsop,TSSOP-16,B,\ndpak,TO-252-2 (DPAK),B,\nsop,SOIC-16,B,7\n"})
        self.assertEqual((batch["added"], batch["failed"]), (2, 1))
        self.assertTrue(json.loads(Path(batch["proposal_file"]).read_text())["ops"])
        self.tool("create_footprint", {"batch": "x", "family": "chip"}, error=True)
        piped = self.tool("pipeline", {"steps": [{"tool": "create_footprint", "args": {"family": "nolead", "preset": "QFN-32 5×5"}},
                                                 {"tool": "create_symbol", "args": {"name": "QFN part", "pins": "1\tA\n2\tB"}}]})
        self.assertEqual(json.loads(Path(piped["proposal_file"]).read_text())["summary"]["edits"], ["create_footprint", "create_symbol"])
        self.assertEqual(revision(self.path), self.digest)

    def test_routing_tools_propose_new_copper(self):
        self.start()
        args = {"from": {"component": "R1", "pad": "2"}, "to": {"component": "C1", "pad": "1"}}
        unrouted = self.tool("run_drc", {"rules": ["unrouted"]})["total"]
        tools = (("route_connection", "router", args), ("autoroute", "autorouter", {"nets": ["FILTER"]}),
                 ("fanout", "fanout", {}))
        available = dict(resolve(module for _, module, _ in tools))
        for name, module, call in tools:
            if module not in available:
                self.assertIn("not available", self.tool(name, call, error=True))
                continue
            result = self.tool(name, call, timeout=30)
            if name == "fanout":  # The sample has no fine-pitch or BGA parts to fan out.
                self.assertEqual((result["changes"], result["proposal_file"], result["report"]["fanned"]), (0, None, 0))
                continue
            self.assertGreater(result["tracks"], 0, result)
            proposal = json.loads(Path(result["proposal_file"]).read_text())
            added = [op["value"] for op in proposal["ops"] if op["op"] == "add"]
            self.assertTrue(added and all(op["target"] == "item" and op["document"] == self.pcb for op in proposal["ops"]))
            self.assertTrue(all(i["kind"] in ("track", "via") and i["net"] == "FILTER" for i in added))
            applied = apply_proposal(read_design(self.path), proposal)
            board = next(d for d in applied["documents"] if d["id"] == self.pcb)
            self.assertLessEqual({i["id"] for i in added}, {i["id"] for i in board["items"]})
        if "router" in available:
            self.assertEqual(self.tool("route_connection", args)["net"], "FILTER")
            self.assertIn("different nets", self.tool("route_connection", {"from": args["from"], "to": {"component": "J1", "pad": "3"}}, error=True))
            self.assertIn("no pad", self.tool("route_connection", {"from": args["from"], "to": {"component": "C1", "pad": "9"}}, error=True))
            # A route corridor (Route in Corridor): a polygon around the board routes; one away from the start is refused.
            self.assertEqual(self.tool("route_connection", dict(args, corridor=[[-1e3, -1e3], [1e3, -1e3], [1e3, 1e3], [-1e3, 1e3]]))["net"], "FILTER")
            self.assertIn("outside the route corridor", self.tool("route_connection", dict(args, corridor=[[900, 900], [901, 900], [901, 901]]), error=True))
            self.assertIn("no room", self.tool("route_connection", dict(args, room="Nowhere"), error=True))
            self.assertIn("not both", self.tool("route_connection", dict(args, room="Nowhere", corridor=[[0, 0], [1, 0], [1, 1]]), error=True))
            # Routed in one pipeline, the connection no longer counts as unrouted.
            routed = self.tool("pipeline", {"steps": [{"tool": "route_connection", "args": args}, {"tool": "run_drc", "args": {"rules": ["unrouted"]}}]})
            self.assertEqual(routed["steps"][1]["result"]["total"], unrouted - 1)
        self.assertEqual(revision(self.path), self.digest)

    def test_routing_tools_keep_to_the_layers_of_board_regions(self):
        """A region between two pads has no Top copper, and a flex region allows no vias: the tools route round it or say why."""
        project = read_design(self.path)
        board = next(d for d in project["documents"] if d["id"] == self.pcb)
        part = lambda ref: next(i for i in board["items"] if i["kind"] == "part" and i["ref"] == ref)
        for ref, x in (("R1", 5), ("C1", 45)):
            part(ref).update(x=x, y=5, angle=0)
        board["items"] = [part("R1"), part("C1")]
        board["outline"] = [[0, 0], [50, 0], [50, 30], [0, 30]]
        copper = lambda key: {"type": "Signal", "name": key + " Layer", "material": "Copper", "thickness": .035, "key": key}
        film = lambda name: {"type": "Coverlay", "name": name, "material": "Polyimide coverlay", "thickness": .0125, "dk": 3.4, "df": .004}
        core = {"type": "Dielectric", "name": "Core", "material": "FR-4", "thickness": 1.5, "dk": 4.2, "df": .02}
        board["stackup"] = {
            "layers": [copper("Top"), core, copper("Bottom")],
            "substacks": [{"id": "tail", "name": "Tail", "flex": True, "layers": [film("Top Coverlay"), copper("Bottom"), film("Bottom Coverlay")]}],
            "regions": [{"id": "body", "name": "Body", "stack": "main", "points": [[0, 0], [20, 0], [20, 15], [30, 15], [30, 0], [50, 0], [50, 30], [0, 30]]},
                        {"id": "tail", "name": "Tail", "stack": "tail", "points": [[20, 0], [30, 0], [30, 15], [20, 15]]}]}
        write_design(self.path, project)
        self.start()
        args = {"from": {"component": "R1", "pad": "2"}, "to": {"component": "C1", "pad": "1"}}
        for tool, call in (("route_connection", args), ("autoroute", {"nets": ["FILTER"]}), ("autoroute", {"nets": ["FILTER"], "engine": "v2"})):
            result = self.tool(tool, call, timeout=30)
            routed = apply_proposal(read_design(self.path), json.loads(Path(result["proposal_file"]).read_text()))
            items = next(d for d in routed["documents"] if d["id"] == self.pcb)["items"]
            tops = [i for i in items if i["kind"] == "track" and i["layer"] == "Top"]
            self.assertTrue(tops, tool)
            for track in tops:
                for (ax, ay), (bx, by) in zip(track["points"], track["points"][1:]):
                    for k in range(101):
                        x, y = ax + (bx - ax) * k / 100, ay + (by - ay) * k / 100
                        self.assertFalse(20.001 < x < 29.999 and y < 14.999, (tool, track["points"]))
            for via in (i for i in items if i["kind"] == "via"):
                r = via["diameter"] / 2
                self.assertFalse(20 - r < via["x"] < 30 + r and via["y"] < 15 + r - .15, (tool, via))
        self.assertIn("Layer Top does not exist in board region Tail.",
                      self.tool("route_connection", {"from": {"x": 25, "y": 5}, "to": args["to"], "net": "FILTER", "layer": "Top"}, error=True))

    def applied_by_write(self, tool, args):
        """Save the same edit in place in a scratch copy and reopen its authored model."""
        copy = self.dir / "copy"
        target = copy / self.path.name
        self.restore_authored_files(self.fixture, copy)
        result = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(target), "--allow-write", "--cli", tool,
                                 "--args", json.dumps(dict(args, mode="write"))], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        return read_design(target)

    def restore_authored_files(self, files, directory=None):
        root = directory or self.dir
        for name, data in files.items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)

    def backups(self):
        return {path.resolve() for path in (self.dir / ".waffle" / "local" / "mcp").glob("backup-*.zip")}

    def assert_backup(self, receipt, before, source):
        backup = Path(receipt["backup"])
        self.assertEqual(backup.parent.resolve(), (self.dir / ".waffle" / "local" / "mcp").resolve())
        with zipfile.ZipFile(backup) as archive:
            meta = json.loads(archive.read("backup.json"))
            self.assertEqual(meta["source_sha256"], source)
            saved = {row["path"]: row["sha256"] for row in meta["targets"]}
            self.assertEqual(set(saved), set(receipt["files"]))
            self.assertEqual(set(archive.namelist()), {"backup.json"} |
                             {"previous/" + name for name in saved if name in before})
            for name, digest in saved.items():
                if name in before:
                    self.assertEqual(archive.read("previous/" + name), before[name])
                    self.assertEqual(digest, hashlib.sha256(before[name]).hexdigest())
                else:
                    self.assertIsNone(digest)

    def test_pipeline_runs_steps_on_one_copy(self):
        self.start()
        steps = [{"tool": "annotate", "args": {"action": "update"}}, {"tool": "run_drc", "args": {"rules": ["width"]}},
                 {"tool": "propose_rule_change", "args": {"changes": [{"action": "update", "rule_id": "width-1", "set": {"min": 0.04}}]}},
                 {"tool": "run_drc", "args": {"rules": ["width"]}}, {"tool": "pour_polygons"}, {"tool": "run_erc", "args": {"limit": 0}},
                 {"tool": "generate_fabrication", "args": {"include": ["gerber"], "date": "2026-01-01T00:00:00Z"}}]
        result = self.tool("pipeline", {"steps": steps, "source_sha256": self.digest}, timeout=30)
        self.assertEqual([s["tool"] for s in result["steps"]], [s["tool"] for s in steps])
        self.assertEqual(result["steps"][1]["result"]["total"], 1)
        self.assertEqual(result["steps"][3]["result"]["total"], 0)
        self.assertNotIn("unannotated", result["steps"][5]["result"]["by_check"])
        drc_before, drc_after, erc = (result["steps"][i]["result"] for i in (1, 3, 5))
        self.assertEqual((drc_before["passed"], drc_after["passed"]), (False, True))
        # Checks after an edit describe the working copy, not the saved file their file_revision names.
        self.assertEqual((drc_before["working_copy"], drc_before["file_revision"]), (True, self.digest))
        # The top level says what was checked, before the steps: the last run of each check, and stale because the pour
        # followed the last run_drc.
        self.assertTrue(result["executed"])
        self.assertLess(list(result).index("verification"), list(result).index("steps"))
        check = result["verification"]
        self.assertEqual((check["ran"], check["passed"], check["stale"], check["errors"]),
                         (["run_drc", "run_erc"], None, True, erc["counts"]["Fatal"] + erc["counts"]["Error"]))
        self.assertEqual(check["by_check"], {"run_drc": {}, "run_erc": erc["by_check"]})
        # Against the saved project, the rule change clears the thin track's width finding.
        self.assertEqual(check["introduced"], {"total": 0, "items": []})
        self.assertEqual([(r["type"], r["rule_id"], r["id"]) for r in check["resolved"]["items"]], [("width", "width-1", "thin")])
        proposal = json.loads(Path(result["proposal_file"]).read_text())
        self.assertEqual((proposal["version"], proposal["tool"]), (2, "pipeline"))
        self.assertEqual(proposal["summary"]["edits"], ["annotate", "propose_rule_change", "pour_copper"])
        self.assertEqual(len(self.proposals()), 1)
        fab = [Path(f["path"]).read_text() for f in result["steps"][6]["result"]["files"]]
        self.assertTrue(any("G36*" in text for text in fab))  # Poured copper regions are plotted from the edited copy.
        # Nothing persists between calls: the saved project still needs annotation.
        self.assertIn("unannotated", self.tool("run_erc", {"limit": 0})["by_check"])
        message = self.tool("pipeline", {"steps": [{"tool": "pour_polygons"}, {"tool": "get_rule", "args": {"rule_id": "missing"}}]},
                            error=True, timeout=30)
        self.assertIn("Step 2 (get_rule) failed", message)
        self.tool("pipeline", {"steps": [{"tool": "run_drc", "args": {"mode": "proposal"}}]}, error=True)
        self.assertEqual(len(self.proposals()), 1)
        self.assertEqual(revision(self.path), self.digest)

    def test_pipeline_ends_at_a_step_that_leaves_pours_unfilled(self):
        self.start("--allow-write")
        board = lambda design: next(d for d in design["documents"] if d["id"] == self.pcb)
        part = next(i for i in board(read_design(self.path))["items"] if i["kind"] == "part")
        self.tool("propose_rule_change", {"mode": "write", "changes": [{"action": "add", "type": "clearance", "name": "Near one part", "set": {
            "scope": {"languageVersion": 1, "source": "object near %s within 3 mm" % part["ref"]}, "gap": 0.5}}]})
        # Two parts have the name the rule measures from: no pour can be filled. Ground is poured first, the supply waits for it.
        design = read_design(self.path)
        pcb, pour = board(design), {"kind": "polygon", "layer": "Top", "closed": True, "width": 0}
        pcb["items"] = [i for i in pcb["items"] if i["kind"] != "polygon"] + [
            {**part, "id": "twin", "x": part["x"] + 4},
            {**pour, "id": "ground", "net": "GND", "pourIndex": 0, "points": [[1, 1], [30, 1], [30, 18], [1, 18]]},
            {**pour, "id": "supply", "net": "VDD", "pourIndex": 1, "points": [[5, 5], [25, 5], [25, 15], [5, 15]]}]
        pcb.pop("pcbDrawing", None)
        write_design(self.path, design)
        self.start("--allow-write")
        export = {"tool": "export_kicad", "args": {"output_dir": "kicad"}}

        def ends(step, lists):
            before = authored_files(self.dir)
            out = self.tool("pipeline", {"steps": [step, export], "mode": "write"}, timeout=60)
            self.assertEqual((out["executed"], out["changes"], [s["tool"] for s in out["steps"]], authored_files(self.dir)), (False, 0, [step["tool"]], before))
            self.assertEqual(out["failed_step"], {"step": 1, "tool": step["tool"], "skipped": 1,
                                                  "reason": "Some pours were not filled; its result lists them under %s." % " and ".join(lists)})
            result = out["steps"][0]["result"]
            self.assertEqual([k for k in ("failed", "blocked") if result.get(k)], lists)
            return result
        both = ends({"tool": "pour_polygons"}, ["failed", "blocked"])
        self.assertEqual(([f["id"] for f in both["failed"]], both["blocked"]), (["ground"], ["supply"]))
        self.assertIn("a design rule could not be applied (Near one part", both["failed"][0]["reason"])
        ends({"tool": "propose_planes", "args": {"nets": ["GND"]}}, ["failed"])
        # Alone it ends as the direct call does. With the stopped pour stored, one that waits for it has only that to say.
        self.assertTrue(self.tool("pipeline", {"steps": [{"tool": "pour_polygons"}], "mode": "write"}, timeout=60)["executed"])
        self.assertEqual(ends({"tool": "pour_polygons", "args": {"polygon_ids": ["supply"]}}, ["blocked"])["blocked"], ["supply"])
        # Listing the pours, and a step that pours as a side effect, are no failure.
        fence = {"tool": "run_command", "args": {"command": "via_fence", "args": {
            "document_id": self.pcb, "action": "place", "kind": "path", "source": {"trackIds": ["thin"]}, "params": {"net": "VDD"}}}}
        out = self.tool("pipeline", {"steps": [{"tool": "pour_polygons", "args": {"action": "list"}}, fence, {"tool": "run_drc", "args": {"limit": 1}}]}, timeout=60)
        self.assertEqual((out["executed"], "failed_step" in out, len(out["steps"])), (True, False, 3))
        pours = out["steps"][1]["result"]["untrusted_design_text"]["pours"]
        self.assertEqual(([f["id"] for f in pours["failed"]], pours["blocked"]), (["ground"], ["supply"]))

    def test_pipeline_verification_compares_with_the_saved_project(self):
        self.start()
        short = {"tool": "run_command", "args": {"command": "add_items", "args": {"document_id": self.pcb, "items": [
            {"kind": "track", "layer": "Top", "net": "VDD", "width": 0.3, "points": [[7, 17], [7, 19]]}]}}}
        result = self.tool("pipeline", {"steps": [short, {"tool": "run_drc", "args": {"limit": 1}}]}, timeout=30)
        check, drc = result["verification"], result["steps"][1]["result"]
        self.assertEqual((check["ran"], check["passed"], check["errors"]), (["run_drc"], False, drc["total"]))
        added = result["steps"][0]["result"]["untrusted_design_text"]["added"][0]
        introduced = [(r["type"], r["rule_id"], sorted([r["id"], r["other_id"]])) for r in check["introduced"]["items"]]
        self.assertIn(("short", "short-1", sorted([added, "thin"])), introduced)
        self.assertEqual((check["introduced"]["total"], len(introduced), check["resolved"]["total"]), (3, 3, 0))
        # A failing check still leaves the proposal for review.
        self.assertTrue(Path(result["proposal_file"]).is_file())
        # Deleting the thin track clears its width finding.
        fixed = self.tool("pipeline", {"steps": [{"tool": "delete_items", "args": {"ids": ["thin"]}}, {"tool": "run_drc"}]}, timeout=30)
        self.assertIn(("width", "thin"), [(r["type"], r["id"]) for r in fixed["verification"]["resolved"]["items"]])
        # No check step: nothing claims a pass.
        unchecked = self.tool("pipeline", {"steps": [short]}, timeout=30)
        self.assertEqual((unchecked["executed"], unchecked["verification"]), (True, {"ran": [], "passed": None}))
        # The saved project alone: no working copy, nothing to compare.
        saved = self.tool("pipeline", {"steps": [{"tool": "run_drc"}]}, timeout=30)
        self.assertEqual((saved["verification"]["passed"], saved["verification"]["by_check"]["run_drc"]), (False, {"unrouted": 3, "width": 1}))
        self.assertNotIn("working_copy", saved["steps"][0]["result"])
        self.assertNotIn("introduced", saved["verification"])
        # A check that an edit follows no longer describes the design: it cannot pass.
        shorts = {"tool": "run_drc", "args": {"rules": ["short"]}}
        stale = self.tool("pipeline", {"steps": [shorts, short]}, timeout=30)["verification"]
        self.assertEqual((stale["ran"], stale["passed"], stale["stale"], stale["errors"]), (["run_drc"], None, True, 0))
        rechecked = self.tool("pipeline", {"steps": [shorts, short, shorts]}, timeout=30)["verification"]
        self.assertEqual((rechecked["passed"], rechecked["errors"]), (False, 1))
        self.assertNotIn("stale", rechecked)
        # Stale when an edit follows any check it reports, not only the last one.
        erc_first = self.tool("pipeline", {"steps": [{"tool": "run_erc"}, {"tool": "annotate", "args": {"action": "update"}}, {"tool": "run_drc"}]}, timeout=30)
        self.assertEqual((erc_first["verification"]["passed"], erc_first["verification"]["stale"]), (None, True))
        # errors counts the open findings that decide passed: a rule named alone, on a board with other findings.
        named = self.tool("pipeline", {"steps": [{"tool": "run_drc", "args": {"rules": ["ShortCircuit"]}}]}, timeout=30)["verification"]
        self.assertEqual((named["passed"], named["errors"]), (True, 0))
        # A board the saved project lacks has nothing to compare with; its own check stands.
        spare = {"tool": "run_command", "args": {"command": "add_document", "args": {"kind": "pcb", "name": "Spare"}}}
        added = self.tool("pipeline", {"steps": [spare, {"tool": "run_drc", "args": {"document_id": "Spare"}}]}, timeout=30)
        self.assertEqual(added["verification"]["ran"], ["run_drc"])
        self.assertIn("has no board", added["verification"]["comparison"])
        self.assertNotIn("introduced", added["verification"])

    def edited_pipeline(self, edit, *steps):
        """A pipeline whose first step (run_script) leaves the working copy as edit(project) makes it."""
        from server import Server
        from board_runner import BoardRunner
        from unittest.mock import patch

        def script(modules, request, project, timeout):
            edited = json.loads(project)
            edit(edited)
            return {"log": [], "error": None, "result": 0, "transactions": 1}, json.dumps(edited)

        server = Server(self.path)
        self.addCleanup(server.close)
        with patch.object(BoardRunner, "sandbox", side_effect=script):
            return server.call("pipeline", {"steps": [{"tool": "run_script", "args": {"code": "return 0"}}, *steps]})

    def test_pipeline_comparison_never_fails_the_check(self):
        """A rule set only the working copy has: run_drc checks with it and says why there is no comparison."""
        def shop(project):
            project["ruleSets"] = {"version": 1, "sets": [{"name": "Shop", "rules": dict(rules_book(0.04), version=2)}]}
        result = self.edited_pipeline(shop, {"tool": "run_drc", "args": {"rule_set": "Shop"}})
        drc = result["steps"][1]["result"]
        self.assertEqual((drc["rule_set"], drc["by_check"]), ("Shop", {"unrouted": 3}))
        self.assertIn("No rule set is named Shop", result["verification"]["comparison"])
        self.assertNotIn("introduced", result["verification"])

    def test_pipeline_change_counts_findings_per_identity(self):
        """Findings are compared as counts per identity: a second unrouted C1-R1 connection is one introduced finding,
        though the saved board already has one between the same parts. max_per_rule shortens the list, not the comparison."""
        def second_net(project):
            parts = {i.get("ref"): i for d in project["documents"] if d["kind"] == "pcb" for i in d["items"] if i["kind"] == "part"}
            parts["R1"]["pinNets"]["1"] = parts["C1"]["pinNets"]["2"] = "SECOND"
        result = self.edited_pipeline(second_net, {"tool": "run_drc", "args": {"rules": ["unrouted"]}})
        pair = lambda r: sorted([r["id"], r["other_id"]])
        self.assertEqual([pair(r) for r in result["verification"]["introduced"]["items"]].count(["b-C1", "b-R1"]), 1)
        self.assertNotIn("comparison", result["verification"])
        capped = self.edited_pipeline(second_net, {"tool": "run_drc", "args": {"max_per_rule": 1}})["verification"]
        self.assertNotIn("comparison", capped)
        self.assertEqual([pair(r) for r in capped["introduced"]["items"]].count(["b-C1", "b-R1"]), 1)

    def test_pipeline_analysis_steps_read_the_edited_copy(self):
        self.start()
        vdd = [[3.8, 8.46], [7.2, 8.46], [9.16, 6.5], [14.5, 6.5], [15.9, 5.1], [19.7, 5.1]]
        edit = {"tool": "run_command", "args": {"command": "add_items", "args": {"document_id": self.pcb, "items": [
            {"kind": "track", "layer": "Top", "net": "VOUT", "width": 0.32, "points": [[32.2, 9.03], [36, 9.03]]},
            {"kind": "track", "layer": "Bottom", "net": "VDD", "width": 1.5, "points": vdd},
            {"kind": "track", "layer": "Top", "net": "VIN", "width": 2, "points": [[3.8, 11], [9.1, 11]]}]}}}
        analyses = [("si_analysis", {"nets": ["VOUT"]}, lambda r: r["items"][0]["length"]),
                    ("current_capacity_check", {"currents": {"VOUT": 1}, "nets": ["VOUT"]}, lambda r: r["summary"]["checked"]),
                    ("si_simulate", {"net": "VOUT", "corners": ["typ"]}, lambda r: r["metrics"]),
                    ("pdn_analyze", {"net": "VDD"}, lambda r: r["results"][0]["loads"][0]["drop_v"]),
                    ("thermal_map", {"power": {"R1": 1}}, lambda r: r["summary"]["maxRise"])]
        result = self.tool("pipeline", {"steps": [edit, *({"tool": t, "args": a} for t, a, _ in analyses)]}, timeout=60)
        for (tool, args, measure), step in zip(analyses, result["steps"][1:]):
            with self.subTest(tool):
                self.assertTrue(step["result"]["working_copy"])
                self.assertNotEqual(measure(step["result"]), measure(self.tool(tool, args, timeout=30)))
        # field_solve takes the layer's geometry from the stack-up the pipeline changed.
        solve = {"layer": "Top", "geometry": {"w": 0.3}}
        stacked = self.tool("pipeline", {"steps": [{"tool": "stackup_propose", "args": {"preset": "4"}}, {"tool": "field_solve", "args": solve}]}, timeout=30)
        self.assertNotEqual(stacked["steps"][1]["result"]["geometry"]["h"], self.tool("field_solve", solve)["geometry"]["h"])

    def test_annotation_uses_the_prepared_board_changes(self):
        model = json.loads(evaluate("""JSON.stringify((()=>{
          const p = WaffleParts.example(), board = p.documents.find(d => d.kind === "pcb");
          const locked = {...board, id:Waffle.id(), name:"Board with a locked designator",
            items:board.items.map(i => ({...i, id:Waffle.id(), ...(i.ref === "C2" ? {designatorLocked:true} : {})}))};
          p.documents.push(locked);
          return p;
        })())"""))
        self.dir = self.dir / "annotation"
        self.path = write_design(self.dir / "Board.waffle", model)
        source = revision(self.path)
        original = authored_files(self.dir)
        args = {"order": "across-down", "action": "annotate"}
        self.start()
        plan = self.tool("annotate", args)
        expected = [("C2", "C1"), ("C1", "C2")]
        self.assertEqual([(r["current"], r["proposed"]) for r in plan["items"]], expected)
        self.assertEqual([(r["before"], r["after"]) for r in plan["board"]], expected)
        self.assertTrue(any("C2 is locked" in issue for issue in plan["issues"]))
        self.assertTrue(any("would duplicate designator C2" in issue for issue in plan["issues"]))
        self.assertEqual((plan["schematic_changes"], plan["board_changes"]), (2, 2))
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_command",
                              "--args", json.dumps({"command": "annotate", "mode": "plan", "args": args})],
                             check=True, text=True, capture_output=True, timeout=20)
        self.assertEqual(json.loads(cli.stdout), dict(plan, command="annotate", tool="annotate"))
        schematic_only = self.tool("annotate", dict(args, back_annotate=False))
        self.assertEqual(schematic_only["items"], plan["items"])
        self.assertEqual((schematic_only["board"], schematic_only["board_changes"], schematic_only["issues"]), ([], 0, []))
        self.assertIn("allow-write", self.tool("annotate", dict(args, mode="write", source_sha256=source), error=True))
        self.assertEqual(authored_files(self.dir), original)
        self.assertEqual(self.proposals(), [])

        changes = {(r["sheet"], r["id"]): (r["current"], r["proposed"]) for r in plan["items"]}
        changes.update({(r["board"], r["id"]): (r["before"], r["after"]) for r in plan["board"]})

        def proposed_edits(receipt):
            proposal = json.loads(Path(receipt["proposal_file"]).read_text())
            self.assertEqual(proposal["source_sha256"], source)
            self.assertTrue(all(row["field"] == "ref" for row in proposal["changes"]))
            return {(r["document"], r["id"]): (r["before"], r["after"]) for r in proposal["changes"]}

        proposed = self.tool("annotate", dict(args, mode="proposal", limit=1, offset=1))
        self.assertEqual(proposed["items"], plan["items"][1:])
        self.assertEqual(proposed["board"], plan["board"])
        self.assertEqual(proposed["issues"], plan["issues"])
        self.assertEqual(proposed_edits(proposed), changes)
        scripted = self.tool("run_script", {
            "code": "return api.annotate.apply({action:'annotate', order:'across-down', boards:'*'});",
        }, timeout=20)
        self.assertIsNone(scripted["error"])
        self.assertEqual(scripted["transactions"], 1)
        self.assertEqual(proposed_edits(scripted), changes)
        self.assertEqual(revision(self.path), source)

        self.start("--allow-write")
        self.assertIn("changed since", self.tool("annotate", dict(args, mode="write", source_sha256="f"*64), error=True))
        self.assertEqual(revision(self.path), source)
        written = self.tool("annotate", dict(args, mode="write", source_sha256=source))
        for k in ("items", "board", "issues", "schematic_changes", "board_changes"):
            self.assertEqual(written[k], plan[k])
        saved = {(d["id"], i["id"]): i["ref"] for d in read_design(self.path)["documents"] for i in d["items"] if i["kind"] == "part"}
        self.assertEqual({k: saved[k] for k in changes}, {k: after for k, (_, after) in changes.items()})
        self.assertIn("changed since", self.tool("annotate", dict(args, mode="write", source_sha256=source), error=True))
        self.assertEqual(revision(self.path), written["file_revision"])

    def test_script_no_changes_preserves_native_completion(self):
        self.start("--allow-write")
        code = "return { count:await api.items.count(), unchanged:true };"
        request = {"code": code}
        preview = self.tool("run_script", request)
        self.assertEqual((preview["transactions"], preview["changes"], preview["proposal_file"]), (0, 0, None))
        self.assertNotIn("unchanged", preview)
        self.assertTrue(preview["result"]["unchanged"])
        written = self.tool("run_script", dict(request, mode="write", source_sha256=self.digest))
        self.assertEqual((written["transactions"], written["changes"], written["written"]), (0, 0, None))
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_script",
                              "--args", json.dumps(request)], check=True, text=True, capture_output=True, timeout=20)
        cold = json.loads(cli.stdout)
        self.assertEqual({k:v for k,v in cold.items() if k != "ms"}, {k:v for k,v in preview.items() if k != "ms"})
        self.assertIn("changed since", self.tool("run_script", dict(request, source_sha256="f"*64), error=True))
        pipeline = self.tool("pipeline", {"mode":"write", "steps":[{"tool":"run_script", "args":request}]})
        self.assertEqual((pipeline["changes"], pipeline["written"], pipeline["steps"][0]["result"]["transactions"]), (0, None, 0))
        edit = "await api.transaction('Grid', tx => tx.setDocument(args.board, {grid:.375}));"
        edit_args = {"args":{"board":self.pcb}, "mode":"write", "source_sha256":self.digest}
        failed = self.tool("run_script", dict(edit_args, code=edit + "throw Error('stop');"))
        self.assertEqual((failed["error"], failed["transactions"], failed["changes"]), ("stop", 1, 0))
        if sys.platform == "darwin":
            timed_out = self.tool("run_script", dict(edit_args, code=edit + "for (;;) {}", timeout_ms=300))
            self.assertIn("time limit", timed_out["error"])
            self.assertEqual(timed_out["changes"], 0)
        self.assertEqual(authored_files(self.dir), self.fixture)
        self.assertEqual(self.proposals(), [])

        saved = self.tool("run_script", dict(edit_args, code=edit))
        self.assertEqual((saved["changes"], saved["transactions"]), (1, 1))
        board = next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb)
        self.assertEqual(board["grid"], .375)
        self.assertIn("changed since", self.tool("run_script", dict(edit_args, code=edit), error=True))
        self.start()
        self.assertIn("allow-write", self.tool("run_script", dict(request, mode="write"), error=True))
        self.start("--read-only")
        self.assertIn("read-only", self.tool("run_script", request, error=True))

    def test_public_v1_power_track_workflow(self):
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "extension-api-v1"
        project = json.loads((fixtures / "power-tracks.json").read_text())
        example = SERVER.parents[1] / "extensions" / "examples" / "scripts" / "widen-power-tracks.js"
        code = (fixtures / "widen-workflow.js").read_text().replace("/* public-example */", example.read_text())
        root = self.dir / "public-api"
        self.path = write_design(root / "Power.waffle", project)
        original = authored_files(root)
        source = revision(self.path)

        board = project["documents"][0]
        fields = ("id", "net", "width", "points")
        tracks = [{key: track[key] for key in fields} for track in board["items"]]
        design = {
            "apiVersion": 1, "name": project["name"], "units": project["units"],
            "document": {**{key: board[key] for key in ("id", "kind", "name", "grid", "outline")}, "itemCount": len(tracks)},
            "tracks": tracks,
        }
        edited = dict(design, tracks=[dict(track, width=0.5) if track["net"] == "GND" else track for track in tracks])
        result = {"before": design, "edit": {"widened": 1, "applied": 1}, "after": edited}
        request = {"code": code, "source_sha256": source}

        self.start()
        read = self.tool("run_script", dict(request, args={"inspect": True}), timeout=15)
        self.assertEqual(read["result"], {"before": design, "edit": None, "after": design})
        self.assertEqual((read["transactions"], read["changes"], read["proposal_file"]), (0, 0, None))
        self.assertEqual(list(root.glob("*.waffle-ai")), [])
        self.assertEqual(authored_files(root), original)
        preview = self.tool("run_script", request, timeout=15)
        self.assertEqual(preview["result"], result)
        self.assertEqual((preview["transactions"], preview["changes"]), (1, 1))
        proposal_path = Path(preview["proposal_file"])
        self.assertEqual(proposal_path.parent, root.resolve())
        proposal = json.loads(proposal_path.read_text())
        self.assertEqual(proposal["source_sha256"], source)
        self.assertEqual(proposal["ops"], [{
            "op": "set", "target": "item", "document": board["id"], "id": tracks[0]["id"],
            "path": ["width"], "before": 0.2, "after": 0.5,
        }])
        self.assertEqual(authored_files(root), original)
        write = dict(request, mode="write")
        self.assertIn("allow-write", self.tool("run_script", write, error=True))
        self.assertEqual(authored_files(root), original)

        self.start("--allow-write")
        save = self.tool("run_script", write, timeout=15)
        self.assertEqual(save["result"], result)
        self.assertEqual((save["transactions"], save["changes"]), (1, 1))
        after_write = authored_files(root)
        self.assertEqual(set(after_write), set(original))
        changed = [name for name, data in original.items() if after_write[name] != data]
        self.assertEqual(changed, ["Power board.wpcb"])
        saved_board = read_design(self.path)["documents"][0]
        self.assertEqual([{key: track[key] for key in fields} for track in saved_board["items"]], edited["tracks"])
        self.assertIn("changed since", self.tool("run_script", write, error=True))
        self.assertEqual(authored_files(root), after_write)

    def test_script_rejects_malformed_completion(self):
        from server import Server
        from board_runner import BoardRunner
        from unittest.mock import patch

        server = Server(self.path)
        self.addCleanup(server.close)
        head = {"log": [], "error": None, "result": 0, "transactions": 0}
        for result, body in [
            (head, None),
            (dict(head, unchanged=True, transactions=False), None),
            (dict(head, unchanged=True, transactions=1), None),
            (dict(head, unchanged=True, error="failed"), None),
            (dict(head, unchanged=True), "{}"),
            ({"error": None}, "{}"),
        ]:
            with self.subTest(result=result, body=body), patch.object(BoardRunner, "sandbox", return_value=(result.copy(), body)):
                with self.assertRaisesRegex(ValueError, "invalid result"):
                    server.call("run_script", {"code": "return 0"})
        self.assertEqual(authored_files(self.dir), self.fixture)

    def test_inspect_edit_capable_commands_on_released_revision(self):
        find = {"command":"find_replace", "args":{"query":"10 nF"}}
        status = {"command":"via_fence", "args":{"action":"status"}}
        self.start("--allow-write")
        fence = self.tool("run_command", {"command":"via_fence", "mode":"write",
                          "args":{"action":"place", "kind":"edge", "net":"GND"}}, timeout=20)
        self.assertGreater(fence["changes"], 0)
        draft = read_design(self.path)
        draft_find = self.tool("run_command", find)
        self.assertGreater(draft_find["hits"], 0)
        draft_status = self.tool("run_command", status)
        self.assertIsNone(draft_find["proposal_file"])
        self.assertIsNone(draft_status["proposal_file"])
        self.assertGreater(draft_status["untrusted_design_text"]["fences"][0]["vias"], 0)
        deletion = self.tool("run_command", {"command":"find_replace", "args":{"query":"nF", "replacement":""}})
        self.assertGreater(deletion["changes"], 0, "a supplied empty string is still a replacement")
        published = self.tool("pipeline", {"steps":[{"tool":"run_command", "args":find}, {"tool":"run_command", "args":status}]})
        self.assertEqual(published["changes"], 0)

        self.stop_server()
        self.proc = None
        write_design(self.path, {**draft, "revision":{"letter":"A", "status":"released"}})
        released = authored_files(self.dir)
        self.start("--allow-write")
        for request, expected in [(find, draft_find), (status, draft_status)]:
            self.assertEqual(self.tool("run_command", request), expected)
            args = dict(request, mode="plan")
            plan = self.tool("run_command", args)
            self.assertEqual((plan["changes"], plan["mode"], plan["file_revision"]), (0, "plan", revision(self.path)))
            cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_command",
                                  "--args", json.dumps(args)], check=True, capture_output=True, text=True, timeout=20)
            self.assertEqual(json.loads(cli.stdout), plan)
            written = self.tool("run_command", dict(request, mode="write"))
            self.assertEqual((written["changes"], written["written"]), (0, None))
        self.assertIn("read-only", self.tool("run_command", dict(find, args=dict(find["args"], replacement="11 nF")), error=True))
        self.assertIn("read-only", self.tool("run_command", dict(status, args={"action":"remove"}), error=True))
        self.assertEqual(self.tool("run_script", {"code":"return api.items.count()", "mode":"write"})["changes"], 0)
        self.assertEqual(authored_files(self.dir), released)

    def test_allow_write_saves_atomically_with_conflict_detection(self):
        self.start("--allow-write")
        stale = "f" * 64
        self.assertIn("changed since", self.tool("pour_polygons", {"mode": "write", "source_sha256": stale}, error=True))
        self.assertEqual(revision(self.path), self.digest)
        written = self.tool("annotate", {"mode": "write", "action": "update", "source_sha256": self.digest})
        self.assertEqual(written["file_revision"], revision(self.path))
        self.assertEqual(written["source_sha256"], self.digest)
        self.assert_backup(written, self.fixture, self.digest)
        record = json.loads(Path(written["log"]).read_text().splitlines()[-1])
        self.assertEqual((record["tool"], record["source_sha256"], record["transaction"], record["targets"]),
                         ("annotate", self.digest, written["transaction"], written["files"]))
        project = read_design(self.path)
        refs = [i["ref"] for d in project["documents"] for i in d["items"] if i["kind"] == "part"]
        self.assertNotIn("R?", refs)
        self.assertEqual(self.tool("project_summary")["file_revision"], written["file_revision"])
        self.assertNotIn("unannotated", self.tool("run_erc")["by_check"])
        self.assertEqual(self.proposals(), [])
        self.assertEqual(list(self.dir.glob(".*.tmp")) + list(self.dir.glob("*.tmp")), [])
        # The editor saved the project meanwhile: a write against the earlier revision is refused.
        self.tool("pour_polygons", {"mode": "write", "source_sha256": written["file_revision"]}, timeout=20)
        newest = authored_files(self.dir)
        self.assertIn("changed since", self.tool("pour_polygons", {"mode": "write", "source_sha256": written["file_revision"]}, error=True))
        self.assertEqual(authored_files(self.dir), newest)

    def test_signals_create_from_nets_plan_proposal_and_write(self):
        board = next(d for d in self.design["documents"] if d["id"] == self.pcb)
        for i, name in enumerate(["USB_DP", "USB_DM", "DATA0", "DATA1", "DATA2"]):
            board["items"].append(dict(id="signals-net-" + str(i), kind="track", net=name, layer="Top",
                                       width=0.2, points=[[4, 4 + i], [6, 4 + i]]))
        write_design(self.path, self.design)
        base = authored_files(self.dir)
        sha = revision(self.path)
        args = dict(action="create_from_nets", document_id=self.pcb, source_sha256=sha)
        pair = dict(args, kind="diff", nets=["USB_DM", "USB_DP"], name="USB pair")
        self.start()
        preview = self.tool("signals", dict(pair, mode="plan"))
        self.assertEqual(preview["file_revision"], sha)
        self.assertTrue(preview["untrusted_design_text"])
        self.assertEqual([(g["positive"], g["negative"]) for g in preview["plan"]], [("USB_DP", "USB_DM")])
        bus = self.tool("signals", dict(args, kind="bus", nets=["DATA2", "DATA0", "DATA1"], mode="plan"))
        self.assertEqual(bus["plan"][0]["nets"], ["DATA0", "DATA1", "DATA2"])
        self.assertIn("not found", self.tool("signals", dict(pair, nets=["USB_DP", "MISSING"]), error=True))
        self.assertIn("allow-write", self.tool("signals", dict(pair, mode="write"), error=True))
        self.assertEqual(self.proposals(), [])
        proposal = self.tool("signals", pair)
        self.assertEqual(len(self.proposals()), 1)
        ops = json.loads(Path(proposal["proposal_file"]).read_text())["ops"]
        stored = next(o["after"] for o in ops if o["target"] == "project" and o["path"] == ["signals"])
        created = next(s for s in stored["signals"] if s["name"] == "USB pair")
        self.assertEqual(created["legs"], [{"polarity": 1, "nets": ["USB_DP"]}, {"polarity": -1, "nets": ["USB_DM"]}])
        self.assertEqual(authored_files(self.dir), base)
        self.start("--allow-write")
        written = self.tool("signals", dict(args, kind="tag", nets=["DATA2", "DATA1"], tag="Parallel bus", mode="write"))
        saved = read_design(self.path)
        self.assertEqual(saved["signals"]["nets"]["DATA1"]["tags"], ["Parallel bus"])
        self.assertEqual(saved["signals"]["nets"]["DATA2"]["tags"], ["Parallel bus"])
        self.assert_backup(written, base, sha)
        self.assertEqual(json.loads(Path(written["log"]).read_text().splitlines()[-1])["tool"], "signals")
        self.assertIn("changed since", self.tool("signals", dict(pair, mode="write"), error=True))

    def test_denied_change_log_leaves_project_and_backup_untouched(self):
        from server import Server
        server = Server(self.path, allow_write=True)
        self.addCleanup(server.close)
        log = self.dir / ".waffle" / "local" / "mcp" / "changes.jsonl"
        log.parent.mkdir(parents=True)
        log.write_text("previous record\n")
        os.link(log, log.with_name("earlier-records.jsonl"))
        with self.assertRaisesRegex(ValueError, "change log"):
            server.call("annotate", {"mode": "write", "action": "update"})
        self.assertEqual(authored_files(self.dir), self.fixture)
        self.assertEqual(self.backups(), set())
        self.assertEqual(log.read_text(), "previous record\n")

    def test_failed_output_publication_keeps_ownership_and_user_files(self):
        from unittest.mock import patch
        sys.path.insert(0, str(ROOT / "mcp"))
        import confined_files
        from server import Server
        server = Server(self.path)
        self.addCleanup(server.close)
        dest = server.automation.output_dir({}, "review")
        replace = confined_files.Directory.replace

        def refuse_manifest(folder, temp, name):
            if name == server.automation.OUTPUT_MANIFEST:
                raise PermissionError("The output folder became read-only.")
            return replace(folder, temp, name)

        with patch.object(confined_files.Directory, "replace", refuse_manifest):
            with self.assertRaises(PermissionError):
                server.automation.save_file(dest, "parts.csv", b"Part,Value")
        self.assertEqual(list(dest.iterdir()), [])
        (dest / "parts.csv").write_text("Independent content")
        with self.assertRaisesRegex(ValueError, "did not create"):
            server.automation.save_file(dest, "parts.csv", b"Part,Value")
        self.assertEqual((dest / "parts.csv").read_text(), "Independent content")

    def test_import_denies_input_above_remaining_budget(self):
        from unittest.mock import patch
        sys.path.insert(0, str(ROOT / "mcp"))
        import confined_files
        from server import Server
        server = Server(self.path)
        self.addCleanup(server.close)
        part = self.path.parent / "Bench.kicad_sch"
        part.write_bytes(b"(kicad_sch)")
        with patch.object(confined_files.Directory, "read", autospec=True, side_effect=confined_files.Directory.read) as read, \
                patch.object(server.automation, "IMPORT_BYTES", 4):
            with self.assertRaisesRegex(ValueError, "size limit"):
                server.call("import_design", {"paths": [part.name]})
            ((directory, name, cap), _) = read.call_args
            self.assertEqual(read.call_count, 1)
            self.assertEqual((directory.path / name, cap), (part.resolve(), 4))
        self.assertFalse(server.automation.output_base().exists())

    def test_saved_proposal_review_is_bound_to_file_and_source(self):
        from server import Server
        server = Server(self.path, allow_write=True)
        self.addCleanup(server.close)
        draft = server.call("annotate", {"action":"update", "mode":"proposal"})
        path = Path(draft["proposal_file"])
        name = path.name
        packet = json.loads(path.read_bytes())
        self.assertEqual(packet["format2_base"], server.folder.proposal_base())
        self.assertEqual(packet["version"], 1)
        [change] = packet["changes"]
        preview = server.call("apply_proposal", {"file":name, "limit":1})
        self.assertEqual(preview["total"], 1)
        self.assertEqual(preview["proposal_sha256"], draft["sha256"])
        self.assertEqual(preview["source_sha256"], self.digest)
        with self.assertRaisesRegex(ValueError, "requires"):
            server.call("apply_proposal", {"file":name, "mode":"write"})
        args = {"file":name, "mode":"write", "source_sha256":preview["source_sha256"], "proposal_sha256":preview["proposal_sha256"]}
        with self.assertRaisesRegex(ValueError, "proposal file changed"):
            server.call("apply_proposal", dict(args, proposal_sha256="0"*64))
        self.assertEqual(self.backups(), set())
        self.assertEqual(authored_files(self.dir), self.fixture)
        saved = server.call("apply_proposal", args)
        self.assertEqual(saved["changes"], 1)
        [changed_file] = saved["files"]
        self.assertTrue(changed_file.endswith(".wsch"))
        stored = authored_files(self.dir)
        self.assertEqual(set(stored), set(self.fixture))
        self.assertEqual({name for name in stored if self.fixture[name] != stored[name]}, {changed_file})
        self.assertEqual(revision(self.path), saved["file_revision"])
        sheet = next(doc for doc in read_design(self.path)["documents"] if doc["id"] == change["document"])
        self.assertEqual(next(part for part in sheet["items"] if part["id"] == change["id"])["ref"], change["after"])
        self.assert_backup(saved, self.fixture, self.digest)
        [record] = Path(saved["log"]).read_text().splitlines()
        logged = json.loads(record)
        self.assertEqual(logged["result"]["proposal_sha256"], draft["sha256"])
        with self.assertRaisesRegex(ValueError, "changed since"):
            server.call("apply_proposal", args)
        self.assertEqual(self.backups(), {Path(saved["backup"]).resolve()})
        self.assertEqual(authored_files(self.dir), stored)

    def test_expected_source_follows_engine_snapshot_in_calls_and_pipelines(self):
        from unittest.mock import patch
        from server import Server
        current = dict(read_design(self.path), name="Sensor interface (edited while selecting)")
        for name, args in [("annotate", {"action":"update", "mode":"proposal"}),
                           ("pipeline", {"steps":[{"tool":"annotate", "args":{"action":"update"}}]})]:
            self.restore_authored_files(self.fixture)
            server = Server(self.path)
            try:
                sync = server.automation.sync
                def saved_while_selecting(**scope):
                    write_design(self.path, current)
                    return sync(**scope)
                with patch.object(server.automation, "sync", side_effect=saved_while_selecting), \
                        patch.object(server.automation, "js", wraps=server.automation.js) as execute:
                    with self.assertRaisesRegex(ValueError, "changed since"):
                        server.call(name, dict(args, source_sha256=self.digest))
                    execute.assert_not_called()
                self.assertEqual(self.proposals(), [])
            finally:
                server.close()

    def test_read_only_profile_advertises_and_enforces_inspection(self):
        from server import Server
        server = Server(self.path, read_only=True)
        self.addCleanup(server.close)
        names = {t["name"] for t in server.tool_list()}
        self.assertIn("project_summary", names)
        self.assertIn("run_drc", names)
        self.assertIn("list_translators", names)
        preview = next(t for t in server.tool_list() if t["name"] == "import_design")
        self.assertTrue(preview["annotations"]["readOnlyHint"])
        self.assertEqual(preview["inputSchema"]["properties"]["mode"]["enum"], ["preview"])
        with self.assertRaisesRegex(ValueError, "read-only"):
            server.call("import_design", {"paths":[self.path.name], "mode":"save-as"})
        # Graduated Butter features (links, query, tables, slides, datasheets) are on by default. A read-only run_command
        # advertises PURE_READ_COMMANDS plus their read and state commands (state ones only in plan mode,
        # as the mode enum below allows), and refuses their edit and output commands and export_dxf.
        from commands import PURE_READ_COMMANDS
        from server import GRADUATED_BUTTER
        run = next(t for t in server.tool_list() if t["name"] == "run_command")
        self.assertTrue(run["annotations"]["readOnlyHint"])
        cmd_enum = run["inputSchema"]["properties"]["command"]["enum"]
        self.assertTrue(set(PURE_READ_COMMANDS).issubset(cmd_enum))
        catalog = server.automation.butter_catalog()
        graduated = {name: spec["kind"] for name, (_, spec) in catalog.items() if name.split(".")[1] in GRADUATED_BUTTER}
        inspection = {name for name, kind in graduated.items() if kind in ("read", "state")}
        self.assertEqual({name.split(".")[1] for name in inspection}, set(GRADUATED_BUTTER) - {"odb"})
        self.assertNotIn("butter.odb.export", cmd_enum)
        self.assertLessEqual({"butter.tables.list", "butter.tables.describe", "butter.slides.list", "butter.slides.presenter"}, inspection)
        read_aliases = {"drc", "erc", "via_stubs"}  # run_command aliases of run_drc, run_erc and via_stub_report
        self.assertEqual({c for c in cmd_enum if c not in PURE_READ_COMMANDS}, inspection | read_aliases)
        # An alias behaves as the tool it forwards to: aliases of read tools run (no mode, read or plan),
        # aliases of edit and output tools stay refused and unadvertised.
        from commands import ALIASES
        self.assertEqual({n for n, t in ALIASES.items() if server.automation.tools[t][3] == "read"}, read_aliases)
        targets = {alias: server.call(ALIASES[alias], {}) for alias in sorted(read_aliases)}
        for mode in (None, "read", "plan"):
            mode_arg = {"mode": mode} if mode else {}
            for alias, direct in targets.items():
                result = server.call("run_command", {"command": alias, **mode_arg})
                self.assertEqual(set(result), set(direct) | {"command", "tool"}, (alias, mode))
                self.assertIs(result["untrusted_design_text"], True, alias)
            self.assertEqual(server.call("run_command", {"command": "drc", **mode_arg})["total"], targets["drc"]["total"], mode)
        # Edit modes and stale-source checks stay refused for read aliases, as for the pure read commands.
        for alias in sorted(read_aliases):
            for extra, code in (({"mode": "proposal"}, "read_only"), ({"mode": "write"}, "write_not_allowed"),
                                ({"source_sha256": "0" * 64}, "read_only")):
                with self.assertRaises(ValueError) as denied:
                    server.call("run_command", {"command": alias, **extra})
                self.assertEqual(denied.exception.code, code, (alias, extra))
        listed = {c["command"]: c for c in server.call("list_commands", {})["commands"] if c["kind"] == "alias"}
        self.assertEqual({n for n, c in listed.items() if c["tool_kind"] == "read"}, read_aliases)
        self.assertEqual({c["tool_kind"] for n, c in listed.items() if n not in read_aliases}, {"edit", "output"})
        for alias in sorted(set(ALIASES) - read_aliases):
            self.assertNotIn(alias, cmd_enum)
            for mode_arg in ({}, {"mode": "read"}, {"mode": "plan"}):
                with self.assertRaisesRegex(ValueError, "read-only") as denied:
                    server.call("run_command", {"command": alias, **mode_arg})
                self.assertEqual(denied.exception.code, "read_only", alias)
        for read_q in ("butter.query.plan", "butter.query.search", "butter.query.count",
                       "butter.query.list-saved", "butter.query.get-saved", "butter.query.rule-applicability"):
            self.assertIn(read_q, cmd_enum)
        for write_q in ("butter.query.save-query", "butter.query.delete-saved"):
            self.assertNotIn(write_q, cmd_enum)
        self.assertNotIn("export_dxf", cmd_enum)
        for name in ("butter.tables.create", "butter.tables.edit-cells", "butter.slides.add", "butter.slides.export-pdf"):
            self.assertIn(graduated[name], ("edit", "output"))
            self.assertNotIn(name, cmd_enum)
        for name, args in (("butter.tables.create", {"documentId": "sheet", "x": 0, "y": 0}), ("butter.slides.export-pdf", {})):
            with self.assertRaisesRegex(ValueError, "read-only") as denied:
                server.call("run_command", {"command": name, "args": args, "mode": "plan"})
            self.assertEqual(denied.exception.code, "read_only")
        with self.assertRaisesRegex(ValueError, "allow-write"):
            server.call("run_command", {"command": "butter.slides.start", "args": {}, "mode": "write"})
        self.assertEqual(run["inputSchema"]["properties"]["mode"]["enum"], ["read", "plan"])
        self.assertGreaterEqual(server.call("run_command", {"command": "select", "args": {"kinds": ["part"]}, "mode": "read"})["total"], 1)
        q_search = server.call("run_command", {"command": "butter.query.search", "args": {"source": "part"}, "mode": "read"})
        self.assertGreaterEqual(q_search["count"], 1)
        q_count = server.call("run_command", {"command": "butter.query.count", "args": {"source": "part"}, "mode": "read"})
        self.assertGreaterEqual(q_count["count"], 1)
        self.assertIn("variants", server.call("run_command", {"command": "list_variants"})["untrusted_design_text"])
        for bad_cmd in ({"command": "set_locked"}, {"command": "add_items"}, {"command": "export_dxf"},
                        {"command": "butter.query.save-query", "args": {"name": "Blocked", "source": "part"}},
                        {"command": "butter.query.delete-saved", "args": {"id": "01900000-0000-7000-8000-000000000001"}}):
            with self.assertRaisesRegex(ValueError, "read-only") as denied:
                server.call("run_command", bad_cmd)
            self.assertEqual(denied.exception.code, "read_only")
        self.assertEqual(authored_files(self.dir), self.fixture)
        # Dual-mode inspection tools are narrowed to their read-only actions under --read-only.
        for dual_name in ("pour_copper", "constraints", "signals", "waivers"):
            tool_spec = next(t for t in server.tool_list() if t["name"] == dual_name)
            self.assertTrue(tool_spec["annotations"]["readOnlyHint"], dual_name)
            self.assertNotIn("mode", tool_spec["inputSchema"]["properties"])
        self.assertEqual(server.call("constraints", {"action": "list"})["tab"], "nets")
        self.assertIn("pours", server.call("pour_polygons", {"action": "list"}))
        self.assertIn("items", server.call("signals", {"action": "list"}))
        self.assertIn("items", server.call("waivers", {"action": "list"}))
        for bad_dual in (("pour_polygons", {"action": "repour"}), ("constraints", {"action": "set"}),
                         ("signals", {"action": "create_from_nets"}), ("waivers", {"action": "remove", "ids": ["w1"]})):
            with self.assertRaisesRegex(ValueError, "read-only") as denied:
                server.call(*bad_dual)
            self.assertEqual(denied.exception.code, "read_only")
        for name, args in [("apply_proposal", {"file":"review.waffle-ai"}), ("propose_component_edits", {}),
                           ("generate_bom", {}), ("export_design", {"translator":"excellon"})]:
            self.assertNotIn(name, names)
            with self.assertRaisesRegex(ValueError, "read-only"):
                server.call(name, args)
        self.assertEqual(self.proposals(), [])

    def test_read_aliases_take_read_and_plan_modes_like_read_commands(self):
        from server import Server
        server = Server(self.path)
        self.addCleanup(server.close)
        drc_total = server.call("run_drc", {})["total"]
        for mode in ("read", "plan"):
            self.assertEqual(server.call("run_command", {"command": "drc", "mode": mode})["total"], drc_total, mode)
            self.assertIn("classes", server.call("run_command", {"command": "erc", "mode": mode}))
            self.assertIn("items", server.call("run_command", {"command": "via_stubs", "mode": mode}))
        with self.assertRaisesRegex(ValueError, "does not take mode"):
            server.call("run_command", {"command": "drc", "mode": "proposal"})
        for alias, args in (("repour", {}), ("annotate", {"action": "update"})):
            with self.assertRaisesRegex(ValueError, "Read mode is available only to read-only commands"):
                server.call("run_command", {"command": alias, "args": args, "mode": "read"})
        self.assertEqual(self.proposals(), [])
        self.assertEqual(authored_files(self.dir), self.fixture)

    def test_write_refuses_a_file_changed_after_it_was_read(self):
        sys.path.insert(0, str(ROOT / "mcp"))
        from server import Server
        from automation import Automation
        server = Server(self.path, allow_write=True)
        self.addCleanup(server.close)
        original = Automation.write_folder
        edited = read_design(self.path)
        sheet = next(d for d in edited["documents"] if d["kind"] == "schematic")
        part = next(p for p in sheet["items"] if p["id"] == "s-R1")
        part["value"] = "edited concurrently"

        def edited_meanwhile(automation, tool, summary):
            write_design(self.path, edited)
            return original(automation, tool, summary)
        from unittest.mock import patch
        with patch.object(Automation, "write_folder", edited_meanwhile):
            with self.assertRaisesRegex(ValueError, "changed") as conflict:
                server.call("annotate", {"mode": "write", "action": "update"})
        self.assertEqual(conflict.exception.code, "stale_source")
        newest = authored_files(self.dir)
        self.assertEqual(self.backups(), set())
        current = revision(self.path)
        self.assertNotEqual(current, self.digest)
        # The next call reloads the edited revision and writes on top of it.
        result = server.call("annotate", {"mode": "write", "action": "update"})
        self.assertEqual(result["changes"], 1)
        saved = read_design(self.path)
        part = next(p for d in saved["documents"] for p in d["items"] if p["id"] == "s-R1")
        self.assertEqual(part["value"], "edited concurrently")
        self.assertEqual(part["ref"], "R1")
        self.assert_backup(result, newest, current)

    def test_editor_save_journal_is_read_and_never_overwritten(self):
        # Replay the portable transaction envelope at the point where the editor
        # has published its save but the native folders have yet to install it.
        from folder_files import FolderError
        from server import Server
        sheet, = [name for name in self.fixture if name.endswith(".wsch")]
        before = self.fixture[sheet]
        desired = before.replace('"value":"10 kΩ"'.encode(), b'"value":"edited in editor"', 1)
        self.assertNotEqual(desired, before)
        expected = hashlib.sha256(before).hexdigest()
        digest = hashlib.sha256(desired).hexdigest()
        project_id = json.loads(self.fixture[self.path.name].splitlines()[0])["id"]
        transaction = str(uuid.uuid4())
        payload = json.dumps({"projectId": project_id, "transaction": transaction, "plan": [
            {"path": sheet, "expected": expected, "desired": {"sha256": digest, "length": len(desired)}}
        ]}, sort_keys=True, separators=(",", ":")).encode() + b"\n"
        journal = self.dir / ".waffle" / "journal"
        stage = journal / transaction
        journal.mkdir(mode=0o700, parents=True)
        stage.mkdir(mode=0o700)
        (journal / "lock").touch(mode=0o600)
        active = journal / "active"
        envelope = b"WAFFLE-TXN 1\n" + hashlib.sha256(payload).hexdigest().encode() + b"\n" + payload
        for path, data in ((stage / digest, desired), (active, envelope)):
            path.touch(mode=0o600)
            path.write_bytes(data)
        readonly = Server(self.path, read_only=True)
        self.addCleanup(readonly.close)
        with self.assertRaises(FolderError) as pending:
            readonly.call("project_summary", {})
        self.assertEqual(pending.exception.code, "recovery_pending")
        self.assertEqual(active.read_bytes(), envelope)
        self.assertEqual(authored_files(self.dir), self.fixture)
        self.assertEqual(self.backups(), set())
        server = Server(self.path, allow_write=True)
        self.addCleanup(server.close)
        result = server.call("annotate", {"mode": "write", "action": "update"})
        self.assertEqual(result["changes"], 1)
        self.assertFalse(active.exists())
        written = authored_files(self.dir)
        self.assertEqual({name for name, data in written.items() if self.fixture[name] != data}, {sheet})
        part = next(p for d in read_design(self.path)["documents"] for p in d["items"] if p["id"] == "s-R1")
        self.assertEqual((part["value"], part["ref"]), ("edited in editor", "R1"))
        self.assert_backup(result, dict(self.fixture, **{sheet: desired}), result["source_sha256"])
        # The editor's next save against its previous sheet fails the native compare-and-swap.
        row = {"path": sheet, "expected": digest, "data": base64.b64encode(desired).decode("ascii")}
        with self.assertRaises(FolderError) as conflict:
            server.folder_files.commit(project_id, [row], {sheet: digest})
        self.assertEqual(conflict.exception.code, "stale_source")
        self.assertEqual(authored_files(self.dir), written)

    def test_cli_runs_one_tool_for_ci(self):
        args = json.dumps({"zip": True, "date": "2026-01-01T00:00:00Z", "output_dir": "ci"})
        result = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "generate_fabrication", "--args", args],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        first = json.loads(result.stdout)["zip"]
        again = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "generate_fabrication", "--args", args],
                               capture_output=True, text=True, timeout=60)
        self.assertEqual(json.loads(again.stdout)["zip"]["sha256"], first["sha256"])  # Reproducible with a fixed date.
        (self.dir / "args.json").write_text(json.dumps({"rules": ["width"]}))
        drc = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_drc", "--args", "@" + str(self.dir / "args.json")],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(json.loads(drc.stdout)["total"], 1)
        self.assertEqual(drc.stderr, "")
        traced = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--performance", "--cli",
                                 "run_drc", "--args", "@" + str(self.dir / "args.json")],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(traced.returncode, drc.returncode)
        self.assertEqual(json.loads(traced.stdout)["total"], json.loads(drc.stdout)["total"])
        snapshot = json.loads(traced.stderr)
        self.assertEqual(snapshot["version"], 1)
        self.assertFalse(snapshot["recording"])
        self.assertEqual(next(row["counts"]["completed"] for row in snapshot["rows"]
                              if (row["component"], row["operation"]) == ("automation", "request")), "1-to-4")
        exact_result = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--performance-exact",
                                       "--cli", "run_drc", "--args", "@" + str(self.dir / "args.json")],
                                      capture_output=True, text=True, timeout=60)
        self.assertEqual(exact_result.returncode, drc.returncode)
        self.assertEqual(json.loads(exact_result.stdout)["total"], json.loads(drc.stdout)["total"])
        exact = json.loads(exact_result.stderr)
        exact_row = next(row for row in exact["rows"] if (row["component"], row["operation"]) == ("automation", "request"))
        self.assertEqual(exact["version"], snapshot["version"])
        self.assertFalse(exact["recording"])
        self.assertEqual(exact_row["counts"]["completed"], 1)
        self.assertIsInstance(exact_row["runP95"], (int, float))
        self.assertNotIn("run_drc", exact_result.stderr)
        self.assertNotIn(str(self.path), exact_result.stderr)
        bad = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_drc", "--args", '{"limit": 999}'],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual((bad.returncode, bad.stdout), (1, ""))
        self.assertIn("out of range", bad.stderr)
        listing = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "list"], capture_output=True, text=True, timeout=60)
        self.assertIn("generate_fabrication\t", listing.stdout)

    def test_update_pcb_requires_component_review(self):
        def part(item_id, ref, x):
            return {"id": item_id, "kind": "part", "def": "std-r", "ref": ref, "value": "10k",
                    "link": "copied-link", "x": x, "y": 10, "angle": 0, "pinNets": {"1": "A", "2": "B"}}
        for doc in self.design["documents"]:
            doc["items"] = [part("symbol", "R12", 20)] if doc["kind"] == "schematic" else [part("first", "R1", 3), part("second", "R2", 5)]
        write_design(self.path, self.design)
        self.start("--allow-write")
        dry = self.tool("update_pcb", {"dry_run": True})
        self.assertFalse(dry["valid"])
        review = dry["untrusted_design_text"]["component_review"]
        row, = review["sources"]
        targets = {t["target"]: t for t in review["targets"]}
        decisions = [{"source": row["source"], "target": "second", "stamp": row["stamp"], "targetStamp": targets["second"]["stamp"]}]
        partial = self.tool("update_pcb", {"dry_run": True, "match_decisions": decisions})
        self.assertFalse(partial["valid"])
        # A held update ends a pipeline: no later step checks the board the update was meant to change, and nothing is
        # changed. Its result is the direct call's. Alone, or as a dry run, it is an ordinary step.
        before = authored_files(self.dir)
        edit = {"tool": "run_script", "args": {"code": "await api.transaction('Grid', tx => tx.setDocument(args, {grid: .375}));", "args": self.pcb}}
        held = self.tool("pipeline", {"steps": [edit, {"tool": "update_pcb", "args": {}}, {"tool": "run_drc", "args": {}}], "mode": "write"})
        self.assertEqual((held["executed"], held["changes"], held["verification"], [s["tool"] for s in held["steps"]]),
                         (False, 0, {"ran": [], "passed": None}, ["run_script", "update_pcb"]))
        self.assertEqual({k: held["failed_step"][k] for k in ("step", "tool", "skipped")}, {"step": 2, "tool": "update_pcb", "skipped": 1})
        self.assertIn("not applied in full", held["failed_step"]["reason"])
        self.assertIn("Review component matches", held["steps"][1]["result"]["error"])
        # The failed step need not have steps after it: an earlier edit is abandoned with it.
        ends = self.tool("pipeline", {"steps": [edit, {"tool": "update_pcb", "args": {}}], "mode": "write"})
        self.assertEqual((ends["executed"], ends["changes"], ends["failed_step"]["skipped"], authored_files(self.dir)), (False, 0, 0, before))
        self.assertEqual((held["steps"][1]["result"]["valid"], authored_files(self.dir)), (False, before))
        last = self.tool("pipeline", {"steps": [{"tool": "update_pcb", "args": {}}]})
        self.assertEqual((last["executed"], last["failed_step"]["skipped"], last["steps"][0]["result"]["valid"]), (True, 0, False))
        read = self.tool("pipeline", {"steps": [{"tool": "update_pcb", "args": {"dry_run": True}}, {"tool": "run_drc", "args": {}}]})
        self.assertEqual((read["steps"][0]["result"]["valid"], read["verification"]["ran"], "failed_step" in read), (False, ["run_drc"], False))
        threw = self.tool("pipeline", {"steps": [{"tool": "run_script", "args": {"code": "console.log('a'); return api.parts.none()"}}, {"tool": "run_drc", "args": {}}]})
        self.assertEqual((threw["executed"], threw["failed_step"]["tool"], threw["steps"][0]["result"]["log"], len(threw["steps"])), (False, "run_script", ["a"], 1))
        self.assertIn("none", threw["steps"][0]["result"]["error"])
        decisions.append({"target": "first", "stamp": targets["first"]["stamp"], "action": "keep"})
        done = self.tool("update_pcb", {"mode": "write", "match_decisions": decisions})
        self.assertTrue(done["valid"])
        saved = read_design(self.path)
        board = next(d for d in saved["documents"] if d["kind"] == "pcb")
        self.assertEqual([(p["id"], p["ref"], p["x"]) for p in board["items"]], [("first", "R1", 3), ("second", "R12", 5)])

    def test_second_board_implements_its_own_sheet(self):
        """Closed beta 0.8.5 (second report), item 3: a second board updated from its own sheet stores that scope, and
        ERC, check and read_netlist compare it with that sheet only (Waffle.boardScope)."""
        self.start("--allow-write")
        sheet = next(d["id"] for d in self.design["documents"] if d["kind"] == "schematic")
        add = lambda kind, name: self.tool("run_command", {"command": "add_document", "mode": "write", "args": {"kind": kind, "name": name}})["document_id"]
        cart, board2 = add("schematic", "Cartridge"), add("pcb", "Cartridge board")
        for k, part in enumerate(["std-r", "std-c", "std-tp"]):
            self.tool("place_part", {"sheet": cart, "def": part, "x": 30.48 + 15.24 * k, "y": 30.48, "mode": "write"})
        self.tool("annotate", {"mode": "write"}, timeout=30)
        self.assertEqual(self.tool("update_pcb", {"document_id": board2, "scope": cart, "dry_run": True}, timeout=30)["scope"], [cart])
        self.assertNotIn("scope", next(d for d in read_design(self.path)["documents"] if d["id"] == board2).get("sync") or {}, "a dry run stores nothing")
        done = self.tool("update_pcb", {"document_id": board2, "scope": "Cartridge", "mode": "write"}, timeout=30)
        self.assertEqual(done["scope"], [cart])
        self.assertEqual(next(d for d in read_design(self.path)["documents"] if d["id"] == board2)["sync"]["scope"], [cart], "the write stored its scope")
        erc = self.tool("run_erc", {"limit": 500}, timeout=60)
        mismatches = [m for group in erc["classes"].values() for m in group["items"] if m["check"] == "boardMismatch"]
        self.assertEqual((mismatches, erc["by_check"].get("boardMismatch", 0)), ([], 0), "each board is compared with the sheets it implements")
        checked = self.tool("check", {"checks": ["schematic.boardMismatch"], "limit": 500}, timeout=60)
        self.assertEqual(checked["total"], 0)
        netlist = self.tool("read_netlist", {"document_id": board2}, timeout=30)
        self.assertEqual((netlist["scope"], netlist["counts"]["parts"]), ([cart], 3))
        self.assertEqual(netlist["sheets"], [cart])
        # The main board has no stored scope: it implements every sheet no other board's stored scope claims.
        main = self.tool("read_netlist", {"document_id": self.pcb}, timeout=30)
        self.assertEqual((main["scope"], main["sheets"], main["counts"]["parts"]), ("*", [sheet], 7), "a board without a stored scope leaves out claimed sheets")
        unscoped = self.tool("update_pcb", {"document_id": self.pcb, "dry_run": True}, timeout=30)
        self.assertEqual((unscoped["scope"], unscoped["changes"]), ("*", 0), "the main board does not ask for the Cartridge parts")
        self.assertEqual(self.tool("check", {"checks": ["cross.sync"], "limit": 500}, timeout=60)["total"], 0)
        self.assertEqual(self.tool("update_pcb", {"document_id": board2, "dry_run": True}, timeout=30)["scope"], [cart], "the default is the stored scope")
        # A sheet stores the scope; * on a write removes it again, and the board goes back to the unclaimed sheets.
        self.tool("update_pcb", {"document_id": self.pcb, "scope": sheet, "mode": "write"}, timeout=30)
        self.assertEqual(next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb)["sync"]["scope"], [sheet])
        self.tool("update_pcb", {"document_id": self.pcb, "scope": "*", "only": [], "mode": "write"}, timeout=30)
        self.assertNotIn("scope", next(d for d in read_design(self.path)["documents"] if d["id"] == self.pcb).get("sync") or {})
        self.assertEqual(self.tool("read_netlist", {"document_id": self.pcb}, timeout=30)["counts"]["parts"], 7)
        # A list of sheets: each entry is resolved like a document argument, and the result states the stored scope.
        refused = self.tool("update_pcb", {"document_id": board2, "scope": [cart, "no-such-sheet"], "dry_run": True}, error=True, timeout=30)
        self.assertIn("scope[1]", refused); self.assertIn("no-such-sheet", refused)
        both = self.tool("update_pcb", {"document_id": board2, "scope": ["Cartridge", sheet], "dry_run": True}, timeout=30)
        self.assertEqual((both["scope"], both["stored_scope"]), ([cart, sheet], [cart]), "a dry run compares the list and stores nothing")
        both = self.tool("update_pcb", {"document_id": board2, "scope": [cart, sheet], "only": [], "mode": "write"}, timeout=30)
        self.assertEqual(both["stored_scope"], [cart, sheet])
        self.assertEqual(next(d for d in read_design(self.path)["documents"] if d["id"] == board2)["sync"]["scope"], [cart, sheet])
        # Neither board keeps a scope: the two populated boards share every sheet, so neither expects the other's parts.
        cleared = self.tool("update_pcb", {"document_id": board2, "scope": "*", "only": [], "mode": "write"}, timeout=30)
        self.assertEqual(cleared["stored_scope"], "*")
        erc = self.tool("run_erc", {"limit": 500}, timeout=60)
        self.assertEqual(erc["by_check"].get("boardMismatch", 0), 0, "boards without a stored scope share the sheets")
        self.assertEqual(self.tool("check", {"checks": ["cross.sync"], "limit": 500}, timeout=60)["total"], 0)
        for board in (self.pcb, board2):
            self.assertEqual(self.tool("update_pcb", {"document_id": board, "dry_run": True}, timeout=30)["changes"], 0, board)

    def test_design_authoring_tools(self):
        self.start()
        board = self.pcb
        bad = [("place_part", {"def": "std-r", "x": 0}), ("place_part", {"def": "std-r", "x": 0, "y": 0, "rotation": 45}),
               ("add_wire", {"points": [[0, 0]]}), ("add_wire", {}), ("set_board_outline", {"rect": [0, 0, 1]}),
               ("set_board_outline", {"rect": [0, 0, 10, 10], "points": [[0, 0], [1, 0], [1, 1]]}), ("update_pcb", {"direction": "up"}),
               ("delete_items", {}), ("move_component", {"component": "NOPE", "x": 1, "y": 1, "document_id": board}), ("place_part", {"def": "nope", "x": 0, "y": 0})]
        for name, args in bad:
            self.tool(name, args, error=True)
        self.assertEqual(self.proposals(), [])
        steps = [{"tool": "place_part", "args": {"def": "std-r", "x": 60, "y": 60, "designator": "R50"}},
                 {"tool": "place_part", "args": {"def": "std-c", "x": 80, "y": 60, "designator": "C50"}},
                 {"tool": "add_wire", "args": {"from": {"designator": "R50", "pin": 2}, "to": {"designator": "C50", "pin": "1"}}},
                 {"tool": "add_net_label", "args": {"text": "TAP", "at": {"designator": "R50", "pin": "2"}, "net_class": "Analog"}},
                 {"tool": "add_power_port", "args": {"net": "GND", "at": {"designator": "C50", "pin": "2"}}},
                 {"tool": "update_pcb", "args": {"dry_run": True}},
                 {"tool": "update_pcb", "args": {"document_id": board}}]
        out = self.tool("pipeline", {"steps": steps}, timeout=30)
        placed = out["steps"][0]["result"]
        self.assertEqual(placed["untrusted_design_text"]["ref"], "R50")
        self.assertEqual(len(placed["pins"]), 2)
        dry, eco = out["steps"][5]["result"], out["steps"][6]["result"]
        self.assertTrue(dry["dry_run"])
        self.assertEqual(dry["groups"]["Add Components"]["total"], 2)
        self.assertEqual(eco["failed"], 0)
        self.assertEqual(eco["groups"]["Add Components"]["done"], 2)
        # Net class directives act on the board live (signals.js); update_pcb copies no classes.
        self.assertNotIn("Net Classes", eco["groups"])
        proposal = json.loads(Path(out["proposal_file"]).read_text())
        added = [o["value"] for o in proposal["ops"] if o["op"] == "add" and o["target"] == "item" and o["document"] == board]
        self.assertEqual(sorted(i["ref"] for i in added if i["kind"] == "part"), ["C50", "R50"])
        self.assertEqual(revision(self.path), self.digest)
        # With --allow-write they still propose by default. Explicit writes save scoped backups.
        self.stop_server()
        self.start("--allow-write")
        proposed = self.tool("place_part", {"def": "std-r", "x": 60, "y": 60, "designator": "R60"})
        self.assertTrue(proposed["proposal_file"])
        self.assertEqual(revision(self.path), self.digest)
        placed = self.tool("place_part", {"def": "std-r", "x": 60, "y": 60, "designator": "R60", "mode": "write"})
        saved = read_design(self.path)
        self.assertTrue(any(i["id"] == placed["id"] for d in saved["documents"] for i in d["items"]))
        self.assertEqual(placed["file_revision"], revision(self.path))
        self.assert_backup(placed, self.fixture, self.digest)
        original_backups = self.backups()
        self.assertEqual(len(original_backups), 1)
        outline = self.tool("set_board_outline", {"rect": [0, 0, 50, 40], "mode": "write"})
        self.assertEqual(outline["width"], 50)
        self.assertIn("is not a change ID", self.tool("update_pcb", {"only": ["bogus"], "dry_run": True}, error=True))
        eco = self.tool("update_pcb", {"only": ["addComponent", "padNet", "addNet", "link"], "mode": "write"})
        self.assertEqual(eco["failed"], 0)
        moved = self.tool("move_component", {"component": "R60", "x": 10, "y": 10, "mode": "write"})
        self.assertEqual(moved["at"], [10, 10])
        self.assertIn("designators and document_id, designators and all_documents true", self.tool("delete_items", {"designators": ["R60"], "mode": "write"}, error=True))
        removed = self.tool("delete_items", {"designators": ["R60"], "all_documents": True, "mode": "write"})
        self.assertEqual(len(removed["removed"]), 2)
        self.assertIn("Not found", self.tool("delete_items", {"designators": ["R60"], "all_documents": True, "mode": "write"}, error=True))
        self.assertEqual(len(self.backups()), 5)
        self.assertEqual(self.backups(), {Path(result["backup"]).resolve() for result in (placed, outline, eco, moved, removed)})
        self.assert_backup(placed, self.fixture, self.digest)

    def test_panelize(self):
        import zipfile
        self.start()
        plan = self.tool("panelize", {"rows": 2, "cols": 3, "date": "2026-01-02T03:04:05Z", "generate": True, "output_dir": "panel"})
        self.assertEqual(plan["boards"], 6)
        self.assertGreater(plan["mouse_bites"], 0)
        self.assertTrue(plan["approximate"])
        self.assertEqual(self.proposals(), [])
        with zipfile.ZipFile(plan["zip"]["path"]) as archive:
            names = archive.namelist()
        self.assertTrue(any(n.endswith("-NonPlated.TXT") for n in names), names)
        self.assertTrue(any(n.endswith(".GTL") for n in names), names)
        self.assertTrue(any(n.endswith("-Panel.txt") for n in names), names)
        # The fixture board has chamfered corners: V-score is reported and refused (review H2).
        vs = self.tool("panelize", {"rows": 2, "cols": 2, "separation": "vscore"})
        self.assertGreater(vs["vscore_lines"], 0)
        self.assertIn("vscore-shape", [i["code"] for i in vs["check"]])
        self.assertIn("not rectangular", self.tool("panelize", {"rows": 2, "cols": 2, "separation": "vscore", "generate": True, "output_dir": "vpanel"}, error=True))
        # One scored row gap beside routed column gaps.
        mixed = self.tool("panelize", {"rows": 2, "cols": 2, "cuts": {"y:0": "vscore"}})
        self.assertEqual(mixed["panel"]["cuts"], {"y:0": "vscore"})
        self.assertEqual(mixed["vscore_lines"], 1)
        self.assertIn("borders the V-score gap between rows 1 and 2", " ".join(i["message"] for i in mixed["check"]))
        self.assertIn("not a gap", self.tool("panelize", {"rows": 2, "cols": 2, "cuts": {"x:1": "vscore"}}, error=True))
        self.assertIn("cell", self.tool("panelize", {"rows": 2, "cols": 2, "cells": {"2,0": {"skip": True}}}, error=True))
        # One board flipped over: the others and the frame stay, and the parts of that one are on the bottom.
        flipped = self.tool("panelize", {"rows": 1, "cols": 2, "cells": {"0,1": {"mirror": True}}, "generate": True, "output_dir": "flipped"})
        self.assertEqual([i.get("mirror", False) for i in flipped["instances"]], [False, True])
        self.assertEqual(flipped["panel"]["cells"], {"0,1": {"mirror": True}})
        with zipfile.ZipFile(flipped["zip"]["path"]) as archive:
            self.assertIn("flipped (bottom side up)", archive.read(next(n for n in archive.namelist() if n.endswith("-Panel.txt"))).decode())
        proposed = self.tool("panelize", {"rows": 2, "cols": 2, "mode": "proposal"})
        self.assertEqual(len(self.proposals()), 1)
        self.assertTrue(proposed["panel_id"])

    def test_drawings(self):
        import re
        import zlib
        self.start("--allow-write")
        T = 60
        self.assertIn("no drawing", self.tool("export_drawing", {}, error=True, timeout=T))
        # plan: a full drawing (fabrication + assembly sheets), nothing written.
        plan = self.tool("edit_drawing", {"create": {"name": "Fab drawing", "preset": "full", "size": "A3"}, "date": "2026-11-19T00:00:00Z"}, timeout=T)
        self.assertTrue(plan["created"])
        self.assertEqual(len(plan["sheets"]), 2)
        types = [v["type"] for s in plan["sheets"] for v in s["views"]]
        for t in ("board", "drill-table", "layer-stack", "notes", "revisions", "assembly", "bom"):
            self.assertIn(t, types)
        dims = plan["sheets"][0]["dimensions"]
        self.assertEqual([d["type"] for d in dims][:2], ["linear", "linear"])
        self.assertTrue(all(d["resolved"] for d in dims))
        self.assertEqual(plan["problems"], [])
        self.assertEqual(plan["untrusted_design_text"]["name"], "Fab drawing")
        self.assertEqual(self.proposals(), [])
        err = self.tool("edit_drawing", {"create": {"name": "Bad"}, "ops": [{"op": "add_view", "type": "linear"}]}, error=True, timeout=T)
        self.assertIn("Unknown view type", err)
        # A proposal adds the drawing for review in the editor.
        proposed = self.tool("edit_drawing", {"create": {"name": "Fab drawing", "preset": "fabrication"}, "mode": "proposal", "date": "2026-11-19T00:00:00Z"}, timeout=T)
        self.assertGreater(proposed["changes"], 0)
        self.assertEqual(len(self.proposals()), 1)
        # Write it, then edit it by ID: a note, its callout and an ordinate dimension resolve live.
        made = self.tool("edit_drawing", {"create": {"name": "Fab drawing", "preset": "fabrication"}, "mode": "write", "date": "2026-11-19T00:00:00Z"}, timeout=T)
        view = next(v["id"] for v in made["sheets"][0]["views"] if v["type"] == "board")
        edited = self.tool("edit_drawing", {"drawing_id": made["drawing_id"], "mode": "write", "ops": [
            {"op": "add_note", "text": "Gold fingers: 30° bevel."},
            {"op": "add_callout", "note": 5, "view": view, "at": "corner:bl", "x": 20, "y": 200},
            {"op": "add_dimension", "view": view, "type": "ordinate", "a": "corner:bl", "points": ["corner:br", "corner:tr"], "axis": "x"},
            {"op": "set_parameters", "parameters": {"DocumentNumber": "FAB-001", "DrawnBy": "AI"}}]}, timeout=T)
        self.assertEqual(edited["notes"], 5)
        ordinate = edited["sheets"][0]["dimensions"][-1]
        self.assertEqual(ordinate["type"], "ordinate")
        self.assertEqual(ordinate["value"][0], 0)
        self.assertGreater(ordinate["value"][1], 0)
        # Export: one A3 page, vector content, embedded Unicode font with ToUnicode, deterministic.
        pdf = self.tool("export_drawing", {"date": "2026-11-19T00:00:00Z"}, timeout=T)
        self.assertTrue(pdf["fonts_embedded"])
        self.assertEqual([(p["width_mm"], p["height_mm"]) for p in pdf["pages"]], [(420.0, 297.0)])
        self.assertGreater(pdf["pages"][0]["paths"], 40, pdf["pages"])
        self.assertGreater(pdf["pages"][0]["text"], 40)
        data = Path(pdf["path"]).read_bytes()
        self.assertTrue(data.startswith(b"%PDF-1.4") and data.endswith(b"%%EOF\n"))
        self.assertIn(b"/Subtype /Type0", data)
        self.assertIn(b"/FontFile2", data)
        self.assertIn(b"/ToUnicode", data)
        self.assertNotIn(b"/BaseFont /Helvetica", data)
        self.assertIn(b"/MediaBox [0 0 1190.55 841.89]", data)
        streams = [zlib.decompress(m.group(1)) for m in re.finditer(rb"stream\n(.*?)\nendstream", data, re.S) if m.group(1)[:1] == b"x"]
        page = next(x for x in streams if b" Tf " in x and b" Tm " in x)
        self.assertGreater(len(re.findall(rb" l\n", page)), 100, "vector line work")
        self.assertIn(b"/U 1 Tf", page)
        self.assertEqual(pdf["sha256"], self.tool("export_drawing", {"date": "2026-11-19T00:00:00Z"}, timeout=T)["sha256"])
        tiled = self.tool("export_drawing", {"paper": "A4", "date": "2026-11-19T00:00:00Z", "output_dir": "tiles"}, timeout=T)
        self.assertGreater(len(tiled["pages"]), 1)
        self.assertTrue(all(p["tile"] for p in tiled["pages"]))
        # Smart PDF includes the drawing's sheets too.
        smart = self.tool("export_pdf", {"layer_sets": ["top"], "date": "2026-11-19T00:00:00Z"}, timeout=T)
        self.assertIn("drawing", [p["kind"] for p in smart["pages"]])

    def test_fab_presets(self):
        """fab-presets: list_fab_presets, apply_fab_preset (plan, proposal by default, idempotent), dfm_check."""
        self.start()
        presets = self.tool("list_fab_presets")["presets"]
        ids = [p["id"] for p in presets]
        for pid in ("jlcpcb-2l", "jlcpcb-4l", "jlcpcb-6l"):
            self.assertIn(pid, ids)
        self.assertTrue(all(p["retrieved"] and p["hash"] for p in presets))
        full = self.tool("list_fab_presets", {"id": "jlcpcb-4l"})["presets"][0]
        self.assertEqual(full["limits"]["track"], 0.0889)
        self.assertTrue(full["unverified"])
        before = revision(self.path)
        plan = self.tool("apply_fab_preset", {"preset": "jlcpcb-4l", "mode": "plan"})
        self.assertFalse(plan["noop"])
        self.assertTrue(plan["stackup"]["changes"])
        prop = self.tool("apply_fab_preset", {"preset": "jlcpcb-2l"})
        self.assertTrue(prop["proposal_file"], prop)
        self.assertEqual(revision(self.path), before, "a proposal leaves the saved project alone")
        flex = self.tool("apply_fab_preset", {"preset": "jlcpcb-2l-fpc", "mode": "plan"})
        self.assertIn("the board becomes flexible", flex["summary"])
        dfm = self.tool("dfm_check", {"preset": "jlcpcb-2l"})
        self.assertEqual(dfm["preset"], "jlcpcb-2l")
        self.assertIn("issues", dfm)
        self.assertEqual(self.tool("dfm_check", {"preset": "jlcpcb-2l", "checks": ["minHole"]})["errors"], 0)

    def test_check_reads_mask_openings_as_dfm_check_does(self):
        """Both read them as the board's own output job set plots them, not as the export's defaults."""
        board = next(d for d in self.design["documents"] if d["kind"] == "pcb")
        (x0, y0), *_ = board["outline"]
        for i, net in enumerate(("MASKA", "MASKB")):
            board["items"].append({"id": f"maskvia{i}", "kind": "via", "x": x0 + 3 + i * .65, "y": y0 + 3, "diameter": .6, "drill": .3,
                                   "layer": "Multi", "net": net, "maskExpansion": 0})
        self.design["outputJobs"] = [{"name": "Opened", "outputs": [{"kind": "gerber", "options": {"tentVias": False}}]}]
        write_design(self.path, self.design)
        self.start()
        ours = {"maskvia0", "maskvia1"}
        alone = [i for i in self.tool("dfm_check", {"preset": "jlcpcb-2l", "checks": ["maskWeb"]})["issues"] if i["id"] in ours]
        found = self.tool("check", {"checks": ["layout.fab.maskWeb"], "limit": 500})["items"]
        self.assertTrue(alone)
        self.assertEqual(len([v for v in found if set(v["objects"]) == ours]), len(alone))

    def test_pours_on_a_board_without_pours(self):
        """A board without pours repours, repours stale pours and lists to empty lists, alone and after a fab preset in a pipeline."""
        board = next(d for d in self.design["documents"] if d["kind"] == "pcb")
        board["items"] = [i for i in board["items"] if i["kind"] != "polygon"]
        write_design(self.path, self.design)
        self.start()
        for action in ("repour", "repour_stale", "list"):
            out = self.tool("pour_polygons", {"action": action}, timeout=20)
            self.assertEqual((out["polygons"], out["pours"], out.get("regions", 0), out.get("poured", [])), (0, [], 0, []), action)
        self.assertIn("No polygon has the ID", self.tool("pour_polygons", {"polygon_ids": ["missing"]}, error=True))
        self.assertIn("polygon_ids", self.tool("pour_polygons", {"settings": {"neck_width": 0.3}}, error=True))
        piped = self.tool("pipeline", {"steps": [{"tool": "apply_fab_preset", "args": {"preset": "jlcpcb-2l"}}, {"tool": "pour_polygons"}]}, timeout=60)
        self.assertEqual(piped["steps"][1]["result"]["regions"], 0)
        self.assertEqual(json.loads(Path(piped["proposal_file"]).read_text())["summary"]["edits"], ["apply_fab_preset", "pour_copper"])

    def test_list_insights(self):
        """Design Insights: read-only advice with keys, checks, severities and locations; never a write."""
        self.start()
        before = revision(self.path)
        out = self.tool("list_insights")
        self.assertIn("items", out)
        self.assertIn("checks", out)
        self.assertTrue({"neck", "returnPlane", "netTypo"} <= {c["id"] for c in out["checks"]})
        for x in out["items"]:
            self.assertTrue(x["key"].startswith(x["check"] + ":"))
            self.assertIn(x["severity"], ("tip", "advice"))
            self.assertEqual(len(x["at"]), 2)
        self.assertRegex(out["note"], "never violations")
        one = self.tool("list_insights", {"check": "neck", "limit": 5})
        self.assertTrue(all(x["check"] == "neck" for x in one["items"]))
        self.assertEqual(revision(self.path), before, "read-only")

    def test_release_revision_overrides_reach_package_preflight(self):
        self.start()
        args = {"job": "JLCPCB order", "overrides": [{"check": c, "reason": "Prototype"} for c in ("drc", "erc")]}
        command = {"command": "release_revision", "mode": "plan", "args": args}
        self.assertIn("Manufacturability (DFM)", self.tool("run_command", command, error=True, timeout=120))
        blocked = self.tool("release", dict(args, mode="plan"), timeout=120)
        self.assertEqual(blocked["blocking"], ["dfm"])

        args["overrides"].extend([{"check": "dfm", "reason": "Reviewed for prototype"},
                                  {"check": "placeholders", "reason": "Prototype only"}])
        review = self.tool("run_command", command, timeout=120)["untrusted_design_text"]
        suggested = review["outputs"]["args"]
        self.assertEqual(suggested["overrides"], args["overrides"])
        plan = self.tool("release", dict(suggested, mode="plan"), timeout=120)
        self.assertTrue(plan["ready"])
        checks = {c["id"]: c["status"] for c in review["checks"]}
        self.assertEqual(checks["dfm"], "fail")
        self.assertEqual(checks, {c["id"]: c["status"] for c in plan["checks"] if c["id"] != "git"})

        # Every preflight gate must be addressable in the published schema for that caller.
        tools = self.request("tools/list", {})["result"]["tools"]
        package = next(t["inputSchema"] for t in tools if t["name"] == "release")
        revision = self.tool("list_commands", {"command": "release_revision"})["commands"][0]["schema"]
        for schema, result in ((package, plan), (revision, review)):
            check = schema["properties"]["overrides"]["items"]["properties"]["check"]
            self.assertCountEqual(check["enum"], [c["id"] for c in result["checks"]] + ["assembly"])  # (a gate of products only)

        for gate, reason, field in (("unknown", "Reviewed", "check"), ("dfm", "no", "reason"), ("dfm", "   ", "reason")):
            invalid = dict(args, overrides=[{"check": gate, "reason": reason}])
            self.assertIn("overrides[0]." + field, self.tool("run_command", dict(command, args=invalid), error=True))
            self.assertIn("overrides[0]." + field, self.tool("release", invalid, error=True))
        args["overrides"].insert(0, {"check": "git", "reason": "Local prototype"})
        self.assertIn("overrides[0].check", self.tool("run_command", command, error=True))
        self.assertTrue(self.tool("release", dict(args, mode="plan"), timeout=120)["ready"])
        self.assertEqual(authored_files(self.dir), self.fixture)
        self.assertEqual(self.tool("list_releases")["on_disk"], [])

    def test_release_packages(self):
        """output-jobs-v2: release is a plan by default and writes only with mode write + --allow-write."""
        self.start()
        plan = self.tool("release", {"job": "JLCPCB order", "date": "2026-11-19T12:00:00Z"})
        self.assertFalse(plan["written"])
        self.assertEqual([c["id"] for c in plan["checks"]], ["drc", "erc", "bom", "variants", "placeholders", "git", "dfm", "outputs"])  # fab-presets: DFM for the JLCPCB bundle
        self.assertEqual(plan["packages"][0]["name"], "Sensor interface-1-2026-11-19/")
        self.assertEqual(plan["board"], self.pcb)
        self.assertIsNone(plan["panel"])
        self.assertIsNone(plan["packages"][0]["variantId"])
        self.assertFalse((self.dir / "Sensor-outputs" / "releases").exists(), "a plan writes nothing")
        self.assertIn("allow-write", self.tool("release", {"job": "JLCPCB order", "mode": "write"}, error=True))
        self.assertEqual(self.tool("list_releases")["on_disk"], [])

    def test_kicad_exports_preserve_placed_board_text(self):
        board = next(d for d in self.design["documents"] if d["id"] == self.pcb)
        parts = {item["ref"]: item for item in board["items"] if item["kind"] == "part"}
        parts["R1"]["boardLabels"] = [
            {"at": [1.25, 2], "angle": 0, "field": "ref", "layer": "Bottom silk",
             "size": 1, "width": 0.2, "mirrored": True,
             "sourceTextBox": {"mode": "ink", "text": "R1", "size": 1, "width": 2.5, "height": 1.1,
                               "font": "stroke", "strokeWidth": 0.2, "strokeFont": "default"}}]
        parts["R2"]["designator"] = {"x": 1, "y": 2, "height": 1, "angle": 0}
        write_design(self.path, self.design)

        self.start("--allow-write")
        direct = self.tool("export_kicad", {"document_id": self.pcb})
        data = next(Path(f["path"]).read_bytes() for f in direct["files"] if f["path"].endswith(".kicad_pcb"))
        self.assertRegex(data, rb'\(fp_line \(start [^\n]+ \(layer "B\.SilkS"\)')
        for ref in (b"R1", b"R2"):
            self.assertRegex(data, rb'\(fp_text reference "' + ref + rb'"[^\n]* hide ')
        release = self.tool("release", {"definition": {"name": "KiCad", "outputs": [{"kind": "kicad", "options": {"sheets": False}}]},
                                       "package": "folder", "date": "2026-11-19T12:00:00Z", "mode": "write",
                                       "overrides": [{"check": c, "reason": "test fixture"} for c in ("drc", "erc", "bom", "git")]})
        packaged = next(Path(f["path"]).read_bytes() for f in release["files"] if f["path"].endswith(".kicad_pcb"))
        self.assertEqual(packaged, data)

    def test_release_write(self):
        self.start("--allow-write")
        before = revision(self.path)
        args = {"job": "Generic fab + assembly", "package": "folder", "date": "2026-11-19T12:00:00Z", "mode": "write", "notes": "CI build",
                "overrides": [{"check": c, "reason": "accepted for the test board"} for c in ("drc", "erc", "bom", "git", "outputs")]}
        out = self.tool("release", args, timeout=240)
        self.assertTrue(out["written"])
        root = self.dir.resolve() / "Sensor-outputs" / "releases" / "Sensor interface-1-2026-11-19"
        manifest = json.loads((root / "release.json").read_text())
        self.assertEqual(manifest["format"], "atrium-release")
        self.assertEqual(manifest["notes"], "CI build")
        self.assertTrue(all(o["reason"] for o in manifest["overrides"]))
        for f in manifest["files"]:
            data = (root / f["path"]).read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), f["sha256"], f["path"])
        self.assertIn("# Sensor interface-1-2026-11-19", (root / "RELEASE.md").read_text())
        listed = self.tool("list_releases")
        self.assertEqual([r["name"] for r in listed["on_disk"]], ["Sensor interface-1-2026-11-19"])
        for source in (manifest, out["record"], listed["on_disk"][0]):
            self.assertEqual(source["board"], self.pcb)
            self.assertIsNone(source["panel"])
        self.assertIsNone(listed["on_disk"][0]["variantId"])
        self.assertEqual(revision(self.path), before, "a release never edits the project")

    def test_output_job_sets(self):
        self.start("--allow-write")
        listed = self.tool("run_output_job", {"list": True})
        self.assertEqual([p["name"] for p in listed["presets"]], ["JLCPCB order", "PCBWay order", "Generic fab + assembly", "Release (placeholders resolved)", "Documentation only", "Everything", "ODB++ fabrication"])
        self.assertEqual([p["name"] for p in listed["legacy_presets"]], ["Full release", "Review pack"])
        self.assertIn("ipc2581", listed["kinds"])
        job = {"name": "CI", "folder": "{board}-{rev}", "outputs": [{"kind": "gerber", "options": {"pack": "{board}-Gerber.zip"}},
               {"kind": "ipc2581"}, {"kind": "drc", "options": {"failOver": 0}}, {"kind": "readme"}]}
        run = self.tool("run_output_job", {"definition": job, "revision": "C", "date": "2026-01-02T03:04:05Z", "output_dir": "jobs"})
        self.assertFalse(run["ok"])  # The sample board has a DRC violation; the gate fails the run.
        # The fixture's GND pour was never poured: Gerber and IPC-2581 plot its fill (made for the outputs) and say so.
        self.assertEqual([o["status"] for o in run["report"]["outputs"]], ["warning", "warning", "failed", "ok"])
        self.assertTrue(all(any("never poured in the design were filled for these outputs: GND pour" in w for w in o["warnings"])
                            for o in run["report"]["outputs"][:2]), run["report"]["outputs"][:2])
        root = self.dir.resolve() / "Sensor-outputs" / "jobs"
        for f in run["files"]:
            data = Path(f["path"]).read_bytes()
            self.assertEqual((len(data), hashlib.sha256(data).hexdigest()), (f["bytes"], f["sha256"]))
            self.assertIn(root, Path(f["path"]).parents)
        folder = Path(run["files"][0]["path"]).parents[1]
        self.assertEqual(folder.name, "Sensor board-C")
        for line in (folder / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ", 1)
            self.assertEqual(hashlib.sha256((folder / name).read_bytes()).hexdigest(), digest)
        self.assertIn('<IPC-2581 revision="C"', (folder / "IPC-2581" / "Sensor board.ipc2581.xml").read_text())
        args = json.dumps({"job": "JLCPCB order", "date": "2026-01-02T03:04:05Z", "output_dir": "cli"})
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "run_output_job", "--args", args],
                             capture_output=True, text=True, timeout=120)
        self.assertEqual(cli.returncode, 0, cli.stderr)
        names = [f["name"] for f in json.loads(cli.stdout)["files"]]
        # Vendor layouts name fab files with the fab dialog's stem (project name slugified), not the board name.
        self.assertTrue(any(n.endswith("/CPL-Sensor-interface.csv") for n in names) and any(n.endswith("/Sensor-interface-Gerber.zip") for n in names), names)


    def test_drc_waivers_are_listed_and_marked(self):
        # A waiver made in the editor (drc-waivers.js) on the thin track's Width violation.
        sys.path.insert(0, str(ROOT / "mcp"))
        from board_runner import JavaScriptCore, load_jsc
        lib = load_jsc()
        if not lib:
            raise unittest.SkipTest("JavaScriptCore is required")
        js = JavaScriptCore(lib, ("drc-waivers",))
        try:
            script = ("(() => { const p = %s; const d = p.documents.find(x => x.kind === 'pcb');"
                      " WaffleDRCWaivers.add(d, {type: 'width', ruleName: 'Width', id: 'thin', title: 'Track (Top) GND'}, {note: 'checked with the fab'});"
                      " return JSON.stringify(p); })()") % json.dumps(self.design)
            write_design(self.path, json.loads(js.value_text(js.evaluate(script))))
            # A copy of the thin track, its Width violation waived too: the rule has no open finding and two waived ones.
            both = ("(() => { const p = %s; const d = p.documents.find(x => x.kind === 'pcb');"
                    " d.items.push({...d.items.find(i => i.id === 'thin'), id: 'thin2'});"
                    " for (const id of ['thin', 'thin2']) WaffleDRCWaivers.add(d, {type: 'width', ruleName: 'Width', id, title: 'Track (Top) GND'}, {});"
                    " return JSON.stringify(p); })()") % json.dumps(self.design)
            twice = json.loads(js.value_text(js.evaluate(both)))
        finally:
            js.close()
        self.start()
        listed = self.tool("drc_waivers", {})
        self.assertEqual((listed["total"], listed["current"]), (1, 1))
        self.assertEqual((listed["items"][0]["type"], listed["items"][0]["objects"]), ("width", ["thin"]))
        self.assertEqual(listed["untrusted_design_text"]["waivers"][0]["note"], "checked with the fab")
        drc = self.tool("run_drc", {"rules": ["width"]})
        thin = next(v for v in drc["items"] if v["id"] == "thin")
        self.assertTrue(thin["waived"])
        self.assertEqual(drc["waived"], 1)
        self.assertEqual(drc["total"], len(drc["items"]) - 1)
        self.assertEqual(drc["rules"], [{"id": "width-1", "name": "Width", "type": "width", "count": 0, "waived": 1}])
        # max_per_rule caps the listed rows, waived ones included; a capped rule's listed counts its open findings listed, as count does.
        write_design(self.path, twice)
        self.start()
        capped = self.tool("run_drc", {"rules": ["width"], "max_per_rule": 1})
        self.assertEqual(len(capped["items"]), 1)
        self.assertEqual(capped["rules"], [{"id": "width-1", "name": "Width", "type": "width", "count": 0, "waived": 2, "listed": 0, "capped": True}])

    def test_import_design_converts_altium_project(self):
        # Real Altium Designer project (tests/fixtures/altium/pidp11-io-expander, BSD-2-Clause; see its NOTICE).
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "altium" / "pidp11-io-expander"
        names = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]
        for name in names:
            (self.dir / name).write_bytes((fixtures / name).read_bytes())
        self.start()
        out = self.tool("import_design", {"paths": names, "name": "PiDP", "mode": "save-as"}, timeout=60)
        docs = {d["kind"]: d for d in out["documents"]}
        self.assertEqual((docs["schematic"]["parts"], docs["pcb"]["parts"], docs["pcb"]["tracks"], docs["pcb"]["vias"]), (23, 23, 194, 59))
        self.assertTrue(any("stored polygon fill" in n for n in out["notes"]))
        self.assertEqual(docs["pcb"]["pours"], 2)  # Altium pours import as editable polygon pours
        saved = read_design(Path(out["path"]))
        provenance, = retained_provenance(Path(out["path"]))
        self.assertEqual(sorted(row["values"]["sourceName"] for row in provenance["fields"]
                                if row["type"] == "document" and "sourceName" in row["values"]),
                         ["PiDP11IOExpander.PcbDoc", "PiDP11IOExpander.SchDoc"])
        # The board's 41 Altium rules stay source records unless source_rules is "use" (import-rules.js).
        board = next(d for d in saved["documents"] if d["kind"] == "pcb")
        self.assertNotIn("rules", board)
        self.assertEqual([(r["document_id"], r["count"], r["applied"]) for r in out["source_rules"]], [(docs["pcb"]["id"], 41, False)])
        used = self.tool("import_design", {"paths": names, "name": "PiDP", "source_rules": "use", "mode": "save-as"}, timeout=60)
        self.assertNotEqual(Path(used["path"]).parent, Path(out["path"]).parent)
        rules = used["source_rules"][0]
        # Altium's stored fill was poured under these rules: kept, not repoured (import-rules.js).
        self.assertTrue(rules["applied"] and 0 < rules["converted"] <= 41 and rules["kept_pours"] == 2 and rules["repoured_regions"] == 0, rules)
        book = read_design(Path(used["path"]))["rules"]
        self.assertEqual(book["version"], 3)
        self.assertTrue(any(r["type"] == "clearance" and abs(r["gap"] - 0.1524) < 1e-6 and r.get("origin", {}).get("kind") == "import" for r in book["list"]))
        self.assertIn("together with", self.tool("import_design", {"paths": names[:1]}, error=True))

    def test_translators_share_discovery_reports_and_output_permissions(self):
        self.start()
        root = SERVER.parents[1]
        expected = json.loads((root / "app" / "translators.json").read_text(encoding="utf-8"))
        catalog = self.tool("list_translators")
        self.assertEqual([(x["id"], x["import"], x["export"]) for x in catalog["translators"]],
                         [(x["id"], x["import"], x["export"]) for x in expected])
        exports = self.tool("list_translators", {"direction": "export"})["translators"]
        self.assertIn("odb", {x["id"] for x in exports})
        odb_out = self.tool("export_design", {"translator": "odb", "output_dir": "odb-default"})
        self.assertEqual((odb_out["report"]["translator"], odb_out["report"]["direction"]), ("odb", "export"))
        self.assertTrue(any(f["path"].endswith(".tgz") for f in odb_out["files"]))

        source = self.dir / "demo.kicad_pcb"
        source.write_bytes((root / "tests" / "fixtures" / "import" / source.name).read_bytes())
        imported = self.tool("import_design", {"paths": [source.name], "translator": "kicad", "mode": "save-as"})
        self.assertEqual(imported["provenance"]["files"][0]["sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
        self.assertEqual((imported["report"]["translator"], imported["report"]["direction"]), ("kicad", "import"))
        self.assertTrue(imported["documents"] and imported["report"]["kinds"] and imported["untrusted_design_text"])
        manifest = Path(imported["path"])
        self.assertEqual(imported["format"], "2.0")
        self.assertEqual(revision(manifest), imported["sha256"])
        self.assertIn("pcb", {doc["kind"] for doc in read_design(manifest)["documents"]})

        args = {"translator": "excellon", "source_sha256": self.digest, "options": {"date": "2026-01-02T00:00:00Z"}}
        self.assertIn("saved project changed", self.tool("export_design", dict(args, source_sha256="0" * 64), error=True).lower())
        exported = self.tool("export_design", args)
        self.assertEqual((exported["report"]["translator"], exported["report"]["direction"]), ("excellon", "export"))
        kept = next(row for row in exported["report"]["kinds"] if row["kept"])
        self.assertNotIn("references", kept)
        page = self.tool("export_design", dict(args, report_page={"kind": kept["kind"], "limit": 1}))["report"]["referencePage"]
        self.assertEqual((page["total"], len(page["items"])), (kept["referenceCount"], 1))
        self.assertTrue(any(b"M48" in Path(f["path"]).read_bytes() for f in exported["files"]))
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "export_design",
                              "--args", json.dumps(dict(args, output_dir="cli-excellon"))], capture_output=True, text=True, timeout=30)
        self.assertEqual(cli.returncode, 0, cli.stderr)
        cli_out = json.loads(cli.stdout)
        self.assertEqual([f["sha256"] for f in cli_out["files"]], [f["sha256"] for f in exported["files"]])
        self.assertEqual(cli_out["report"], exported["report"])
        again = self.tool("export_design", args)
        self.assertEqual([(f["path"], f["sha256"]) for f in again["files"]],
                         [(f["path"], f["sha256"]) for f in exported["files"]])
        self.assertEqual(revision(self.path), self.digest)

    def track_board(self, name, count=320):
        source = self.dir / name
        tracks = [
            f'(segment (start 1 {i}) (end 9 {i}) (width 0.2) (layer "F.Cu") (net 1) (tstamp 10000000-0000-4000-8000-{i:012d}))'
            for i in range(count)
        ]
        source.write_text("\n".join([
            '(kicad_pcb (version 20240108) (generator pcbnew)',
            '(general (thickness 1.6))', '(layers (0 "F.Cu" signal) (31 "B.Cu" signal))',
            '(net 0 "")', '(net 1 "SUPPLY")', *tracks, ')',
        ]), encoding="utf-8")
        return source

    def test_translator_reports_retain_later_object_references(self):
        self.start()
        source = self.track_board("Provenance.kicad_pcb")
        args = {"paths": [source.name], "translator": "kicad", "mode": "save-as",
                "report_page": {"kind": "track", "offset": 300, "limit": 50}}
        imported = self.tool("import_design", args)
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--cli", "import_design",
                              "--args", json.dumps(args)], capture_output=True, text=True, timeout=30)
        self.assertEqual(cli.returncode, 0, cli.stderr)
        cli_import = json.loads(cli.stdout)
        track = next(row for row in imported["report"]["kinds"] if row["kind"] == "track")
        self.assertGreater(track["referenceCount"], 256)
        expected = "segment 10000000-0000-4000-8000-000000000319 #326"

        def reference_page(result):
            page = result["report"]["referencePage"]
            self.assertEqual((page["kind"], page["offset"], page["total"], page["nextOffset"]), ("track", 300, 320, None))
            ref, = [ref for ref in page["items"] if ref["source"].get("object") == expected]
            self.assertEqual(ref["status"], "kept")
            self.assertEqual(ref["source"], {"file": source.name, "object": expected})
            manifest = Path(result["path"])
            provenance, = retained_provenance(manifest)
            row, = [row for row in provenance["fields"] if row["type"] == "item" and
                    row["values"].get("kicadSourceId") == "10000000-0000-4000-8000-000000000319"]
            project = read_design(manifest)
            item = next(i for d in project["documents"] for i in d["items"] if i["id"] == row["id"])
            self.assertEqual((item["kind"], item["width"], item["points"]), ("track", 0.2, [[1, 319], [9, 319]]))
            return page

        self.assertEqual(reference_page(cli_import), reference_page(imported))

    def test_translation_reports_in_results_are_counts_and_reasons(self):
        self.start()
        source = self.track_board("Bounded.kicad_pcb")
        imported = self.tool("import_design", {"paths": [source.name], "translator": "kicad", "mode": "save-as"})
        track = next(row for row in imported["report"]["kinds"] if row["kind"] == "track")
        self.assertEqual((track["referenceCount"], track["kept"], track["dropped"], track["reasons"]), (320, 320, 0, []))
        fab = subprocess.run([sys.executable, "-B", str(SERVER), "--project", imported["path"], "--cli", "generate_fabrication",
                              "--args", json.dumps({"include": ["gerber", "drill"], "date": "2026-01-02T00:00:00Z"})],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(fab.returncode, 0, fab.stderr)
        self.assertLess(len(fab.stdout), 16 << 10)
        exported = self.tool("import_design", {"paths": [source.name], "translator": "kicad", "mode": "export", "destination": "Bounded-export"})
        for result in (imported, json.loads(fab.stdout), exported):
            self.assertNotIn('"references"', json.dumps(result))
        self.assertTrue(exported["report"]["kinds"] and exported["import_report"]["kinds"])

        # Dropped objects stay reported by count and reason; report_page lists only the status asked for.
        records = ["|RECORD=DrawingTemplate|INDEX=%d" % i for i in range(300)]
        (self.dir / "Templates.PcbDoc").write_text("\n".join(["|RECORD=Board|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=10mm", *records]),
                                                    encoding="utf-8")
        args = {"paths": ["Templates.PcbDoc"], "mode": "preview"}
        row = next(r for r in self.tool("import_design", args)["report"]["kinds"] if r["kind"] == "Unsupported PCB record")
        reason, = row["reasons"]
        self.assertEqual((row["dropped"], reason["status"], reason["count"]), (300, "dropped", 300))
        self.assertRegex(reason["reason"], "(?i)unsupported")
        page = self.tool("import_design", dict(args, report_page={"kind": row["kind"], "status": "dropped", "offset": 290, "limit": 20}))
        page = page["report"]["referencePage"]
        self.assertEqual((page["status"], page["total"], len(page["items"]), page["nextOffset"]), ("dropped", 300, 10, None))
        self.assertTrue(all(ref["status"] == "dropped" and ref["reason"] == reason["reason"] for ref in page["items"]))
        kept = self.tool("import_design", dict(args, report_page={"kind": row["kind"], "status": "kept"}))["report"]["referencePage"]
        self.assertEqual((kept["total"], kept["items"]), (0, []))
        self.assertIn("1 to 200", self.tool("import_design", dict(args, report_page={"kind": row["kind"], "limit": 201}), error=True))

    def test_import_design_pairs_schlib_and_pcblib(self):
        # SchLib + PcbLib together: complete components (app/packages/import-export-altium/library-import-altium.js), drafts with provenance.
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "library"
        names = ["Lab.SchLib", "Lab.PcbLib"]
        for name in names:
            (self.dir / name).write_bytes((fixtures / name).read_bytes())
        self.start()
        out = self.tool("import_design", {"paths": names, "name": "Lab", "mode": "save-as"}, timeout=60)
        self.assertEqual(out["library_pairing"], {"components": 5, "paired": 3, "symbol_only": 1, "footprint_only": 1, "ambiguous": 0, "unmatched": 1, "pin_pad_mismatches": 1})
        saved = read_design(Path(out["path"]))
        opamp = next(d for d in saved["library"] if d["name"] == "LMV321")
        self.assertEqual((opamp["footprint"]["name"], opamp["state"]), ("SOT23-5", "draft"))
        provenance, = retained_provenance(Path(out["path"]))
        origin = next(row["values"]["source"] for row in provenance["fields"]
                      if row["type"] == "library" and row["id"] == opamp["id"])
        self.assertEqual(origin["footprint"]["file"], "Lab.PcbLib")
        self.assertEqual(revision(self.path), self.digest)

    def test_import_design_saves_selected_altium_profile_job(self):
        corners = [(15, 20), (45, 20), (45, 32), (15, 32)]
        board = "|RECORD=Board" + "".join(f"|VX{i}={x}mm|VY{i}={y}mm" for i, (x, y) in enumerate(corners))
        tracks = [f"|RECORD=Track|LAYER=KEEPOUT|X1={x}mm|Y1={y}mm|X2={u}mm|Y2={v}mm|WIDTH=10mil"
                  for (x, y), (u, v) in zip(corners, corners[1:] + corners[:1])]
        (self.dir / "Edge.PcbDoc").write_text("\n".join([board, *tracks]), encoding="utf-8")
        (self.dir / "Edge.PrjPcb").write_text(
            "[Document1]\nDocumentPath=Edge.PcbDoc\n[OutputGroup1]\n"
            "Configuration1_Item1=Record=GerberView|GerberUnit=Metric|NumberOfDecimals=4|OriginPosition=Absolute|Plot.Set=16973837~1\n",
            encoding="utf-8")
        self.start()
        result = self.tool("import_design", {"paths": ["Edge.PrjPcb", "Edge.PcbDoc"], "mode": "save-as"})
        p = Path(result["path"])
        snapshot = authored_files(p.parent)
        job, = read_design(p)["outputJobs"]
        self.assertEqual(job["name"], "Altium board profile")
        args = json.dumps({"job": job["name"], "date": "2026-01-02T03:04:05Z"})
        cli = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(p), "--cli", "run_output_job", "--args", args],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(cli.returncode, 0, cli.stderr)
        exported = json.loads(cli.stdout)
        profile, = exported["files"]
        translation, = exported["report"]["outputs"][0]["translationReports"]
        self.assertEqual((translation["translator"], translation["direction"]), ("fabrication", "export"))
        self.assertTrue(any(row["kept"] and "references" not in row for row in translation["kinds"]))
        self.assertTrue(profile["name"].endswith(".GKO"))
        content = Path(profile["path"]).read_text()
        self.assertIn("%ADD10C,0.254*%", content)
        self.assertIn("X150000Y200000D02*", content)
        self.assertEqual(authored_files(p.parent), snapshot)

    def test_import_design_converts_kicad_eagle_and_easyeda(self):
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "import"
        names = ["demo.kicad_pro", "root.kicad_sch", "child.kicad_sch", "demo.kicad_pcb", "demo-eagle.sch", "demo-eagle.brd", "demo-easyeda-pcb.json", "demo-easyeda.epro"]
        for name in names:
            (self.dir / name).write_bytes((fixtures / name).read_bytes())
        self.start()
        kicad = self.tool("import_design", {"paths": names[:4], "name": "Demo", "mode": "save-as"}, timeout=20)
        self.assertEqual(sorted(d["kind"] for d in kicad["documents"]), ["pcb", "schematic", "schematic"])
        saved = read_design(Path(kicad["path"]))
        self.assertEqual((saved["format"], saved["name"], Path(kicad["path"]).name), ("atrium", "Demo", "Demo.waffle"))
        again = self.tool("import_design", {"paths": names[:4], "name": "Demo", "mode": "save-as"}, timeout=20)
        self.assertEqual(Path(again["path"]).parent.name, "Demo (2)")
        self.assertEqual(revision(Path(kicad["path"])), kicad["sha256"])
        # Amplified geometry fails cleanly in the sandboxed child.
        wires = "".join('<wire x1="%d" y1="0" x2="%d" y2="1" width="0.1" layer="21" curve="359.9"/>' % (i, i) for i in range(20000))
        (self.dir / "amplify.brd").write_text('<?xml version="1.0"?><eagle><drawing><board><plain>' + wires + '</plain></board></drawing></eagle>')
        self.assertIn("more geometry", self.tool("import_design", {"paths": ["amplify.brd"], "time_limit_s": 30}, error=True, timeout=40))
        (self.dir / "x.eprj").write_bytes(b"SQLite format 3\x00" + bytes(100))
        self.assertIn("not supported", self.tool("import_design", {"paths": ["x.eprj"]}, error=True))
        board = next(d for d in saved["documents"] if d["kind"] == "pcb")
        self.assertEqual(next(d for d in kicad["documents"] if d["kind"] == "pcb")["pours"], 1)
        self.assertNotIn("rules", board)
        power_scope = {"languageVersion": 1, "source": 'object in class "Power"'}
        self.assertTrue(any(r["type"] == "width" and r["scope"] == power_scope and (r["min"], r["preferred"]) == (0.15, 0.5)
                            for r in saved["rules"]["list"]))
        provenance, = retained_provenance(Path(kicad["path"]))
        document_by_source = {row["values"]["sourceName"]: row["id"] for row in provenance["fields"]
                              if row["type"] == "document" and "sourceName" in row["values"]}
        sheet = next(d for d in saved["documents"] if d["id"] == document_by_source["root.kicad_sch"])
        child = next(d for d in saved["documents"] if d["id"] == document_by_source["child.kicad_sch"])
        self.assertEqual(next(i for i in sheet["items"] if i["kind"] == "sheetsymbol")["sheet"], child["id"])
        eagle = self.tool("import_design", {"paths": names[4:6], "mode": "preview"}, timeout=20)
        self.assertEqual(sorted(d["kind"] for d in eagle["documents"]), ["pcb", "schematic", "schematic"])
        easy = self.tool("import_design", {"paths": names[6:], "name": "Easy", "mode": "preview"}, timeout=20)
        self.assertEqual(sum(d["parts"] for d in easy["documents"] if d["kind"] == "pcb"), 4)
        self.assertTrue(easy["notes"])
        with tempfile.TemporaryDirectory(dir=self.dir.parent) as outside:
            (Path(outside) / "outside.kicad_pcb").write_text("(kicad_pcb)", encoding="utf-8")
            relative = "../" + Path(outside).name + "/outside.kicad_pcb"
            self.assertIn("inside", self.tool("import_design", {"paths": [relative]}, error=True))
        self.assertIn("not found", self.tool("import_design", {"paths": ["missing.kicad_pcb"]}, error=True))
        self.assertIn("together with", self.tool("import_design", {"paths": ["demo.kicad_pro"]}, error=True))
        self.assertEqual(revision(self.path), self.digest)

    def test_drc_pours_an_imported_eagle_board(self):
        """An Eagle board stores its signal polygons unpoured: the first DRC pours them, opened or saved as Waffle.
        run_drc and check each pour first in a server of their own."""
        fixtures = Path(__file__).resolve().parents[1] / "fixtures" / "import"
        for name in ("demo-eagle.sch", "demo-eagle.brd"):
            (self.dir / name).write_bytes((fixtures / name).read_bytes())
        self.start()
        saved = Path(self.tool("import_design", {"paths": ["demo-eagle.sch", "demo-eagle.brd"], "name": "Eagle", "mode": "save-as"}, timeout=20)["path"])
        for project in (self.dir / "demo-eagle.brd", saved):
            self.path = project
            self.start()
            drc = self.tool("run_drc", {}, timeout=30)
            self.assertGreater(drc["total"], 0, project.name)
            self.start()
            check = self.tool("check", {"domains": ["layout"]}, timeout=30)
            self.assertEqual(check["notes"], [], project.name)  # (check passes on the notes of flex rules only)
            self.assertIn("layout.unrouted", check["by_check"], project.name)

    def test_outputs_cannot_overwrite_the_project_or_git(self):
        """Output jobs cannot overwrite Design.waffle or .git/HEAD."""
        git = self.dir / ".git"
        git.mkdir(exist_ok=True)
        (git / "HEAD").write_text("ref: refs/heads/main\n")
        (self.dir / "notes.txt").write_text("mine")
        project, head = authored_files(self.dir), (git / "HEAD").read_bytes()
        attack = {"output_dir": ".", "definition": {"name": "x", "folder": "", "outputs": [
            {"kind": "gerber", "folder": "", "options": {"pack": self.path.name, "readme": False}},
            {"kind": "gerber", "folder": ".git", "options": {"pack": "HEAD", "readme": False}}]}}
        self.start()
        self.assertIn("--allow-write", self.tool("run_output_job", attack, error=True))
        self.start("--allow-write")
        self.tool("run_output_job", attack, error=True)
        for bad in ({"output_dir": ".git"}, {"output_dir": "x/.ssh"}, {"output_dir": "../escape"}, {"output_dir": "/tmp"}):
            self.tool("generate_bom", bad, error=True)
        self.assertEqual((authored_files(self.dir), (git / "HEAD").read_bytes()), (project, head))
        self.assertEqual((self.dir / "notes.txt").read_text(), "mine")
        # Outputs land in <project>-outputs/; a foreign file there is never replaced, a symlink never followed.
        base = self.dir.resolve() / "Sensor-outputs" / "bom"
        first = self.tool("generate_bom", {"formats": ["csv"]})["files"][0]
        self.assertEqual(Path(first["path"]).parent, base)
        again = self.tool("generate_bom", {"formats": ["csv"]})["files"][0]
        self.assertEqual(again["path"], first["path"])  # Waffle's own earlier output may be replaced.
        Path(first["path"]).unlink()
        Path(first["path"]).write_text("user file")
        (base / ".waffle-outputs.json").unlink()
        self.assertIn("did not create", self.tool("generate_bom", {"formats": ["csv"]}, error=True))
        self.assertEqual(Path(first["path"]).read_text(), "user file")
        os.symlink(self.dir, self.dir.resolve() / "Sensor-outputs" / "link")
        self.assertIn("symbolic link", self.tool("generate_bom", {"output_dir": "link"}, error=True))
        self.assertEqual(authored_files(self.dir), project)

    def test_hostile_designs_cannot_hang_the_server(self):
        """Bound via-fence fan-out and regex work, and mark untrusted design text."""
        design = read_design(self.path)
        pcb = next(d for d in design["documents"] if d["kind"] == "pcb")
        pcb["outline"] = [[0, 0], [1e5, 0], [1e5, 1e5], [0, 1e5]]
        label = next((i for d in design["documents"] for i in d["items"] if i.get("kind") == "netlabel"), None)
        if label:
            label["text"] = "a" * 60 + "b"
        write_design(self.path, design)
        self.start()
        started = time.monotonic()
        error = self.tool("run_command", {"command": "via_fence", "mode": "plan", "args": {"document_id": pcb["id"], "action": "place", "kind": "area",
                                                                                         "source": {"outline": True}}}, error=True)
        self.assertIn("limit 200,000", error)
        self.assertIn("could take very long", self.tool("run_command", {"command": "find_replace", "args": {"query": "^(a|aa)+$", "regex": True}}, error=True))
        self.assertLess(time.monotonic() - started, 5)
        selected = self.tool("run_command", {"command": "select", "args": {"document_id": pcb["id"], "kinds": ["part"]}})
        self.assertTrue(selected["ids"] and "untrusted_design_text" in selected)
        self.assertFalse({"items", "rows"} & set(selected), "design rows sit under untrusted_design_text")

    def test_output_gates_and_checksums(self):
        """Exercise the DRC gate and checksum the exact UTF-8 bytes generated for BOM output."""
        self.start("--allow-write")
        gate = lambda value: {"definition": {"name": "Gate", "folder": "g", "outputs": [{"kind": "drc", "options": {"failOver": value}}, {"kind": "readme"}]}}
        for value in (0, "0", " 0 "):
            run = self.tool("run_output_job", dict(gate(value), output_dir="gate"))
            self.assertFalse(run["ok"], value)
        self.assertIn("whole number", self.tool("run_output_job", gate("zero"), error=True))
        self.assertTrue(self.tool("run_output_job", dict(gate(""), output_dir="gate"))["ok"], "empty means report only")
        design = read_design(self.path)
        part = next(i for d in design["documents"] for i in d["items"] if i.get("kind") == "part")
        before = authored_files(self.dir)
        part["value"] = "10k\ud800X"
        # Half of a surrogate pair cannot be written as UTF-8: the save keeps the project and writes U+FFFD.
        write_design(self.path, design)
        reread = next(i for d in read_design(self.path)["documents"] for i in d["items"] if i.get("id") == part["id"])
        self.assertEqual(reread["value"], "10k\N{REPLACEMENT CHARACTER}X")
        self.assertNotEqual(authored_files(self.dir), before)
        part["value"] = "10k Ω\N{REPLACEMENT CHARACTER}X"
        write_design(self.path, design)
        self.start("--allow-write")
        run = self.tool("run_output_job", {"definition": {"name": "S", "folder": "s", "outputs": [{"kind": "bom"}, {"kind": "readme"}]}, "output_dir": "sur"})
        folder = Path(run["files"][0]["path"]).parent
        while not (folder / "SHA256SUMS").exists():
            folder = folder.parent
        for line in (folder / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ", 1)
            self.assertEqual(hashlib.sha256((folder / name).read_bytes()).hexdigest(), digest, name)
        self.assertTrue(any(part["value"].encode("utf-8") in Path(f["path"]).read_bytes() for f in run["files"]))
        written = {f["sha256"] for f in run["files"]}
        self.assertTrue(all(f["sha256"] in written for r in run["report"]["outputs"] for f in r["files"]))


class ProposalPublishTests(unittest.TestCase):
    """v1 Server.propose and v2 Automation.finish publish through one confined writer."""

    def test_failed_write_keeps_original_and_drops_staging(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        import automation
        import server

        class Folder:
            def require_editable_format(self, owners=None):
                return None

            def proposal_base(self):
                return {"documents": ["doc-1"]}

        class Halt(BaseException):
            pass

        v1 = {
            "format": "atrium-ai", "version": 1, "project": "Board", "source_sha256": "a" * 64,
            "document_ids": ["doc-1"],
            "changes": [{"document": "doc-1", "id": "item-1", "ref": "R1", "field": "value", "before": "10k", "after": "4.7k"}],
            "format2_base": {"documents": ["doc-1"]},
        }
        v2_body = {
            "format": "atrium-ai", "version": 2, "tool": "review_v2", "note": "µ",
            "ops": [{"op": "set", "target": "review"}],
        }
        v2_proposal = json.loads(json.dumps(v2_body, ensure_ascii=False))
        v2_proposal["format2_base"] = {"documents": ["doc-1"]}
        reviews = {
            "v1": ("board-v1.json", b"ORIGINAL-V1-REVIEW\n", "board-v1-",
                   (json.dumps(v1, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")),
            "v2": ("board-v2.json", b"ORIGINAL-V2-REVIEW\n", "board-v2-review-v2-",
                   (json.dumps(v2_proposal, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")),
        }

        def publish(label, project):
            folder = Folder()
            if label == "v1":
                stub = SimpleNamespace(
                    path=project, folder=folder, digest="a" * 64, documents={"doc-1"}, _find_part=server.Server._find_part,
                    project={"name": "Board", "documents": [{"id": "doc-1", "items": [{"kind": "part", "id": "item-1", "ref": "R1", "value": "10k"}]}]})
                return server.Server.propose(stub, [{"component_id": "R1", "field": "value", "value": "4.7k"}])
            body = json.dumps(v2_body, ensure_ascii=False)

            def js(name, arguments, modules=()):
                self.assertEqual((name, arguments["tool"], modules), ("proposal", "review_v2", ("folder-save-mcp",)))
                return {"ops": 1, "version": 2, "owners": ["doc-1"], "summary": ["review_v2"]}, body

            stub = SimpleNamespace(
                server=SimpleNamespace(path=project, folder=folder), loaded=("b" * 64,),
                js=js)
            return automation.Automation.finish(stub, "review_v2", {}, {"review": label})

        def staged(root, filename):
            return [path for path in root.iterdir() if path.name != filename]

        def check(label, fail=None):
            filename, original, prefix, proposal = reviews[label]
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                project = root / filename
                project.write_bytes(original)
                if fail is None:
                    result = publish(label, project)
                    files = staged(root, filename)
                    self.assertEqual(project.read_bytes(), original)
                    if label == "v1":
                        proposal = proposal.replace(b"\n", server.linesep.encode())
                    self.assertEqual([path.read_bytes() for path in files], [proposal])
                    self.assertTrue(files[0].name.startswith(prefix) and files[0].name.endswith(".waffle-ai"), files[0].name)
                    self.assertEqual(Path(result["proposal_file"]).read_bytes(), proposal)
                    if label == "v2":
                        self.assertEqual((result["bytes"], result["sha256"], result["proposal_version"]),
                                         (len(proposal), hashlib.sha256(proposal).hexdigest(), 2))
                        self.assertIn("µ".encode(), proposal)
                    return
                with self.assertRaises(type(fail)) as caught:
                    publish(label, project)
                self.assertEqual(str(caught.exception), "proposal write failed")
                self.assertEqual(project.read_bytes(), original)
                self.assertEqual(staged(root, filename), [])

        check("v1")
        check("v2")
        with patch.object(server, "linesep", "\r\n"):
            check("v1")

        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory) / (("b" * 220) + ".json")
            project.write_bytes(b"original")
            prefix = project.stem + "-"
            occupied = project.parent / (prefix + "occupied.waffle-ai")
            occupied.write_bytes(b"older proposal")
            with patch.object(server, "proposal_v1_token", side_effect=["occupied", "nextname"]):
                result = publish("v1", project)
            self.assertEqual(Path(result["proposal_file"]).name, prefix + "nextname.waffle-ai")
            self.assertEqual(occupied.read_bytes(), b"older proposal")
            self.assertEqual(project.read_bytes(), b"original")

        saved = automation.Automation.__dict__["write_fd"]

        def fail(fd, data, mode=None, error=RuntimeError("proposal write failed")):
            try:
                os.write(fd, data[:max(1, len(data) // 2)])
            finally:
                os.close(fd)
            raise error

        try:
            for label, error in (("v1", RuntimeError("proposal write failed")), ("v2", RuntimeError("proposal write failed")), ("v1", Halt("proposal write failed"))):
                with self.subTest(review=label, write=type(error).__name__):
                    automation.Automation.write_fd = staticmethod(lambda fd, data, mode=None, error=error: fail(fd, data, mode, error))
                    check(label, error)
        finally:
            automation.Automation.write_fd = saved

    def test_stdio_utf8_on_legacy_codepages_and_malformed_input(self):
        """MCP startup, tools/list, Unicode tool replies and --cli list succeed even when the OS stdio codepage is cp1252/cp932."""
        import io
        import server as mcp_server

        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory) / "Board.waffle"
            write_design(project, {
                "format": "atrium", "version": 1, "id": "utf8-stdio-board", "name": "Board",
                "documents": [{"id": "board", "kind": "pcb", "name": "Top", "items": [
                    {"kind": "part", "id": "p1", "ref": "R1", "value": "10 k\u03a9", "x": 0, "y": 0, "angle": 0,
                     "def": "r", "pinNets": {"1": "GND"}}
                ]}],
                "library": [{"id": "r", "name": "Resistor", "footprint": {"name": "0603"}}]
            })
            requests = [
                {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                 "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                 "params": {"name": "propose_component_edits",
                            "arguments": {"changes": [{"component_id": "p1", "field": "value", "value": "47 k\u03a9 \u2192 \u03bc"}]}}},
                {"jsonrpc": "2.0", "id": "req-\u2192", "method": "ping"},
            ]
            wire = ("\n".join(json.dumps(r, ensure_ascii=False) for r in requests) + "\n").encode("utf-8")
            for encoding in ("cp1252", "cp932", "ascii"):
                env = dict(os.environ, PYTHONIOENCODING=encoding)
                proc = subprocess.Popen([sys.executable, str(SERVER), "--project", str(project)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
                out, err = proc.communicate(wire, timeout=30)
                self.assertEqual(proc.returncode, 0, (encoding, err))
                self.assertNotIn(b"\r\n", out)
                replies = [json.loads(line) for line in out.decode("utf-8").splitlines()]
                self.assertEqual(len(replies), 4, encoding)
                self.assertIn("tools", replies[1]["result"], (encoding, replies[1]))
                self.assertGreater(len(replies[1]["result"]["tools"]), 100)
                self.assertFalse(replies[2]["result"]["isError"], replies[2])
                proposal = json.loads(replies[2]["result"]["content"][0]["text"])
                self.assertIn("\u2192", proposal["review"])
                self.assertEqual(replies[3], {"jsonrpc": "2.0", "id": "req-\u2192", "result": {}})
                cli_list = subprocess.run([sys.executable, str(SERVER), "--project", str(project), "--cli", "list"],
                                          capture_output=True, env=env, timeout=30)
                self.assertEqual(cli_list.returncode, 0, (encoding, cli_list.stderr))

            # Direct serve() with a non-UTF-8 output stream falls back to ASCII-escaped JSON instead of -32603,
            # and invalid UTF-8 bytes on stdin produce a JSON-RPC Parse error (-32700) instead of silent exit.
            srv = mcp_server.Server(project)
            try:
                raw_out = io.BytesIO()
                out_stream = io.TextIOWrapper(raw_out, encoding="cp1252")
                in_stream = io.StringIO("\n".join(json.dumps(r, ensure_ascii=False) for r in requests[:3]) + "\n")
                mcp_server.serve(srv, in_stream, out_stream)
                out_stream.flush()
                direct = [json.loads(line) for line in raw_out.getvalue().decode("cp1252").splitlines()]
                self.assertIn("tools", direct[1]["result"])

                bad_out = io.StringIO()
                bad_in = io.TextIOWrapper(io.BytesIO(b"\xff\xfe\n"), encoding="utf-8", errors="strict")
                mcp_server.serve(srv, bad_in, bad_out)
                self.assertEqual(json.loads(bad_out.getvalue().strip())["error"]["code"], -32700)
            finally:
                srv.close()



class UsabilityAndInspectionTests(Client, unittest.TestCase):
    """Verify Round 1 MCP usability and inspection improvements end-to-end."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name) / "proj"
        self.path = make_sample(self.dir, "Sensor.waffle")

    def start_server(self, *flags):
        if hasattr(self, "proc"):
            self.stop_server()
        self.proc = subprocess.Popen(
            [sys.executable, "-B", str(SERVER), "--project", str(self.path), *flags],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1,
        )
        self.addCleanup(self.stop_server)
        self.seq = 0

    def test_protocol_instructions_and_initialized_with_id(self):
        self.start_server()
        init = self.request("initialize", {"protocolVersion": "2025-11-25"})
        inst = init["result"].get("instructions", "")
        for token in ("NDJSON", "notifications/initialized", "mm", "inspect_board", "list_items", "output_dir", "pipeline"):
            self.assertIn(token, inst)
        # Sending notifications/initialized WITH an id after initialize returns {} cleanly instead of -32601.
        reply = self.request("notifications/initialized", {})
        self.assertEqual(reply["result"], {})

    def test_pure_read_inspection_and_optional_document_id(self):
        # Add a polygon with poured geometry and a library def with model3d stepText to verify stripping.
        design = read_design(self.path)
        pcb = next(d for d in design["documents"] if d["kind"] == "pcb")
        sch = next(d for d in design["documents"] if d["kind"] == "schematic")
        pcb["items"].extend([
            {"id": "poly-pour-test", "kind": "polygon", "layer": "Top", "net": "GND",
             "points": [[2, 2], [10, 2], [10, 10], [2, 10]],
             "poured": [[[[3, 3], [9, 3], [9, 9], [3, 9]]]]},
            {"id": "def-layer-via", "kind": "via", "x": 1, "y": 1, "diameter": 0.6, "drill": 0.3},
            {"id": "def-layer-thpad", "kind": "pad", "x": 2, "y": 1, "w": 1.2, "h": 1.2, "drill": 0.5},
            {"id": "def-layer-smdpad", "kind": "pad", "x": 3, "y": 1, "w": 1.0, "h": 0.6, "drill": 0},
            {"id": "def-layer-label", "kind": "label", "x": 4, "y": 1, "text": "LBL"},
            {"id": "def-layer-track", "kind": "track", "points": [[5, 1], [6, 1]], "width": 0.25},
        ])
        design["library"].append({
            "id": "def-with-step", "name": "TestPart3D", "prefix": "U", "value": "3D",
            "symbol": {"pins": [{"number": "1", "name": "A", "x": -2.54, "y": 0}], "shapes": []},
            "footprint": {
                "name": "FP3D", "pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 1}], "shapes": [],
                "model3d": {"file": "part.step", "stepText": "ISO-10303-21;\nEND-ISO-10303-21;\n"},
            },
        })
        write_design(self.path, design)
        self.start_server("--read-only")
        self.initialize()

        # inspect_board: omitted document_id, by ID, by name, and Format 2.0 scoped provenance + untrusted_design_text notes.
        listed_tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        for tname in ("inspect_board", "list_items", "inspect_item", "inspect_library_def",
                      "project_summary", "list_components", "inspect_part", "list_nets",
                      "board_connectivity", "check_board_rules", "list_source_rules", "compare_git_head",
                      "run_drc", "run_erc", "via_stub_report"):
            self.assertIn("untrusted_design_text", listed_tools[tname]["description"], tname)
        # Every inspection result that carries design text (names, refs, values, net names, rule names) flags it
        # with a top-level untrusted_design_text: true and keeps its existing fields where they were.
        part = next(i for i in pcb["items"] if i["kind"] == "part")
        paged = {"items", "total", "next_offset"}
        board = {"document_id", "file_revision", "excluded", "unassigned"} | paged
        flagged = {
            ("project_summary", ()): {"name", "file_revision", "library_entries", "git", "rules", "documents"},
            ("list_components", ()): paged,
            ("list_nets", ()): paged,
            ("inspect_component", ("component_id",)): {"document", "component", "definition"},
            ("inspect_component", ("component_id", "document_id")): {"document", "component", "definition"},
            ("board_connectivity", ()): board | {"section", "totals", "stats"},
            ("check_board_rules", ()): board | {"rules_source"},
            ("list_source_rules", ()): {"document_id", "file_revision", "source_rule_count", "minimum_units"} | paged,
        }
        optional = {"document_sha256", "version_pending", "opaque_documents", "format_diagnostics"}
        for (tname, keys), fields in flagged.items():
            result = self.tool(tname, {k: {"component_id": part["id"], "document_id": pcb["id"]}[k] for k in keys})
            self.assertIs(result["untrusted_design_text"], True, tname)
            self.assertEqual(set(result) - optional, fields | {"untrusted_design_text"}, tname)
        component = self.tool("inspect_component", {"component_id": part["id"]})["component"]
        self.assertEqual((component["id"], component["ref"], component["value"]), (part["id"], part["ref"], part["value"]))
        # A read alias over stdio under --read-only runs as its tool and carries the same flag.
        drc = self.tool("run_drc")
        for mode_arg in ({}, {"mode": "read"}):
            alias = self.tool("run_command", {"command": "drc", **mode_arg})
            self.assertEqual((alias["command"], alias["tool"], alias["total"]), ("drc", "run_drc", drc["total"]))
            self.assertEqual(set(alias), set(drc) | {"command", "tool"})
            self.assertIs(alias["untrusted_design_text"], True)
        board_default = self.tool("inspect_board")
        self.assertEqual(board_default["document_id"], pcb["id"])
        self.assertIsNone(board_default["file_revision"])
        self.assertTrue(board_default["version_pending"])
        self.assertRegex(board_default["document_sha256"], r"^[0-9a-f]{64}$")
        self.assertGreater(board_default["width"], 0)
        self.assertGreater(board_default["height"], 0)
        self.assertEqual(len(board_default["bounds"]), 4)
        self.assertEqual(self.tool("inspect_board", {"document_id": pcb["name"]})["document_id"], pcb["id"])
        self.tool("inspect_board", {"document_id": sch["id"]}, error=True)

        # Dual-mode read actions return untrusted_design_text=True even under --read-only.
        self.assertTrue(self.tool("pour_polygons", {"action": "list"})["untrusted_design_text"])
        self.assertTrue(self.tool("constraints", {"action": "list"})["untrusted_design_text"])
        self.assertTrue(self.tool("signals", {"action": "list"})["untrusted_design_text"])

        # Optional document_id and name matching on existing tools + case-insensitive run_command docOf.
        self.assertEqual(self.tool("list_components")["total"], len([i for i in pcb["items"] if i["kind"] == "part"]))
        self.assertGreater(self.tool("list_nets", {"document_id": pcb["name"]})["total"], 0)
        self.assertEqual(self.tool("board_connectivity")["document_id"], pcb["id"])
        self.assertEqual(self.tool("check_board_rules", {"document_id": pcb["name"]})["document_id"], pcb["id"])
        self.assertEqual(self.tool("list_source_rules")["document_id"], pcb["id"])
        ci_sel = self.tool("run_command", {"command": "select", "args": {"document_id": pcb["name"].lower(), "kinds": ["part"]}, "mode": "read"})
        self.assertEqual(ci_sel["document_id"], pcb["id"])

        # list_items & inspect_item strip pour geometry by default and return it when asked.
        polys = self.tool("list_items", {"kinds": ["polygon"], "net": "GND"})
        self.assertIsNone(polys["file_revision"])
        self.assertTrue(polys["version_pending"])
        self.assertRegex(polys["document_sha256"], r"^[0-9a-f]{64}$")
        poly = next(i for i in polys["items"] if i["id"] == "poly-pour-test")
        self.assertNotIn("poured", poly)
        self.assertNotIn("island_count", poly)
        self.assertEqual(polys["island_counts"]["poly-pour-test"], 1)
        full = self.tool("inspect_item", {"item_id": "poly-pour-test", "include_pour_geometry": True})
        self.assertIn("poured", full["item"])
        self.assertEqual(full["island_count"], 1)
        # inspect_item with document_id uses Format 2.0 scoped provenance; omitted document_id uses full file_revision.
        scoped_item = self.tool("inspect_item", {"item_id": "poly-pour-test", "document_id": pcb["id"]})
        self.assertIsNone(scoped_item["file_revision"])
        self.assertTrue(scoped_item["version_pending"])
        self.assertRegex(scoped_item["document_sha256"], r"^[0-9a-f]{64}$")
        # inspect_item without document_id searches across all documents (including schematic) as a full read.
        sch_part = next(i for i in sch["items"] if i["kind"] == "part")
        full_item = self.tool("inspect_item", {"item_id": sch_part["id"]})
        self.assertEqual(full_item["document_id"], sch["id"])
        self.assertRegex(full_item["file_revision"], r"^[0-9a-f]{64}$")
        self.assertNotIn("version_pending", full_item)

        # inspect_library_def accepts ID or exact case-insensitive name, strips inline STEP/zlib, and carries scoped provenance.
        lib_res = self.tool("inspect_library_def", {"def_id": "def-with-step"})
        self.assertIsNone(lib_res["file_revision"])
        self.assertTrue(lib_res["version_pending"])
        self.assertRegex(lib_res["document_sha256"], r"^[0-9a-f]{64}$")
        by_id = lib_res["definition"]
        by_name = self.tool("inspect_library_def", {"def_id": "testpart3d"})["definition"]
        self.assertEqual(by_id["id"], by_name["id"])
        m3 = by_id["footprint"]["model3d"]
        self.assertTrue(m3["has_model"])
        self.assertNotIn("stepText", m3)
        self.assertGreater(m3["byteLength"], 0)
        self.assertEqual(len(m3["sha256"]), 64)

        # run_command mode: "read" works on pure read commands and fails on edit commands / export_dxf.
        sel = self.tool("run_command", {"command": "select", "args": {"kinds": ["part"]}, "mode": "read"})
        self.assertTrue(sel["ids"])
        self.tool("run_command", {"command": "set_locked", "args": {"locked": True}, "mode": "read"}, error=True)
        self.tool("run_command", {"command": "export_dxf", "mode": "read"}, error=True)

        # list_items(layer=...) resolves PCB default layers matching pcb-appearance.js.
        multi_ids = {i["id"] for i in self.tool("list_items", {"layer": "Multi", "limit": 200})["items"]}
        self.assertTrue({"def-layer-via", "def-layer-thpad"} <= multi_ids)
        self.assertFalse({"def-layer-smdpad", "def-layer-label", "def-layer-track"} & multi_ids)
        top_ids = {i["id"] for i in self.tool("list_items", {"layer": "Top", "limit": 200})["items"]}
        self.assertTrue({"def-layer-smdpad", "def-layer-track"} <= top_ids)
        self.assertFalse({"def-layer-via", "def-layer-thpad", "def-layer-label"} & top_ids)
        silk_ids = {i["id"] for i in self.tool("list_items", {"layer": "Silk", "limit": 200})["items"]}
        self.assertIn("def-layer-label", silk_ids)
        self.assertFalse({"def-layer-via", "def-layer-thpad", "def-layer-smdpad", "def-layer-track"} & silk_ids)

    def test_folder_rename_document_project_and_delete_document(self):
        self.start_server("--allow-write")
        self.initialize()
        docs = self.tool("list_documents")["documents"]
        pcb = next(d for d in docs if d["kind"] == "pcb")

        # Non-case-only rename on Format 2.0 folder.
        r1 = self.tool("run_command", {"command": "rename_document", "mode": "write",
                                       "args": {"document_id": pcb["id"], "name": "Renamed Board"}})
        self.assertEqual(r1["untrusted_design_text"]["name"], "Renamed Board")
        self.assertTrue((self.dir / "Renamed Board.wpcb").is_file())
        self.assertFalse((self.dir / pcb["path"]).exists())

        # Case-only rename on Format 2.0 folder.
        r2 = self.tool("run_command", {"command": "rename_document", "mode": "write",
                                       "args": {"document_id": pcb["id"], "name": "renamed board"}})
        self.assertEqual(r2["untrusted_design_text"]["name"], "renamed board")
        self.assertIn("renamed board.wpcb", [p.name for p in self.dir.iterdir()])

        # rename_project
        rp = self.tool("run_command", {"command": "rename_project", "mode": "write", "args": {"name": "New Project Name"}})
        self.assertEqual(rp["untrusted_design_text"]["name"], "New Project Name")
        self.assertEqual(self.tool("project_summary")["name"], "New Project Name")

        # Case-insensitive collision across DIFFERENT documents is refused cleanly.
        self.tool("run_command", {"command": "add_document", "mode": "write",
                                  "args": {"kind": "pcb", "name": "Second Board"}})
        self.assertIn("already named", self.tool("run_command", {"command": "rename_document", "mode": "write",
                                                                 "args": {"document_id": "Second Board", "name": "RENAMED BOARD"}}, error=True))

        # Pipeline deleting a doc + renaming another to a non-colliding name, and two-step reuse of a deleted filename without (2).
        b2 = self.tool("run_command", {"command": "add_document", "mode": "write",
                                       "args": {"kind": "pcb", "name": "board (2)"}})
        # Same-transaction reuse of an existing saved member's deleted path fails cleanly rather than corrupting name to (2) or recovery_pending.
        self.assertIn("same folder transaction", self.tool("pipeline", {"mode": "write", "steps": [
            {"tool": "run_command", "args": {"command": "delete_document", "args": {"document_id": b2["document_id"]}}},
            {"tool": "run_command", "args": {"command": "rename_document", "args": {"document_id": pcb["id"], "name": "board (2)"}}},
        ]}, error=True))
        self.tool("run_command", {"command": "delete_document", "mode": "write", "args": {"document_id": b2["document_id"]}})
        r_reused = self.tool("run_command", {"command": "rename_document", "mode": "write",
                                             "args": {"document_id": pcb["id"], "name": "board (2)"}})
        self.assertEqual(r_reused["untrusted_design_text"]["name"], "board (2)")
        self.assertTrue((self.dir / "board (2).wpcb").is_file())
        self.tool("run_command", {"command": "delete_document", "mode": "write", "args": {"document_id": "Second Board"}})

        # Add a second schematic, test dangling sheetsymbol reference guard, then clean up.
        added = self.tool("run_command", {"command": "add_document", "mode": "write",
                                          "args": {"kind": "schematic", "name": "Extra Sheet"}})
        extra_id = added["document_id"]
        sch = next(d for d in docs if d["kind"] == "schematic")
        sym_res = self.tool("run_command", {"command": "add_items", "mode": "write",
                                            "args": {"document_id": sch["id"], "items": [{
                                                "kind": "sheetsymbol", "x": 10, "y": 10, "w": 20, "h": 15,
                                                "name": "Child", "sheet": extra_id, "entries": [],
                                            }]}})
        self.assertIn(sch["name"], self.tool("run_command", {"command": "delete_document", "mode": "write",
                                                             "args": {"document_id": extra_id}}, error=True))
        self.tool("delete_items", {"ids": sym_res["untrusted_design_text"]["added"], "mode": "write"})
        deleted = self.tool("run_command", {"command": "delete_document", "mode": "write",
                                            "args": {"document_id": extra_id}})
        self.assertEqual(deleted["document_id"], extra_id)
        remaining = [d["id"] for d in self.tool("list_documents")["documents"]]
        self.assertNotIn(extra_id, remaining)
        for doc_id in remaining[:-1]:
            self.tool("run_command", {"command": "delete_document", "mode": "write", "args": {"document_id": doc_id}})
        self.assertIn("last remaining", self.tool("run_command", {"command": "delete_document", "mode": "write",
                                                                  "args": {"document_id": remaining[-1]}}, error=True))

    def test_schematic_sheet_size_and_orientation(self):
        # A sheet's paper: sheet_setup changes an existing sheet's, add_document sets a new one's, through the Properties
        # inspector's writer. Both survive the Format 2.0 folder and a fresh server, and the PDF pages follow them.
        self.start_server("--allow-write")
        self.initialize()
        docs = self.tool("list_documents")["documents"]
        sch, pcb = next(d for d in docs if d["kind"] == "schematic"), next(d for d in docs if d["kind"] == "pcb")
        command = lambda name, args, mode="write", **kw: self.tool("run_command", dict({"command": name, "args": args}, **({"mode": mode} if mode else {})),  # noqa: E731
                                                                   timeout=60, **kw)
        added = command("add_document", {"kind": "schematic", "name": "Power", "size": "A3"})
        self.assertEqual(added["untrusted_design_text"]["sheet"], {"size": "A3", "orientation": "landscape", "width": 420, "height": 297})
        changed = command("sheet_setup", {"document_id": sch["id"], "size": "ANSI B", "orientation": "portrait"})
        self.assertEqual((changed["document_id"], changed["width"], changed["height"]), (sch["id"], 279.4, 431.8))
        self.assertEqual(changed["untrusted_design_text"]["before"], {"size": "Altium A4", "orientation": "landscape", "width": 292.1, "height": 193.04})
        self.assertEqual(changed["untrusted_design_text"]["orientation"], "portrait")
        # Each refusal names the argument and what it takes, and changes nothing.
        refusals = [
            ("sheet_setup", {"document_id": sch["id"], "size": "B5"}, ["args.size", "A4", "ANSI B", "none"]),
            ("sheet_setup", {"document_id": sch["id"], "orientation": "upright"}, ["args.orientation", "landscape", "portrait"]),
            ("sheet_setup", {"document_id": pcb["id"], "size": "A3"}, ["document_id", "is a PCB layout", "schematic sheet"]),
            ("sheet_setup", {"document_id": "Nowhere", "size": "A3"}, ["no document Nowhere"]),
            ("add_document", {"kind": "pcb", "name": "Board 2", "size": "A3"}, ["size sets up a schematic sheet", 'kind is "pcb"']),
            ("add_items", {"document_id": sch["id"], "items": [{"kind": "track", "layer": "Top", "width": 0.2, "points": [[1, 1], [2, 1]]}]},
             [sch["name"], "is a schematic sheet", 'items[0].kind "track" goes on a PCB layout']),
        ]
        for name, args, words in refusals:
            message = command(name, args, error=True)
            for word in words:
                self.assertIn(word, message, (name, args))
        command("sheet_setup", {"document_id": added["document_id"], "size": "none"})
        message = command("sheet_setup", {"document_id": added["document_id"], "orientation": "portrait"}, error=True)
        self.assertIn('orientation "portrait" needs a paper size, and this sheet is infinite; give size too, one of A4, A3', message)
        command("sheet_setup", {"document_id": added["document_id"], "size": "A3"})
        self.assertEqual([d["name"] for d in self.tool("list_documents")["documents"]].count("Board 2"), 0)
        # A fresh server reads the saved folder; without size and orientation sheet_setup reads the setup, and the KiCad export takes the sheets' paper.
        self.start_server()
        self.initialize()
        read = lambda doc: command("sheet_setup", {"document_id": doc}, mode=None)  # noqa: E731
        self.assertEqual(read(sch["id"])["untrusted_design_text"], {"size": "ANSI B", "orientation": "portrait"})
        self.assertEqual((read("Power")["width"], read("Power")["height"]), (420, 297))
        for doc, paper in ((sch["id"], '(paper "B" portrait)'), (added["document_id"], '(paper "A3")')):
            exported = self.tool("export_kicad", {"document_id": doc, "output_dir": "kicad-" + doc}, timeout=60)
            sheet, = [Path(f["path"]) for f in exported["files"] if f["path"].endswith(".kicad_sch")]
            self.assertIn(paper, sheet.read_text(encoding="utf-8"))
        # list_commands gives an editor action without a headless path its recorded reason.
        # Menu labels find actions too: "Sheet Template…" and the drawing's "Sheet Templates…".
        found = {a["action"]: a for a in self.tool("list_commands", {"action": "Sheet Template"})["actions"]}
        self.assertEqual(sorted(found), ["drawing-templates", "sch-sheet-template"])
        self.assertEqual(found["sch-sheet-template"]["status"], "interactive")
        self.assertIn("Headless sheet_setup sets a sheet's size and orientation", found["sch-sheet-template"]["reason"])
        self.assertEqual(self.tool("list_commands", {"action": "sch-sheet-symbol"})["actions"], [{"action": "sch-sheet-symbol", "status": "command", "target": "add_items"}])
        found = {a["action"]: a for a in self.tool("list_commands", {"action": "New Project"})["actions"]}
        self.assertEqual((found["new"]["status"], found["new"]["target"]), ("tool", "open_project"))

    def test_board_cutouts_arc_tracks_symbol_rules_and_pipeline(self):
        self.start_server("--allow-write")
        self.initialize()

        # 1. set_board_outline with cutouts, preserved outer outline, and clearing cutouts.
        out1 = self.tool("set_board_outline", {
            "rect": [0, 0, 50, 40],
            "cutouts": [{"rect": [10, 10, 20, 20]}, [[25, 10], [35, 10], [30, 20]]],
            "mode": "write",
        })
        self.assertEqual(out1["cutouts"], 2)
        board1 = self.tool("inspect_board")
        self.assertEqual(len(board1["board_shape"]["cutout_polygons"]), 2)
        # Update cutouts while preserving existing outer outline.
        out2 = self.tool("set_board_outline", {
            "cutouts": [[{"kind": "arc", "c": [25, 20], "r": 3, "start": 0, "end": 180, "ccw": True},
                         {"kind": "arc", "c": [25, 20], "r": 3, "start": 180, "end": 360, "ccw": True}]],
            "mode": "write",
        })
        self.assertEqual(out2["cutouts"], 1)
        self.assertEqual((out2["width"], out2["height"]), (50, 40))
        board2 = self.tool("inspect_board")
        self.assertGreater(len(board2["board_shape"]["cutout_polygons"][0]), 8)
        # Clear cutouts cleanly.
        out3 = self.tool("set_board_outline", {"cutouts": [], "replace_cutouts": True, "mode": "write"})
        self.assertEqual(out3["cutouts"], 0)
        # Corners alone keep the shape: one chamfer by its point, then fillets on the rest; arc corners are skipped.
        out4 = self.tool("set_board_outline", {"corners": [{"style": "chamfer", "size": 2, "at": [50, 40]}], "mode": "write"})
        self.assertEqual([c["at"] for c in out4["corners"]["applied"]], [[50, 40]])
        self.assertEqual((out4["width"], out4["height"]), (50, 40))
        out5 = self.tool("set_board_outline", {"corners": [{"style": "radius", "size": 3}], "mode": "write"})
        self.assertEqual(len(out5["corners"]["applied"]), 5)
        self.assertIn("already smooth", self.tool("set_board_outline", {"corners": [{"style": "radius", "size": 1}], "mode": "write"}, error=True))
        # Vertex indices in one list all name the outline as given: vertices 0 and 2 of a rectangle are opposite corners.
        self.tool("set_board_outline", {"rect": [0, 0, 50, 40], "mode": "write"})
        out6 = self.tool("set_board_outline", {"corners": [{"style": "chamfer", "size": 2, "vertex": 0}, {"style": "chamfer", "size": 2, "vertex": 2}], "mode": "write"})
        (x0, y0), (x2, y2) = [c["at"] for c in out6["corners"]["applied"]]
        self.assertEqual((abs(x2 - x0), abs(y2 - y0)), (50, 40))
        # Reject unclosed contour ring and cutout outside outer bounds.
        self.assertIn("closed ring", self.tool("set_board_outline", {
            "contour": [{"kind": "line", "a": [0, 0], "b": [10, 0]}, {"kind": "line", "a": [10, 0], "b": [10, 10]}],
            "mode": "write",
        }, error=True))
        self.assertIn("outside the board outline bounds", self.tool("set_board_outline", {
            "rect": [0, 0, 50, 40],
            "cutouts": [{"rect": [45, 10, 60, 20]}],
            "mode": "write",
        }, error=True))
        # Stale boardShape with cutouts does not block setting a fresh rect outline without replace_cutouts.
        stale_design = read_design(self.path)
        stale_pcb = next(d for d in stale_design["documents"] if d["kind"] == "pcb")
        stale_pcb["boardShape"] = {
            "version": 1,
            "contour": [{"kind": "line", "a": [0, 0], "b": [10, 0]}, {"kind": "line", "a": [10, 0], "b": [10, 10]},
                        {"kind": "line", "a": [10, 10], "b": [0, 10]}, {"kind": "line", "a": [0, 10], "b": [0, 0]}],
            "cutouts": [[{"kind": "line", "a": [2, 2], "b": [4, 2]}, {"kind": "line", "a": [4, 2], "b": [4, 4]},
                         {"kind": "line", "a": [4, 4], "b": [2, 4]}, {"kind": "line", "a": [2, 4], "b": [2, 2]}]],
            "sig": "stale-sig",
        }
        write_design(self.path, stale_design)
        self.tool("set_board_outline", {"rect": [0, 0, 50, 40], "mode": "write"})

        # 2. add_items: arc track auto-derives points, strict hints & unknown keys fire, empty part.ref succeeds.
        pcb_id = board1["document_id"]
        arc_res = self.tool("run_command", {
            "command": "add_items", "mode": "write",
            "args": {"document_id": pcb_id,
                     "items": [{"kind": "track", "layer": "Top", "width": 0.25, "net": "GND",
                                "arc": {"kind": "arc", "c": [15, 15], "r": 5, "start": 0, "end": 90, "ccw": True}}]},
        })
        arc_item = self.tool("inspect_item", {"item_id": arc_res["untrusted_design_text"]["added"][0]})["item"]
        self.assertGreaterEqual(len(arc_item["points"]), 3)
        any_def = next(d["def"] for d in self.tool("list_components")["items"])
        empty_ref = self.tool("run_command", {
            "command": "add_items", "mode": "write",
            "args": {"document_id": pcb_id, "items": [{"kind": "part", "x": 5, "y": 5, "def": any_def, "ref": "", "value": ""}]},
        })
        self.assertEqual(len(empty_ref["untrusted_design_text"]["added"]), 1)
        for bad_item, needle in (
            ({"kind": "via", "x": 5, "y": 5, "diameter": 0.6, "layers": ["Top", "Bottom"]}, "fromLayer"),
            ({"kind": "label", "x": 5, "y": 5, "text": "HI", "height": 1.2}, "size"),
            ({"kind": "track", "points": [[0, 0], [5, 0]], "bulge": 0.5}, "arc:"),
            ({"kind": "graphic", "points": [[0, 0], [5, 0]], "isKeepout": True}, "keepout: true"),
            ({"kind": "via", "x": 5, "y": 5, "diameter": 0}, "diameter > 0"),
            ({"kind": "via", "x": 5, "y": 5, "diameter": 0.6, "drillSize": 0.3}, "unknown key: drillSize"),
            ({"kind": "graphic", "points": [[0, 0], [5, 0]], "keepoutRestriction": 31}, "unknown key: keepoutRestriction"),
            ({"kind": "part", "x": 5, "y": 5, "def": any_def, "ref": "U9", "value": "X", "pin_nets": {"1": "GND"}}, "unknown key: pin_nets"),
        ):
            err = self.tool("run_command", {"command": "add_items", "args": {"document_id": pcb_id, "items": [bad_item]}}, error=True)
            self.assertIn(needle, err)

        # 3. create_symbol with custom shapes, pin flags, footprint_name without cloning, and inferred multi-gate parts.
        sym = self.tool("create_symbol", {
            "name": "CustomGate", "prefix": "U", "footprint_name": "SOIC-8",
            "shapes": [{"kind": "path", "points": [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], "closed": True, "fill": True}],
            "pins": [
                {"number": "1", "name": "CLK", "type": "input", "x": -10.16, "y": 0, "orientation": "left", "length": 5.08, "clock": True, "hideNumber": True},
                {"number": "2", "name": "nQ", "type": "output", "x": 10.16, "y": 0, "orientation": 0, "length": 5.08, "inverted": True, "hideName": True},
            ],
            "mode": "write",
        })
        self.assertEqual(sym["footprint_name"], "SOIC-8")
        defn = self.tool("inspect_library_def", {"def_id": sym["def_id"]})["definition"]
        self.assertEqual(defn["footprintName"], "SOIC-8")
        self.assertNotIn("footprint", defn)
        self.assertTrue(defn["symbol"]["pins"][0]["clock"])
        self.assertTrue(defn["symbol"]["pins"][0]["hideNumber"])
        self.assertTrue(defn["symbol"]["pins"][1]["inverted"])
        self.assertTrue(defn["symbol"]["pins"][1]["hideName"])
        mg_sym = self.tool("create_symbol", {
            "name": "MultiGateShaped", "prefix": "U",
            "shapes": [{"kind": "path", "points": [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], "closed": True, "fill": True}],
            "pins": [
                {"number": "1", "name": "A1", "side": "left", "part": 1},
                {"number": "2", "name": "A2", "side": "left", "part": 2},
            ],
            "mode": "write",
        })
        self.assertEqual(self.tool("inspect_library_def", {"def_id": mg_sym["def_id"]})["definition"]["symbol"]["parts"], 2)

        # 4. propose_rule_change with camelCase scope aliases and error on unknown selector kind.
        self.tool("propose_rule_change", {"changes": [{"action": "set_net_class", "name": "Power", "nets": ["GND"]}], "mode": "write"})
        rc = self.tool("propose_rule_change", {
            "changes": [{"action": "add", "type": "width", "name": "PowerWidth",
                         "set": {"scope": {"kind": "netClass", "value": "Power"}, "min": 0.4, "preferred": 0.5, "max": 1.0}}],
            "mode": "write",
        })
        self.assertEqual(rc["changes"], 1)
        rules = [r for r in self.tool("list_rules", {"type": "width"})["items"] if r["name"] == "PowerWidth"]
        self.assertEqual(len(rules), 1)
        self.assertEqual(rules[0]["scope"]["source"], 'object in class "Power"')
        self.tool("list_rules", {"type": "width", "query": "PowerWidth"}, error=True)
        bad_scope = self.tool("propose_rule_change", {
            "changes": [{"action": "add", "type": "width", "set": {"scope": {"kind": "bogusKind", "value": "X"}}}],
        }, error=True)
        self.assertIn("Valid selector kinds", bad_scope)

        # 5. pipeline with newly registered STEP_TOOLS.
        pipe = self.tool("pipeline", {"steps": [
            {"tool": "dfm_check", "args": {}},
            {"tool": "check", "args": {"limit": 5}},
            {"tool": "list_insights", "args": {}},
            {"tool": "constraints", "args": {"action": "list"}},
            {"tool": "signals", "args": {"action": "list"}},
            {"tool": "waivers", "args": {"action": "list"}},
            {"tool": "mcad_status", "args": {}},
            {"tool": "add_library_part", "args": {"def": "starter-led-0603"}},
        ]})
        self.assertEqual(len(pipe["steps"]), 8)
        self.assertTrue(pipe["steps"][-1]["result"]["added"])

    def test_tool_and_command_names_mixed_up(self):
        # run_command naming a tool (the server's own or an automation one), and a pipeline step naming a command as its tool
        # or a tool as its command, are refused with what the name is instead of the list of every name.
        self.start_server()
        self.initialize()
        for name in ("list_items", "inspect_item", "open_project", "run_drc"):
            refused = self.tool("run_command", {"command": name, "args": {}}, error=True)
            self.assertIn('command "%s": %s is a tool, not a command' % (name, name), refused)
        step = self.tool("pipeline", {"steps": [{"tool": "select", "args": {"kinds": ["wires"]}}]}, error=True)
        self.assertIn('steps[0].tool "select" is a command, not a tool: give it as {"tool": "run_command", "args": {"command": "select", "args": {...}}}', step)
        for name, where in (("run_drc", "give it as the step's tool"), ("list_items", "call it directly")):
            nested = self.tool("pipeline", {"steps": [{"tool": "run_command", "args": {"command": name, "args": {}}}]}, error=True)
            self.assertIn('steps[0].args.command "%s": %s is a tool, not a command: %s' % (name, name, where), nested)

    def test_run_command_new_ids_and_refusal_hints(self):
        self.start_server("--allow-write")
        self.initialize()
        uuid7 = r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"

        def run(command, args, error=False):
            return self.tool("run_command", {"command": command, "args": args, "mode": "write"}, error=error, timeout=60)

        # IDs the server generated are trusted, at the top level; the old fields stay, and an ID the caller chose is not among them.
        added = run("add_items", {"document_id": "pcb", "items": [{"kind": "via", "x": 5, "y": 5, "diameter": 0.6, "drill": 0.3},
                                                                  {"kind": "via", "x": 8, "y": 5, "diameter": 0.6, "drill": 0.3, "id": "my-via"}]})
        self.assertEqual(added["untrusted_design_text"]["added"][1], "my-via")
        self.assertEqual(added["ids"], added["untrusted_design_text"]["added"][:1])
        self.assertRegex(added["ids"][0], uuid7)
        dup = run("duplicate", {"document_id": "pcb", "ids": added["ids"]})
        self.assertEqual((dup["added"], dup["ids"]), (1, [x["id"] for x in dup["untrusted_design_text"]["items"]]))
        self.assertRegex(dup["ids"][0], uuid7)
        generic = self.tool("place_generic_part", {"family": "resistor", "x": 50.8, "y": 50.8, "mode": "write"}, timeout=60)
        self.assertEqual(generic["part_id"], generic["untrusted_design_text"]["part_id"])
        # Refusals name the field, the kind's fields and the near miss.
        hole = run("add_items", {"document_id": "pcb", "items": [{"kind": "via", "x": 1, "y": 1, "diameter": 0.6, "hole": 0.3}]}, error=True)
        for needle in ("items[0].hole", "drill?", "fromLayer"):
            self.assertIn(needle, hole)
        text = run("add_items", {"document_id": "pcb", "items": [{"kind": "text", "x": 1, "y": 1, "text": "A"}]}, error=True)
        self.assertIn("items[0].kind \"text\": use kind label", text)
        ref = run("edit_components", {"changes": [{"ref": "R1", "dnp": True}]}, error=True)
        self.assertIn("ref renames", ref)
        self.assertIn("designator selects", ref)
        self.assertIn("list_commands is a tool", self.tool("run_command", {"command": "list_commands"}, error=True))

    def test_off_grid_schematic_edits_warn(self):
        # Exact mm is kept (no snapping), with a warning naming what is off the sheet grid, as ERC's offGrid check finds it.
        self.start_server("--allow-write")
        self.initialize()

        def run(command, args):
            return self.tool("run_command", {"command": command, "args": args, "mode": "write"}, timeout=60)

        on = run("add_items", {"document_id": "sch", "items": [{"kind": "netlabel", "x": 2.54, "y": 2.54, "text": "ON"}]})
        self.assertNotIn("warnings", on["untrusted_design_text"])
        off = run("add_items", {"document_id": "sch", "items": [{"kind": "netlabel", "x": 1, "y": 2.54, "text": "OFF"}]})
        self.assertIn("off the 1.27 mm grid of Analog front end: netlabel OFF at 1, 2.54", off["untrusted_design_text"]["warnings"][0])
        moved = run("edit_components", {"document_id": "sch", "changes": [{"designator": "R2", "x": 100.1}]})
        self.assertIn("R2 pin", moved["untrusted_design_text"]["warnings"][0])
        part = next(i for d in read_design(self.path)["documents"] if d["kind"] == "schematic" for i in d["items"] if i.get("ref") == "R2")
        self.assertEqual(part["x"], 100.1)

    def test_add_items_layer_keys(self):
        # Only a key the board plots is stored: a display or Altium name maps to its key, anything else is refused.
        self.start_server("--allow-write")
        self.initialize()

        def add(items, error=False):
            return self.tool("run_command", {"command": "add_items", "args": {"document_id": "pcb", "items": items}, "mode": "write"}, error=error, timeout=60)

        line = {"kind": "graphic", "points": [[1, 1], [4, 1]], "width": 0.2}
        add([dict(line, layer="Top paste")])
        mapped = add([dict(line, layer="Top Paste"), {"kind": "pad", "x": 6, "y": 6, "w": 3, "h": 3, "drill": 2.5, "layer": "Multi-Layer"},
                      {"kind": "track", "points": [[1, 2], [4, 2]], "width": 0.2, "layer": "top"}])
        self.assertEqual(mapped["untrusted_design_text"]["layers"], [{"item": 0, "given": "Top Paste", "layer": "Top paste"},
                                                                     {"item": 1, "given": "Multi-Layer", "layer": "Multi"},
                                                                     {"item": 2, "given": "top", "layer": "Top"}])
        stored = {i["id"]: i.get("layer") for d in read_design(self.path)["documents"] if d["kind"] == "pcb" for i in d["items"]}
        self.assertEqual([stored[i] for i in mapped["ids"]], ["Top paste", "Multi", "Top"])
        nonsense = add([dict(line, layer="Nonsense layer")], error=True)
        for needle in ("items[0].layer", "Nonsense layer", "Top paste", "Bottom silk", "Mechanical"):
            self.assertIn(needle, nonsense)
        self.assertIn("items[0].layer", add([dict(line, layer="Inner 5")], error=True))

    def test_query_refuses_unknown_fields(self):
        self.start_server()
        self.initialize()
        # Properties the pad rows carry (number, shape) read as before, besides the declared fields.
        pads = self.tool("query", {"query": 'pad where component = "C1"', "document_id": "pcb", "fields": ["x", "rotation", "number", "shape"]}, timeout=60)
        self.assertEqual(pads["count"], 2)
        self.assertTrue(all("number" in r["fields"] and r["fields"]["shape"] == "roundrect" for r in pads["untrusted_design_text"]["rows"]))
        # A name that matches nothing is refused as every query error is: no rows, status error and a diagnostic naming the fields.
        refused = self.tool("query", {"query": 'pad where component = "C1"', "document_id": "pcb", "fields": ["x", "rotaton"]}, timeout=60)
        self.assertEqual((refused["complete"], refused["untrusted_design_text"]["status"]), (False, "error"))
        for needle in ('"rotaton"', "rotation", "width", "shape"):
            self.assertIn(needle, refused["untrusted_design_text"]["diagnostic"]["message"])

    def test_edit_components_designator_height_and_visibility(self):
        # R2 has no placed designator: the height keeps it drawn, its position seeded from where the board draws it now.
        # C1's placed designator keeps its position and angle.
        design = read_design(self.path)
        parts = {i["ref"]: i for d in design["documents"] if d["kind"] == "pcb" for i in d["items"] if i.get("kind") == "part"}
        self.assertNotIn("designator", parts["R2"])
        parts["C1"]["designator"] = {"x": 0.5, "y": -2, "angle": 90, "height": 0.8}
        write_design(self.path, design)
        self.start_server("--allow-write")
        self.initialize()
        done = self.tool("run_command", {"command": "edit_components", "mode": "write", "args": {
            "document_id": "pcb", "changes": [{"designator": "R2", "designator_height": 1.2, "show_ref": False}, {"designator": "C1", "designator_height": 1}]}}, timeout=60)
        self.assertEqual(done["count"], 2)
        parts = {i["ref"]: i for d in read_design(self.path)["documents"] if d["kind"] == "pcb" for i in d["items"] if i.get("kind") == "part"}
        part = parts["R2"]
        self.assertEqual((part["designator"]["height"], part["showRef"]), (1.2, False))
        self.assertTrue(all(isinstance(part["designator"].get(k), (int, float)) for k in ("x", "y", "angle")), part["designator"])
        self.assertEqual(parts["C1"]["designator"], {"x": 0.5, "y": -2, "angle": 90, "height": 1})
        refused = self.tool("run_command", {"command": "edit_components", "mode": "write", "args": {
            "document_id": "sch", "changes": [{"designator": "R2", "designator_height": 1.2}]}}, error=True, timeout=60)
        self.assertIn("changes[0].designator_height", refused)
        self.assertIn("PCB", refused)
        # Issue #918: refAt warns when shadowed by an explicit designator; designator_placement moves it through Format 2.0.
        shadowed = self.tool("run_command", {"command": "edit_components", "mode": "plan", "args": {
            "document_id": "pcb", "changes": [{"designator": "C1", "refAt": [0, 10.5]}]}}, timeout=60)
        self.assertTrue(any("shadowed" in w and "designator_placement" in w for w in shadowed["untrusted_design_text"]["warnings"]))
        moved = self.tool("run_command", {"command": "edit_components", "mode": "write", "args": {
            "document_id": "pcb", "changes": [{"designator": "C1", "designator_placement": {"x": 0, "y": 10.5}}]}}, timeout=60)
        self.assertNotIn("warnings", moved.get("untrusted_design_text", {}))
        parts = {i["ref"]: i for d in read_design(self.path)["documents"] if d["kind"] == "pcb" for i in d["items"] if i.get("kind") == "part"}
        self.assertEqual(parts["C1"]["designator"], {"x": 0, "y": 10.5, "angle": 90, "height": 1})

    def test_listed_item_of_every_kind_adds_back_unchanged(self):
        # A read gives model fields only and add_items takes every persisted one: one listed object of each kind,
        # without its id, plans cleanly. The sample gains the fields and kinds it lacks (an image needs a staged asset).
        design = read_design(self.path)
        pcb = next(d for d in design["documents"] if d["kind"] == "pcb")
        sch = next(d for d in design["documents"] if d["kind"] == "schematic")
        pcb_part = next(i for i in pcb["items"] if i["kind"] == "part")
        pcb_part.update(showRef=False, showValue=True, designator={"x": 0, "y": -2, "angle": 0, "height": 1})
        next(i for i in sch["items"] if i["kind"] == "part")["channelGroup"] = "bank"
        next(i for i in pcb["items"] if i["kind"] == "polygon")["width"] = 0.25
        track = next(i for i in pcb["items"] if i["kind"] == "track")
        pcb["items"].append({"id": "drop", "kind": "graphic", "layer": track.get("layer", "Top"), "net": track.get("net"),
                             "points": [[0, 0], [1, 0], [0, 1]], "closed": True, "fill": True, "width": 0, "teardrop": True,
                             "teardropTrack": track["id"], "teardropAnchor": "pad", "groupId": "teardrop:pad",
                             "teardropStyle": {"style": "curved", "length": 1, "width": 1}})
        write_design(self.path, design)
        self.start_server("--allow-write")
        self.initialize()
        created = {sch["id"]: [
            {"kind": "power", "x": 10, "y": 10, "text": "VCC"}, {"kind": "port", "x": 12, "y": 10, "text": "P1"},
            {"kind": "offsheet", "x": 14, "y": 10, "text": "O1"}, {"kind": "sheetsymbol", "x": 30, "y": 30, "w": 20, "h": 10, "name": "S1"},
            {"kind": "bus", "points": [[0, 40], [20, 40]]}, {"kind": "busentry", "x": 5, "y": 40}, {"kind": "noerc", "x": 16, "y": 10},
            {"kind": "textframe", "x": 50, "y": 50, "w": 20, "h": 10, "text": "note"}, {"kind": "graphic", "points": [[0, 70], [10, 70]]},
            {"kind": "directive", "x": 20, "y": 70, "directiveKind": "netClass", "netClass": "PWR"},
            {"kind": "compilemask", "x": 60, "y": 0, "w": 5, "h": 5}, {"kind": "blanket", "x": 70, "y": 0, "w": 5, "h": 5},
            {"kind": "signalharness", "points": [[0, 80], [10, 80]]}, {"kind": "harnessconnector", "x": 20, "y": 80, "w": 5, "h": 10},
        ], pcb["id"]: [{"kind": "via", "x": 7, "y": 7, "diameter": 0.6, "drill": 0.3}]}
        for doc_id, items in created.items():
            self.tool("run_command", {"command": "add_items", "mode": "write", "args": {"document_id": doc_id, "items": items}})
        refused, kinds = [], set()
        for doc_id in created:
            first, offset = {}, 0
            while offset is not None:
                listed = self.tool("list_items", {"document_id": doc_id, "limit": 200, "offset": offset})
                for item in listed["items"]:
                    first.setdefault(item["kind"], item)
                offset = listed["next_offset"]
            for kind, item in first.items():
                kinds.add(kind)
                back = {k: v for k, v in item.items() if k != "id"}
                result = self.request("tools/call", {"name": "run_command", "arguments": {
                    "command": "add_items", "mode": "plan", "args": {"document_id": doc_id, "items": [back]}}})["result"]
                if result["isError"]:
                    refused.append(result["content"][0]["text"])
        self.assertEqual("\n".join(refused), "")
        self.assertTrue({"track", "via", "pad", "polygon", "part", "label", "graphic", "wire", "junction", "netlabel", "power", "port", "offsheet",
                         "sheetsymbol", "bus", "busentry", "noerc", "textframe", "directive", "compilemask", "blanket",
                         "signalharness", "harnessconnector"} <= kinds, kinds)

    def test_polish_validation_roundtrip_and_edit_components(self):
        self.start_server("--allow-write")
        self.initialize()
        docs = self.tool("list_documents")["documents"]
        pcb = next(d for d in docs if d["kind"] == "pcb")
        sch = next(d for d in docs if d["kind"] == "schematic")

        # 1. Property-level validation on core TOOLS.
        bad_def = self.tool("inspect_library_def", {"id": "r"}, error=True)
        self.assertIn("id", bad_def)
        self.assertNotEqual(bad_def, "Unknown tool or invalid arguments.")
        bad_comp = self.tool("inspect_component", {"id": "c1"}, error=True)
        self.assertIn("id", bad_comp)
        bad_unknown = self.request("tools/call", {"name": "no_such_tool", "arguments": {}})["result"]
        self.assertTrue(bad_unknown["isError"])
        self.assertEqual(bad_unknown["structuredContent"]["error"]["code"], "unknown_tool")

        # 2. inspect_component with document_id (ID and case-insensitive name).
        pcb_parts = self.tool("list_components", {"document_id": pcb["id"]})["items"]
        sch_parts = self.tool("list_components", {"document_id": sch["id"]})["items"]
        res_by_id = self.tool("inspect_component", {"component_id": pcb_parts[0]["id"], "document_id": pcb["id"]})
        self.assertEqual(res_by_id["document"], pcb["id"])
        res_by_name = self.tool("inspect_component", {"component_id": sch_parts[0]["id"], "document_id": sch["name"].lower()})
        self.assertEqual(res_by_name["document"], sch["id"])
        self.tool("inspect_component", {"component_id": pcb_parts[0]["id"], "document_id": sch["id"]}, error=True)

        # 3. add_document case-insensitive duplicate guard.
        dup_msg = self.tool("run_command", {"command": "add_document", "args": {"kind": "schematic", "name": sch["name"].lower()}}, error=True)
        self.assertIn("already named", dup_msg)

        # 4. add_items round-trip keys + polygon fill -> fillMode normalization.
        lib_def = self.tool("list_library")["items"][0]["id"]
        pcb_added = self.tool("run_command", {
            "command": "add_items",
            "mode": "write",
            "args": {
                "document_id": pcb["id"],
                "items": [
                    {"kind": "via", "x": 15, "y": 15, "diameter": 0.6, "drill": 0.3, "maskExpansion": 0.05, "shape": "round", "ipcSides": 8},
                    {"kind": "pad", "x": 18, "y": 15, "w": 1.2, "h": 0.8, "maskExpansion": 0.05, "pasteExpansion": -0.02},
                    {"kind": "polygon", "points": [[0, 0], [5, 0], [5, 5], [0, 5]], "layer": "Top", "fill": "hatched"},
                    {"kind": "part", "def": lib_def, "x": 22, "y": 15, "ref": "R99", "value": "4k7", "link": "L99", "refAt": [0, -2], "valueAt": [0, 2]},
                ],
            },
        })
        added_ids = pcb_added["untrusted_design_text"]["added"]
        poly = self.tool("inspect_item", {"document_id": pcb["id"], "item_id": added_ids[2]})["item"]
        self.assertEqual(poly["fillMode"], "hatched")
        self.assertNotIn("fill", poly)
        part_item = self.tool("inspect_item", {"document_id": pcb["id"], "item_id": added_ids[3]})["item"]
        self.assertEqual(part_item["link"], "L99")
        self.assertEqual(part_item["refAt"], [0, -2])

        sch_added = self.tool("run_command", {
            "command": "add_items",
            "mode": "write",
            "args": {
                "document_id": sch["id"],
                "items": [{"kind": "netlabel", "x": 10, "y": 10, "text": "TEST_SIG", "size": 2.0, "justify": "left"}],
            },
        })
        nl = self.tool("inspect_item", {"document_id": sch["id"], "item_id": sch_added["untrusted_design_text"]["added"][0]})["item"]
        self.assertEqual(nl["size"], 2.0)

        # 5. edit_components: plan, locked refusal, include_locked, proposal, write, pipeline.
        self.tool("run_command", {"command": "set_locked", "mode": "write", "args": {"document_id": pcb["id"], "ids": [added_ids[3]], "locked": True}})
        locked_err = self.tool("run_command", {
            "command": "edit_components",
            "args": {"document_id": pcb["id"], "changes": [{"component_id": added_ids[3], "value": "10k", "x": 10}]},
        }, error=True)
        self.assertIn("locked", locked_err.lower())

        planned = self.tool("run_command", {
            "command": "edit_components",
            "mode": "plan",
            "args": {"document_id": pcb["id"], "include_locked": True, "changes": [{"designator": "R99", "value": "10k", "dnp": True}]},
        })
        self.assertEqual(planned["mode"], "plan")
        self.assertEqual(planned["count"], 1)
        self.assertEqual(self.tool("inspect_item", {"document_id": pcb["id"], "item_id": added_ids[3]})["item"]["value"], "4k7")

        prop = self.tool("run_command", {
            "command": "edit_components",
            "mode": "proposal",
            "args": {"document_id": pcb["id"], "include_locked": True, "changes": [{"component_id": added_ids[3], "value": "10k", "parameters": {"MPN": "RC0603"}}]},
        })
        self.assertTrue(Path(prop["proposal_file"]).is_file())

        written = self.tool("run_command", {
            "command": "edit_components",
            "mode": "write",
            "args": {"document_id": pcb["id"], "include_locked": True, "changes": [{"designator": "R99", "value": "22k", "dnp": True, "parameters": {"Tolerance": "1%"}}]},
        })
        self.assertEqual(written["count"], 1)
        updated_part = self.tool("inspect_item", {"document_id": pcb["id"], "item_id": added_ids[3]})["item"]
        self.assertEqual(updated_part["value"], "22k")
        self.assertTrue(updated_part["dnp"])
        self.assertEqual(updated_part["parameters"]["Tolerance"], "1%")

        pipe_edit = self.tool("pipeline", {
            "mode": "write",
            "steps": [{"tool": "run_command", "args": {"command": "edit_components", "args": {"document_id": pcb["id"], "include_locked": True, "changes": [{"component_id": added_ids[3], "value": "33k"}]}}}],
        })
        self.assertEqual(pipe_edit["steps"][0]["result"]["untrusted_design_text"]["updated"][0]["value"], "33k")


if __name__ == "__main__":
    unittest.main()
