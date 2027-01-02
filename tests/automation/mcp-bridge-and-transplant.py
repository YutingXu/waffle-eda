"""End-to-end MCP & CLI tests for the Altium/KiCad bridge, workspace multi-project access,
round-trip safety boundaries, and cross-project evaluation-kit layout block transplant."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
from native_sample import ensure_native_host, write_design, saved

SERVER = ROOT / "mcp/server.py"
FIXTURES = ROOT / "tests/fixtures"


def rpc(method, params, seq=None):
    msg = {"jsonrpc": "2.0", "method": method, "params": params}
    if seq is not None:
        msg["id"] = seq
    return json.dumps(msg) + "\n"


class McpClient:
    """Long-lived MCP stdio client for multi-call workflow tests."""

    def __init__(self, project, *flags, capabilities=None, client_roots=None):
        cmd = [sys.executable, "-B", str(SERVER)]
        if project is not None:
            cmd.extend(["--project", str(project)])
        cmd.extend(flags)
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True,
        )
        self.seq = 0
        self.notifications = []
        self.server_requests = []
        self.client_roots = list(client_roots) if client_roots is not None else None
        init_params = {"protocolVersion": "2025-11-25"}
        if capabilities is not None:
            init_params["capabilities"] = capabilities
        init = self.request("initialize", init_params)
        assert "result" in init, init
        self.init_result = init["result"]

    def notify(self, method, params=None):
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    def _reply_server_request(self, msg):
        self.server_requests.append(msg)
        if msg.get("method") == "roots/list":
            roots = self.client_roots or []
            resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"roots": roots}}
        else:
            resp = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "Method not found"}}
        self.proc.stdin.write(json.dumps(resp) + "\n")
        self.proc.stdin.flush()

    def request(self, method, params):
        self.seq += 1
        target_id = self.seq
        self.proc.stdin.write(rpc(method, params, target_id))
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            assert line, "MCP server exited: " + self.proc.stderr.read()
            msg = json.loads(line)
            if "method" in msg and "id" not in msg:
                self.notifications.append(msg)
                continue
            if "method" in msg and "id" in msg:
                self._reply_server_request(msg)
                continue
            assert msg["id"] == target_id, f"unexpected response id {msg['id']} != {target_id}: {msg}"
            return msg

    def drain_notifications(self):
        # Issue a lightweight ping so any pending server notification written after the prior response is collected.
        self.request("ping", {})
        out = list(self.notifications)
        self.notifications.clear()
        return out

    def tool(self, name, args=None, *, expect_error=False):
        reply = self.request("tools/call", {"name": name, "arguments": args or {}})["result"]
        if expect_error:
            assert reply["isError"], f"expected error from {name}, got: {reply['content'][0]['text'][:300]}"
            return reply["structuredContent"]["error"]
        assert not reply["isError"], f"unexpected error from {name}: {reply['content'][0]['text'][:400]}"
        return json.loads(reply["content"][0]["text"])

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()
        self.proc.stderr.close()


def make_target_project(folder):
    """Create a 2-layer native Format 2.0 target project with ECO-placed footprints."""
    project = {
        "format": "atrium",
        "version": 1,
        "name": "TargetBoard",
        "library": [
            {
                "id": "def-ic", "name": "SOIC-4", "prefix": "U", "value": "BUCK_IC",
                "symbol": {
                    "shapes": [{"kind": "path", "closed": True, "points": [[-5, -5], [5, -5], [5, 5], [-5, 5]]}],
                    "pins": [
                        {"number": "1", "name": "VIN", "x": -7.62, "y": -2.54, "type": "power"},
                        {"number": "2", "name": "GND", "x": -7.62, "y": 2.54, "type": "power"},
                        {"number": "3", "name": "SW", "x": 7.62, "y": -2.54, "type": "output"},
                        {"number": "4", "name": "RF", "x": 7.62, "y": 2.54, "type": "io"},
                    ],
                },
                "footprint": {
                    "name": "SOIC-4",
                    "shapes": [{"kind": "path", "layer": "Top Silk", "width": 0.15, "closed": True, "points": [[-2, -2], [2, -2], [2, 2], [-2, 2]]}],
                    "pads": [
                        {"number": "1", "x": -1.5, "y": -1, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                        {"number": "2", "x": -1.5, "y": 1, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                        {"number": "3", "x": 1.5, "y": -1, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                        {"number": "4", "x": 1.5, "y": 1, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                    ],
                },
            },
            {
                "id": "def-r", "name": "R0603", "prefix": "R", "value": "10k",
                "symbol": {
                    "shapes": [{"kind": "path", "closed": True, "points": [[-2.54, -1.27], [2.54, -1.27], [2.54, 1.27], [-2.54, 1.27]]}],
                    "pins": [
                        {"number": "1", "name": "1", "x": -5.08, "y": 0, "type": "passive"},
                        {"number": "2", "name": "2", "x": 5.08, "y": 0, "type": "passive"},
                    ],
                },
                "footprint": {
                    "name": "R0603",
                    "shapes": [{"kind": "path", "layer": "Top Silk", "width": 0.12, "closed": True, "points": [[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]]}],
                    "pads": [
                        {"number": "1", "x": -0.8, "y": 0, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                        {"number": "2", "x": 0.8, "y": 0, "w": 0.8, "h": 0.8, "shape": "rect", "layer": "Top"},
                    ],
                },
            },
        ],
        "documents": [
            {"id": "sch-1", "kind": "schematic", "name": "Main", "grid": 2.54, "outline": [], "notes": [], "items": []},
            {
                "id": "pcb-1", "kind": "pcb", "name": "Board", "grid": 0.5,
                "outline": [[0, 0], [100, 0], [100, 80], [0, 80]],
                "notes": [],
                "stackup": {
                    "version": 1,
                    "layers": [
                        {"type": "Overlay", "name": "Top Overlay", "material": "", "thickness": 0},
                        {"type": "Solder Mask", "name": "Top Solder", "material": "Solder Resist", "thickness": 0.015, "dk": 3.5},
                        {"type": "Signal", "name": "Top Layer", "material": "Copper", "thickness": 0.035, "key": "Top"},
                        {"type": "Dielectric", "name": "Core", "material": "FR-4", "thickness": 1.5, "dielectric": "Core", "dk": 4.8, "df": 0.02},
                        {"type": "Signal", "name": "Bottom Layer", "material": "Copper", "thickness": 0.035, "key": "Bottom"},
                        {"type": "Solder Mask", "name": "Bottom Solder", "material": "Solder Resist", "thickness": 0.015, "dk": 3.5},
                        {"type": "Overlay", "name": "Bottom Overlay", "material": "", "thickness": 0},
                    ],
                    "drillPairs": [],
                },
                "items": [
                    {"id": "p-u4", "kind": "part", "def": "def-ic", "ref": "U4", "value": "BUCK_IC", "x": 10, "y": 10, "angle": 0,
                     "pinNets": {"1": "+24V", "2": "GND", "3": "BUCK_SW", "4": "RF_OUT"}},
                    {"id": "p-r9", "kind": "part", "def": "def-r", "ref": "R9", "value": "10k", "x": 85, "y": 65, "angle": 0,
                     "pinNets": {"1": "+24V", "2": "GND"}},
                    {"id": "p-r10", "kind": "part", "def": "def-r", "ref": "R10", "value": "10k", "x": 85, "y": 55, "angle": 0,
                     "pinNets": {"1": "+24V", "2": "GND"}},
                ],
            },
        ],
    }
    return write_design(folder / "TargetBoard.waffle", project)


def write_4layer_kicad_eval_kit(folder):
    """Write a synthetic 4-layer KiCad eval kit (.kicad_pro + .kicad_pcb) with 0.12 mm prepreg and local pours."""
    folder.mkdir(parents=True, exist_ok=True)
    pro = {
        "meta": {"filename": "BuckEVM.kicad_pro", "version": 1},
        "board": {"design_settings": {"rules": {"min_clearance": 0.15, "min_track_width": 0.15}}},
        "net_settings": {
            "classes": [
                {"name": "Default", "clearance": 0.15, "track_width": 0.2, "via_diameter": 0.5, "via_drill": 0.25},
                {"name": "SW_PWR", "clearance": 0.25, "track_width": 0.6, "via_diameter": 0.6, "via_drill": 0.3},
            ],
            "netclass_assignments": {"SW": "SW_PWR", "VIN": "SW_PWR"},
        },
    }
    (folder / "BuckEVM.kicad_pro").write_text(json.dumps(pro, indent=2), encoding="utf-8")
    pcb = """(kicad_pcb (version 20240108) (generator pcbnew)
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.07))
      (layer "dielectric 1" (type "prepreg") (thickness 0.12) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.1) (material "FR4") (epsilon_r 4.6) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 3" (type "prepreg") (thickness 0.12) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.07))
    )
  )
  (net 0 "")
  (net 1 "VIN")
  (net 2 "PGND")
  (net 3 "SW")
  (net 4 "RF_TRACE")
  (gr_rect (start 0 0) (end 60 40) (stroke (width 0.1)) (layer "Edge.Cuts"))
  (footprint "Eval:SOIC-4" (layer "F.Cu") (at 20 20)
    (property "Reference" "U1")
    (property "Value" "TPS54302")
    (pad "1" smd rect (at -1.5 -1) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VIN"))
    (pad "2" smd rect (at -1.5 1) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "PGND"))
    (pad "3" smd rect (at 1.5 -1) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 3 "SW"))
    (pad "4" smd rect (at 1.5 1) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 4 "RF_TRACE"))
  )
  (footprint "Eval:C0603" (layer "F.Cu") (at 14 20)
    (property "Reference" "C1")
    (property "Value" "22uF")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VIN"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "PGND"))
  )
  (footprint "Eval:L_4X4" (layer "F.Cu") (at 28 20)
    (property "Reference" "L1")
    (property "Value" "4.7uH")
    (pad "1" smd rect (at -1.5 0) (size 0.9 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 3 "SW"))
    (pad "2" smd rect (at 1.5 0) (size 0.9 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 4 "RF_TRACE"))
  )
  (segment (start 13.2 20) (end 18.5 19) (width 0.3) (layer "F.Cu") (net 1))
  (segment (start 21.5 19) (end 26.5 20) (width 0.6) (layer "F.Cu") (net 3))
  (segment (start 21.5 21) (end 29.5 20) (width 0.21) (layer "F.Cu") (net 4))
  (via (at 20 22) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (zone (net 2) (net_name "PGND") (layer "In1.Cu")
    (connect_pads (clearance 0.2))
    (polygon (pts (xy 12 17) (xy 30 17) (xy 30 24) (xy 12 24)))
  )
)
"""
    (folder / "BuckEVM.kicad_pcb").write_text(pcb, encoding="utf-8")
    return folder / "BuckEVM.kicad_pro"


class McpBridgeAndTransplantTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ensure_native_host()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Path(tmp.name).resolve()

    def test_foreign_prjpcb_and_kicad_pro_auto_discover_and_inspect_directly(self):
        """Bound Altium .PrjPcb and KiCad .kicad_pro auto-discover companions and run inspection/DRC/render/round_trip without save-as."""
        # Copy real Altium PiDP11 project into temp workspace
        altium_dir = self.ws / "pidp11"
        altium_dir.mkdir()
        src = FIXTURES / "altium/pidp11-io-expander"
        for name in ("PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"):
            shutil.copyfile(src / name, altium_dir / name)

        client = McpClient(altium_dir / "PCB-PiDP11IOExpander.PrjPcb", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)
        self.assertTrue(client.init_result["capabilities"]["tools"]["listChanged"])

        # Tool listing exposes inspection/checks/render/round_trip, NOT edit tools!
        listed = {t["name"] for t in client.request("tools/list", {})["result"]["tools"]}
        for want in ("project_summary", "list_documents", "list_components", "list_source_rules",
                     "run_drc", "run_erc", "stackup_get", "impedance_plan", "show_picture", "round_trip_report",
                     "extract_layout_block", "open_project", "list_workspace_projects"):
            self.assertIn(want, listed)
        for forbidden in ("pour_polygons", "autoroute", "run_command", "transplant_layout_block", "propose_component_edits"):
            self.assertNotIn(forbidden, listed)

        # project_summary works directly in memory with auto-discovered SchDoc & PcbDoc
        summary = client.tool("project_summary")
        self.assertEqual(summary["source_bridge"]["translator"], "altium")
        self.assertEqual(sorted(summary["source_bridge"]["discovered_companions"]),
                         ["PiDP11IOExpander.PcbDoc", "PiDP11IOExpander.SchDoc"])
        pcb = next(d for d in summary["documents"] if d["kind"] == "pcb")
        self.assertEqual(pcb["source_rule_count"], 41)

        # list_source_rules, list_sheets, inspect_board, query, run_drc, render all work directly on the bound .PrjPcb!
        sheets = client.tool("list_sheets")
        self.assertGreaterEqual(len(sheets["sheets"]), 1)
        self.assertEqual(len(sheets["boards"]), 1)
        board_info = client.tool("inspect_board", {"document_id": pcb["id"]})
        self.assertEqual(board_info["document_id"], pcb["id"])
        qres = client.tool("query", {"query": "part", "document_id": pcb["id"], "limit": 5})
        self.assertGreater(len(qres["untrusted_design_text"]["rows"]), 0)
        rules = client.tool("list_source_rules", {"document_id": pcb["id"], "limit": 10})
        self.assertEqual(rules["source_rule_count"], 41)
        drc = client.tool("run_drc", {"document_id": pcb["id"], "limit": 5})
        self.assertGreater(drc["rules_checked"], 0)
        rendered = client.tool("render", {"document_id": pcb["id"], "width": 400})
        self.assertTrue(Path(rendered["path"]).is_file())
        self.assertTrue(rendered["path"].endswith(".svg"))

        # round_trip_report flags binary Altium vs ASCII export, reuses AtriumImportExport.summary, and writes NO files
        before_files = set(altium_dir.iterdir())
        rt = client.tool("round_trip_report")
        self.assertEqual(rt["target_format"], "altium")
        self.assertEqual(rt["boundary"]["edit_and_export_back"]["risk_level"], "high")
        self.assertFalse(rt["boundary"]["edit_and_export_back"]["safe_for_round_trip"])
        safe_ops = set(rt["boundary"]["safe_operations"])
        for op in ("project_summary", "list_components", "run_drc", "show_picture", "round_trip_report", "extract_layout_block"):
            self.assertIn(op, safe_ops)
        for non_safe in ("import_design", "export_design"):
            self.assertNotIn(non_safe, safe_ops)
        self.assertIsInstance(rt.get("import_summary"), dict)
        self.assertIsInstance(rt.get("export_summary"), dict)
        self.assertTrue({"kept", "converted", "lost"} <= set(rt["export_summary"].keys()))
        self.assertTrue(any("altium-source-copy" in rec for rec in rt["recommendations"]))
        self.assertEqual(set(altium_dir.iterdir()), before_files, "round_trip_report must not write files")

        # Edit tools are strictly refused on foreign sources
        err = client.tool("pour_polygons", {}, expect_error=True)
        self.assertEqual(err["code"], "read_only")

        # Now test auto-discovery on KiCad .kicad_pro via open_project in the SAME server process!
        kicad_dir = self.ws / "kicad-demo"
        kicad_dir.mkdir()
        ksrc = FIXTURES / "import"
        for name in ("demo.kicad_pro", "root.kicad_sch", "child.kicad_sch", "demo.kicad_pcb"):
            shutil.copyfile(ksrc / name, kicad_dir / name)

        opened = client.tool("open_project", {"path": "kicad-demo/demo.kicad_pro"})
        notes = client.drain_notifications()
        self.assertTrue(any(n.get("method") == "notifications/tools/list_changed" for n in notes), notes)
        self.assertEqual(opened["kind"], "foreign")
        self.assertEqual(opened["format"], "foreign:kicad")
        self.assertIn("demo.kicad_pcb", opened["source_bridge"]["source_files"])
        self.assertIn("root.kicad_sch", opened["source_bridge"]["source_files"])
        self.assertIn("child.kicad_sch", opened["source_bridge"]["source_files"])

        krt = client.tool("round_trip_report")
        self.assertEqual(krt["target_format"], "kicad")
        self.assertIn("export_fidelity", krt)
        self.assertIn("import_fidelity", krt)
        self.assertIsInstance(krt.get("export_summary"), dict)

        # An EasyEDA Pro .eprj3 index lists sheets and boards kept in folders beside it.
        shutil.copytree(ksrc / "eprj3", self.ws / "easyeda-demo")
        opened = client.tool("open_project", {"path": "easyeda-demo/Demo.eprj3"})
        self.assertEqual(opened["format"], "foreign:easyeda")
        self.assertEqual(sorted(opened["source_bridge"]["source_files"]),
                         ["Demo.eprj3", "pcb/Main board.epcb2", "sch/Main/Amplifier.esch2", "sch/Main/Input.esch2"])
        (self.ws / "easyeda-demo/sch/Main/Amplifier.esch2").unlink()
        opened = client.tool("open_project", {"path": "easyeda-demo/Demo.eprj3"})
        self.assertIn("sch/Main/Amplifier.esch2", json.dumps(opened["source_bridge"]))

    def test_workspace_multi_project_switching_and_confinement(self):
        """One MCP server switches cleanly between a native target board and foreign eval kits while enforcing root confinement."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)
        eval_pro = write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        # Outside directory & symlink must both be refused
        outside = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(lambda: shutil.rmtree(outside, ignore_errors=True))
        outside_pcb = outside / "escape.kicad_pcb"
        outside_pcb.write_text("(kicad_pcb (version 20240108))", encoding="utf-8")
        link = self.ws / "escape-link.kicad_pcb"
        link.symlink_to(outside_pcb)

        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        listed = client.tool("list_workspace_projects")
        found_paths = {p["path"] for p in listed["projects"]}
        self.assertIn("my-board/TargetBoard.waffle", found_paths)
        self.assertIn("ti-eval-kit/BuckEVM.kicad_pro", found_paths)

        # Confinement checks
        client.tool("open_project", {"path": str(outside_pcb)}, expect_error=True)
        client.tool("open_project", {"path": "escape-link.kicad_pcb"}, expect_error=True)
        client.tool("open_project", {"path": "../" + outside.name + "/escape.kicad_pcb"}, expect_error=True)

        # Switch to foreign eval kit: automatically read-only even though server has --allow-write!
        sw = client.tool("open_project", {"path": "ti-eval-kit/BuckEVM.kicad_pro"})
        self.assertEqual(sw["kind"], "foreign")
        self.assertTrue(sw["read_only"])
        self.assertFalse(sw["allow_write"])
        stack = client.tool("stackup_get")
        self.assertEqual(stack["copper_layers"], ["Top", "Inner 1", "Inner 2", "Bottom"])
        client.tool("pour_polygons", {"mode": "write"}, expect_error=True)

        # Switch back to native TargetBoard: --allow-write is active again!
        back = client.tool("open_project", {"path": str(target_waffle)})
        self.assertEqual(back["kind"], "native")
        self.assertFalse(back["read_only"])
        self.assertTrue(back["allow_write"])
        self.assertEqual(len(client.tool("list_workspace_projects")["open_projects"]), 2)

    def test_end_to_end_eval_kit_transplant_verify_lock_and_autoroute(self):
        """Full AI workflow: extract 4-layer KiCad eval kit buck block, transplant to 2-layer native board,
        verify impedance/IPC-2152/DRC, lock room & copper, and autoroute remaining nets without touching the block."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)
        write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # 1. Extract the critical buck block directly from the KiCad eval kit without even switching projects!
        extracted = client.tool("extract_layout_block", {
            "source_project": "ti-eval-kit/BuckEVM.kicad_pro",
            "components": ["U1", "C1", "L1"],
            "anchor_component": "U1",
            "name": "TI_Buck_Loop",
        })
        block_id = extracted["block_id"]
        self.assertTrue(block_id.startswith("blk-"))
        self.assertEqual(extracted["counts"]["parts"], 3)
        self.assertEqual(extracted["counts"]["tracks"], 3)
        self.assertEqual(extracted["counts"]["vias"], 1)
        self.assertEqual(extracted["counts"]["polygons"], 1)
        self.assertIn("Inner 1", extracted["layers_used"])
        self.assertEqual(len(extracted["stackup"]["copper_layers"]), 4)

        # 2. Plan transplant without layer_map -> fails with clear 4L -> 2L layer guidance
        err = client.tool("transplant_layout_block", {
            "block_id": block_id,
            "at": [45, 35],
            "mode": "plan",
        }, expect_error=True)
        self.assertIn("Inner 1", err["message"])

        # 3. Transplant onto 2-layer TargetBoard with ECO bind (U1->U4), new C1/L1, 90 deg rotation,
        #    layer_map Inner 1 -> Bottom, locked room, impedance & IPC-2152 verification, mode write!
        result = client.tool("transplant_layout_block", {
            "block_id": block_id,
            "at": [45, 35],
            "rotation": 90,
            "component_map": {"U1": "U4", "C1": "C20", "L1": "L20"},
            "net_map": {"VIN": "+24V", "PGND": "GND", "SW": "BUCK_SW", "RF_TRACE": "RF_OUT"},
            "layer_map": {"Inner 1": "Bottom"},
            "lock": True,
            "create_room": True,
            "room_name": "Buck_Critical",
            "impedance_specs": [{"net": "RF_OUT", "spec": "50 se ±10%"}],
            "currents": {"+24V": 3.5},
            "save_to_project_blocks": True,
            "verify": True,
            "mode": "write",
        })
        self.assertTrue(result["written"])
        self.assertIn("saved_block", result)
        self.assertEqual(result["saved_block"]["name"], "TI_Buck_Loop")
        self.assertEqual(result["counts"]["parts_bound"], 1)
        self.assertEqual(result["counts"]["parts_created"], 2)
        self.assertEqual(result["counts"]["tracks"], 3)
        self.assertEqual(result["counts"]["vias"], 1)
        self.assertEqual(result["counts"]["polygons"], 1)
        self.assertEqual(result["pours"]["repoured"], 1)
        self.assertEqual(result["room"]["name"], "Buck_Critical")
        self.assertTrue(result["room"]["locked"])

        # Verification flagged 2oz->1oz copper weight drop, broken 50 ohm RF_OUT trace on 2-layer stack, SI checked, and IPC-2152 current failure
        ver = result["verification"]
        self.assertFalse(ver["ok"])
        self.assertTrue(any("Copper weight reduced" in w for w in ver["stackup_warnings"]), ver["stackup_warnings"])
        self.assertEqual(ver["impedance"]["failing"], 1, ver["impedance"])
        self.assertEqual(ver["impedance"]["items"][0]["net"], "RF_OUT")
        self.assertFalse(ver["impedance"]["items"][0]["within_tolerance"])
        self.assertGreater(ver["impedance"]["items"][0]["actual_z_ohm"], 100)
        self.assertTrue(ver["si"]["checked"])
        self.assertGreaterEqual(ver["si"]["nets"], 1)
        self.assertGreaterEqual(ver["current_capacity"]["failing"], 1, ver["current_capacity"])
        self.assertTrue(ver["drc"]["checked"])
        self.assertEqual(ver["warnings"], [], "every check that applies ran")
        # The created C20 and L20 have no schematic symbol: the summary says so.
        self.assertEqual(sorted(result["untrusted_design_text"]["unlinked_parts"]), ["C20", "L20"])
        self.assertTrue(any("no schematic symbol" in w for w in result["warnings"]), result["warnings"])

        # Inspect saved board on disk before autoplace + autoroute (including persisted project.layoutBlocks waffle-block v2!)
        saved_before, _ = saved(target_waffle)
        self.assertEqual(len(saved_before.get("layoutBlocks") or []), 1)
        self.assertEqual(saved_before["layoutBlocks"][0]["format"], "waffle-block")
        self.assertEqual(saved_before["layoutBlocks"][0]["version"], 2)
        self.assertTrue(any(i["kind"] == "polygon" for i in saved_before["layoutBlocks"][0]["items"]))

        # Plan a second transplant directly from the persisted project.layoutBlocks entry (saved_block)
        reused_plan = client.tool("transplant_layout_block", {
            "saved_block": result["saved_block"]["name"],
            "at": [65, 50],
            "bind_existing": False,
            "create_missing": True,
            "auto_map_layers": True,
            "mode": "plan",
        })
        self.assertEqual(reused_plan["mode"], "plan")
        self.assertEqual(reused_plan["counts"]["parts_created"], 3)
        pcb_before = next(d for d in saved_before["documents"] if d["kind"] == "pcb")
        u4_before = next(i for i in pcb_before["items"] if i["kind"] == "part" and i["ref"] == "U4")
        c20_before = next(i for i in pcb_before["items"] if i["kind"] == "part" and i["ref"] == "C20")
        l20_before = next(i for i in pcb_before["items"] if i["kind"] == "part" and i["ref"] == "L20")
        self.assertEqual((u4_before["x"], u4_before["y"], u4_before["angle"], u4_before["locked"]), (45, 35, 90, True))
        self.assertTrue(c20_before["locked"] and l20_before["locked"])
        locked_tracks_before = {i["id"]: i["points"] for i in pcb_before["items"] if i["kind"] == "track" and i.get("locked")}
        self.assertEqual(len(locked_tracks_before), 3)

        # 4. Run propose_placement and autoroute on the rest of the board -> transplanted block stays locked & untouched!
        placed = client.tool("propose_placement", {"scope": "all", "seed": 2, "mode": "write"})
        self.assertGreaterEqual(placed["locked"], 3)
        client.tool("autoroute", {"nets": ["+24V", "GND"], "mode": "write"})

        saved_after, _ = saved(target_waffle)
        pcb_after = next(d for d in saved_after["documents"] if d["kind"] == "pcb")
        u4_after = next(i for i in pcb_after["items"] if i["kind"] == "part" and i["ref"] == "U4")
        c20_after = next(i for i in pcb_after["items"] if i["kind"] == "part" and i["ref"] == "C20")
        l20_after = next(i for i in pcb_after["items"] if i["kind"] == "part" and i["ref"] == "L20")
        self.assertEqual((u4_after["x"], u4_after["y"], u4_after["angle"]), (u4_before["x"], u4_before["y"], u4_before["angle"]))
        self.assertEqual((c20_after["x"], c20_after["y"], c20_after["angle"]), (c20_before["x"], c20_before["y"], c20_before["angle"]))
        self.assertEqual((l20_after["x"], l20_after["y"], l20_after["angle"]), (l20_before["x"], l20_before["y"], l20_before["angle"]))
        for tid, pts in locked_tracks_before.items():
            track_after = next((i for i in pcb_after["items"] if i["id"] == tid), None)
            self.assertIsNotNone(track_after, "locked transplanted track must not be ripped up by autoroute")
            self.assertEqual(track_after["points"], pts)

    def test_extract_layout_block_saves_and_replaces_project_blocks(self):
        """extract_layout_block stores a block of the active project without a transplant: numbered by default,
        replaced on request, previewed in plan mode and refused read-only. Its summary warns of parts with no symbol."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)
        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)
        pair = {"components": ["U4", "R9"], "name": "Pair"}

        checked = client.tool("extract_layout_block", dict(pair, include_schematic=True))
        self.assertEqual(checked["schematic"]["parts_missing"], 2)
        self.assertEqual(checked["untrusted_design_text"]["schematic"]["missing"], ["R9", "U4"])
        self.assertTrue(any("2 of 2 selected parts" in w for w in checked["warnings"]), checked["warnings"])

        first = client.tool("extract_layout_block", dict(pair, save_to_project_blocks=True, mode="write"))
        self.assertTrue(first["written"])
        second = client.tool("extract_layout_block", dict(pair, save_to_project_blocks=True, mode="write"))
        self.assertEqual((first["saved_block"]["name"], second["saved_block"]["name"]), ("Pair", "Pair (2)"))
        before, _ = saved(target_waffle)
        planned = client.tool("extract_layout_block", dict(pair, components=["U4"], save_to_project_blocks=True, replace=True, mode="plan"))
        self.assertTrue(planned["saved_block"]["replaced"])
        self.assertEqual(saved(target_waffle)[0], before, "plan writes nothing")
        replaced = client.tool("extract_layout_block", dict(pair, components=["U4"], save_to_project_blocks=True, replace=True, mode="write"))
        self.assertEqual((replaced["saved_block"]["id"], replaced["saved_block"]["replaced"]), (first["saved_block"]["id"], True))
        blocks = saved(target_waffle)[0]["layoutBlocks"]
        self.assertEqual([b["name"] for b in blocks], ["Pair", "Pair (2)"])
        self.assertEqual([len([i for i in b["items"] if i["kind"] == "part"]) for b in blocks], [1, 2], "Pair now holds U4 alone")

        for extra in ({"replace": True}, {"source_sha256": saved(target_waffle)[1]}):
            err = client.tool("extract_layout_block", dict(pair, **extra), expect_error=True)
            self.assertIn("apply only with save_to_project_blocks", err["message"], extra)
        reader = McpClient(target_waffle, "--read-only")
        self.addCleanup(reader.close)
        self.assertEqual(reader.tool("extract_layout_block", pair)["counts"]["parts"], 2)
        denied = reader.tool("extract_layout_block", dict(pair, save_to_project_blocks=True), expect_error=True)
        self.assertEqual(denied["code"], "read_only")
        # A bound source design takes no edits on a connection that may propose them: no proposal appears beside its files.
        kicad_dir = self.ws / "kicad-demo"
        kicad_dir.mkdir()
        for name in ("demo.kicad_pro", "root.kicad_sch", "child.kicad_sch", "demo.kicad_pcb"):
            shutil.copyfile(FIXTURES / "import" / name, kicad_dir / name)
        foreign = McpClient(kicad_dir / "demo.kicad_pro", "--workspace-root", str(self.ws))
        self.addCleanup(foreign.close)
        region = {"region": [-1000, -1000, 1000, 1000], "name": "All"}
        self.assertEqual(foreign.tool("extract_layout_block", dict(region, save_to_project_blocks=True), expect_error=True)["code"], "read_only")
        self.assertEqual(sorted(os.listdir(kicad_dir)), ["child.kicad_sch", "demo.kicad_pcb", "demo.kicad_pro", "root.kicad_sch"])

    def test_workspace_only_startup_and_dynamic_project_binding(self):
        """Server can start with --workspace-root alone (no --project), extract from eval kits, and bind a target via open_project."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        make_target_project(target_dir)
        write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        client = McpClient(None, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)
        self.assertTrue(client.init_result["capabilities"]["tools"]["listChanged"])

        # Before binding a project, only workspace-scoped tools are advertised
        listed = {t["name"] for t in client.request("tools/list", {})["result"]["tools"]}
        for want in ("list_workspace_projects", "open_project", "list_translators", "extract_layout_block"):
            self.assertIn(want, listed)
        for absent in ("project_summary", "run_drc", "pour_polygons", "transplant_layout_block"):
            self.assertNotIn(absent, listed)

        # Calling a design-scoped tool returns no_active_project
        err = client.tool("project_summary", {}, expect_error=True)
        self.assertEqual(err["code"], "no_active_project")

        # Discover projects and extract a block from the eval kit BEFORE opening any project!
        ws_list = client.tool("list_workspace_projects")
        self.assertIsNone(ws_list["active_project"])
        found = {p["path"] for p in ws_list["projects"]}
        self.assertIn("my-board/TargetBoard.waffle", found)
        self.assertIn("ti-eval-kit/BuckEVM.kicad_pro", found)

        extracted = client.tool("extract_layout_block", {
            "source_project": "ti-eval-kit/BuckEVM.kicad_pro",
            "components": ["U1", "C1", "L1"],
            "name": "WorkspaceExtract",
        })
        block_id = extracted["block_id"]
        self.assertEqual(extracted["counts"]["parts"], 3)

        # Bind the native target board via open_project -> emits notifications/tools/list_changed and unlocks write/transplant tools!
        opened = client.tool("open_project", {"path": "my-board/TargetBoard.waffle"})
        notes = client.drain_notifications()
        self.assertTrue(any(n.get("method") == "notifications/tools/list_changed" for n in notes), notes)
        self.assertEqual(opened["kind"], "native")
        self.assertTrue(opened["allow_write"])

        listed_after = {t["name"] for t in client.request("tools/list", {})["result"]["tools"]}
        self.assertIn("project_summary", listed_after)
        self.assertIn("transplant_layout_block", listed_after)

        plan = client.tool("transplant_layout_block", {
            "block_id": block_id,
            "at": [45, 35],
            "auto_map_layers": True,
            "mode": "plan",
        })
        self.assertEqual(plan["mode"], "plan")
        self.assertEqual(plan["counts"]["parts_created"], 3)

    def test_open_project_creates_a_project_from_a_template(self):
        """open_project create writes a new native project inside a workspace root and binds it; refusals write nothing."""
        designs = self.ws / "designs"
        designs.mkdir()
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        client = McpClient(None, "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        created = client.tool("open_project", {"path": "designs/Sensor board", "create": True})
        self.assertEqual((created["created"], created["template"], created["kind"], created["format"]), (True, "blank", "native", "waffle:2.0"))
        self.assertEqual(Path(created["path"]).parent, designs / "Sensor board")
        self.assertTrue(any(n.get("method") == "notifications/tools/list_changed" for n in client.drain_notifications()))
        documents = client.tool("list_documents")["documents"]
        self.assertEqual(sorted(d["kind"] for d in documents), ["pcb", "schematic"])
        plan = client.tool("run_command", {"command": "add_document", "args": {"kind": "schematic", "name": "Power"}, "mode": "plan"})
        self.assertEqual(plan["mode"], "plan")
        self.assertEqual(len(client.tool("list_documents")["documents"]), 2)

        refusals = [
            ({"path": "designs/Sensor board"}, "already exists"),
            ({"path": "designs/SENSOR BOARD"}, "already exists"),
            ({"path": str(Path(outside.name) / "Elsewhere")}, "outside the allowed workspace roots"),
            ({"path": "missing/Board"}, "not found"),
            ({"path": "designs/Board", "template": "nope"}, "blank"),
            ({"path": "designs/Board", "source_files": ["a.SchDoc"]}, "source_files"),
            ({"path": "designs/.hidden"}, "folder name"),
        ]
        for args, words in refusals:
            with self.subTest(args=args):
                error = client.tool("open_project", {**args, "create": True}, expect_error=True)
                self.assertIn(words, error["message"])
        self.assertEqual(os.listdir(designs), ["Sensor board"])
        self.assertEqual(os.listdir(outside.name), [])
        # A bare name is a folder in the workspace root, never inside the bound project's folder.
        bound = sorted(os.listdir(designs / "Sensor board"))
        second = client.tool("open_project", {"path": "Second", "create": True, "template": "fpc-2l"})
        self.assertEqual(Path(second["path"]).parent, self.ws / "Second")
        self.assertEqual(client.tool("list_fab_presets")["board_preset"]["id"], "jlcpcb-2l-fpc")
        self.assertEqual(sorted(os.listdir(designs / "Sensor board")), bound)
        for extra in ({"template": "blank"}, {"name": "Board"}):
            with self.subTest(without_create=extra):
                error = client.tool("open_project", {"path": "designs/Sensor board", **extra}, expect_error=True)
                self.assertIn("only with create", error["message"])

        reader = McpClient(None, "--trust", "read-only", "--workspace-root", str(self.ws))
        self.addCleanup(reader.close)
        self.assertEqual(reader.tool("open_project", {"path": "designs/Board", "create": True}, expect_error=True)["code"], "read_only")
        self.assertEqual(os.listdir(designs), ["Sensor board"])

    def test_diff_designs_supports_foreign_eda_sources(self):
        """diff_designs compares foreign KiCad/Altium designs inside workspace roots without requiring conversion to .waffle."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)
        eval_pro = write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        outside = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(lambda: shutil.rmtree(outside, ignore_errors=True))
        outside_pcb = outside / "secret.kicad_pcb"
        outside_pcb.write_text("(kicad_pcb (version 20240108))", encoding="utf-8")

        client = McpClient(target_waffle, "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # Diff active native project against foreign KiCad eval kit
        diff = client.tool("diff_designs", {
            "before": "saved",
            "after": str(eval_pro),
        })
        self.assertGreater(diff["total"], 0)

        # Confinement: foreign file outside workspace_roots must be refused!
        client.tool("diff_designs", {"before": "saved", "after": str(outside_pcb)}, expect_error=True)

        # Switch active project to foreign KiCad eval kit and diff against native TargetBoard
        client.tool("open_project", {"path": "ti-eval-kit/BuckEVM.kicad_pro"})
        diff2 = client.tool("diff_designs", {"before": "saved", "after": str(target_waffle)})
        self.assertGreater(diff2["total"], 0)

    def test_harness_roots_full_trust_and_prompts(self):
        """Server follows MCP harness roots/list, supports --trust full without --project/--workspace-root, and serves guided prompts."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        make_target_project(target_dir)
        write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        client = McpClient(
            None, "--trust", "full",
            capabilities={"roots": {"listChanged": True}},
            client_roots=[{"uri": self.ws.as_uri(), "name": "workspace"}],
        )
        self.addCleanup(client.close)
        self.assertIn("prompts", client.init_result["capabilities"])

        # Standard MCP handshake: notifications/initialized triggers server -> client roots/list
        client.notify("notifications/initialized")
        client.request("ping", {})
        ws_list = client.tool("list_workspace_projects")
        self.assertTrue(any(r.get("method") == "roots/list" for r in client.server_requests), client.server_requests)
        self.assertEqual(ws_list["trust_level"], "full")
        self.assertIn(str(self.ws), ws_list["client_roots"])
        found = {p["path"] for p in ws_list["projects"]}
        self.assertIn("my-board/TargetBoard.waffle", found)
        self.assertIn("ti-eval-kit/BuckEVM.kicad_pro", found)

        # prompts/list and prompts/get
        prompts = client.request("prompts/list", {})["result"]["prompts"]
        names = {p["name"] for p in prompts}
        self.assertTrue({"audit-foreign-board", "check-round-trip-safety", "transplant-eval-kit-block"} <= names)
        got = client.request("prompts/get", {
            "name": "transplant-eval-kit-block",
            "arguments": {"source_project": "ti-eval-kit/BuckEVM.kicad_pro"},
        })["result"]
        self.assertIn("BuckEVM.kicad_pro", got["messages"][0]["content"]["text"])

        # Open native project under --trust full -> writes are authorized
        opened = client.tool("open_project", {"path": "my-board/TargetBoard.waffle"})
        self.assertEqual(opened["trust_level"], "full")
        self.assertTrue(opened["allow_write"])

    def test_query_extract_adapt_impedance_and_pipeline_chaining(self):
        """Extract via native Waffle query, adapt 50 ohm impedance widths, and chain extract -> transplant -> autoplace -> DRC in one pipeline."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)
        write_4layer_kicad_eval_kit(self.ws / "ti-eval-kit")

        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # Native Design Query Language extraction from foreign KiCad eval kit
        qext = client.tool("extract_layout_block", {
            "source_project": "ti-eval-kit/BuckEVM.kicad_pro",
            "query": 'part where designator = "U1" or designator = "C1" or designator = "L1"',
            "name": "QueryBuck",
        })
        self.assertEqual(qext["counts"]["parts"], 3)
        self.assertEqual(qext["format"], "waffle-block")
        self.assertEqual(qext["version"], 2)

        # Atomic pipeline: extract -> transplant with $ref + adapt_impedance_widths -> propose_placement -> run_drc
        pipe = client.tool("pipeline", {
            "mode": "write",
            "steps": [
                {
                    "id": "ext",
                    "tool": "extract_layout_block",
                    "args": {
                        "source_project": "ti-eval-kit/BuckEVM.kicad_pro",
                        "components": ["U1", "C1", "L1"],
                        "anchor_component": "U1",
                        "name": "PipeBuck",
                    },
                },
                {
                    "id": "tx",
                    "tool": "transplant_layout_block",
                    "args": {
                        "block_id": {"$ref": "ext.result.block_id"},
                        "at": [45, 35],
                        "component_map": {"U1": "U4", "C1": "C20", "L1": "L20"},
                        "net_map": {"VIN": "+24V", "PGND": "GND", "SW": "BUCK_SW", "RF_TRACE": "RF_OUT"},
                        "layer_map": {"Inner 1": "Bottom"},
                        "impedance_specs": [{"net": "RF_OUT", "spec": "50 se ±10%"}],
                        "adapt_impedance_widths": True,
                        "lock": True,
                        "create_room": True,
                    },
                },
                {
                    "id": "place",
                    "tool": "propose_placement",
                    "args": {"scope": "all", "seed": 1},
                },
                {
                    "id": "drc",
                    "tool": "run_drc",
                    "args": {"limit": 5},
                },
            ],
        })
        self.assertTrue(pipe["written"])
        tx_res = pipe["steps"][1]["result"]
        self.assertEqual(len(tx_res["adapted_traces"]), 1)
        self.assertEqual(tx_res["verification"]["impedance"]["failing"], 0)
        self.assertGreaterEqual(pipe["steps"][2]["result"]["locked"], 3)

    def test_mcp_authoring_ergonomics_307(self):
        """Verify #307 MCP ergonomics: field-level create_footprint errors, propose_planes region/keepouts, and multi_route {component, pad} ends."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)

        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # #307.2: Field-level custom footprint validation errors
        err_hole = client.tool("create_footprint", {
            "name": "BAD_HOLE",
            "footprint": {"pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 1, "hole": 0.5}], "shapes": []},
        }, expect_error=True)
        self.assertIn("footprint.pads[0].hole", err_hole["message"])
        self.assertIn("drill", err_hole["message"])

        err_kind = client.tool("create_footprint", {
            "name": "BAD_KIND",
            "footprint": {"pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 1}], "shapes": [{"kind": "rect", "x": 0, "y": 0}]},
        }, expect_error=True)
        self.assertIn("footprint.shapes[0].kind", err_kind["message"])
        self.assertIn("path", err_kind["message"])

        err_layer = client.tool("create_footprint", {
            "name": "BAD_LAYER",
            "footprint": {"pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 1}],
                          "shapes": [{"kind": "path", "layer": "CrtYd", "points": [[0, 0], [1, 1]]}]},
        }, expect_error=True)
        self.assertIn("footprint.shapes[0].layer", err_layer["message"])
        self.assertIn("Mechanical 15", err_layer["message"])

        # Canonical "round" pad shape accepted; unrecognized "polygon" rejected with hint to use "custom"
        fp_round = client.tool("create_footprint", {
            "name": "ROUND_OK",
            "footprint": {"pads": [{"number": "1", "x": 0, "y": 0, "w": 1.2, "h": 1.2, "shape": "round"}]},
            "mode": "write",
        })
        self.assertTrue(fp_round["written"])
        fp_poly_err = client.tool("create_footprint", {
            "name": "POLY_BAD",
            "footprint": {"pads": [{"number": "1", "x": 0, "y": 0, "w": 1.2, "h": 1.2, "shape": "polygon"}]},
        }, expect_error=True)
        self.assertIn("custom", fp_poly_err["message"])

        # #307.3: propose_planes with custom region polygon + isolation moat keepout
        planes = client.tool("propose_planes", {
            "stackup": {"Bottom": "GND"},
            "outer_ground": False,
            "region": [[5, 5], [55, 5], [55, 70], [5, 70]],
            "keepouts": [{"points": [[25, 20], [35, 20], [35, 50], [25, 50]], "layer": "Bottom"}],
            "mode": "write",
        })
        self.assertTrue(planes["written"])
        self.assertEqual(planes["created"], 1)
        self.assertEqual(planes["cutouts_created"], 1)
        self.assertEqual(planes["assignments"][0]["region"], "custom")

        # #307.4: multi_route accepting {component, pad} objects in ends (matching starts and route_connection)
        mr = client.tool("multi_route", {
            "starts": [{"component": "R9", "pad": "1"}, {"component": "R9", "pad": "2"}],
            "ends": [{"component": "R10", "pad": "1"}, {"component": "R10", "pad": "2"}],
            "layer": "Top",
            "mode": "write",
        })
        self.assertTrue(mr["written"])
        self.assertGreaterEqual(mr["routed"], 1)

    def test_first_class_query_promotion_and_dropped_legacy_substrings(self):
        """Promoted query tool handles search/count/plan/rule_applicability/saved queries and pipelines; legacy substring filters are dropped."""
        target_dir = self.ws / "query-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)

        client = McpClient(target_waffle, "--trust", "full", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # 1. Legacy substring `query` args are rejected on all 7 design-object listing tools
        for tool_name, bad_args in (
            ("list_components", {"query": "R9"}),
            ("list_items", {"query": "R9"}),
            ("list_library", {"query": "0603"}),
            ("list_source_rules", {"query": "width"}),
            ("list_rules", {"query": "width"}),
            ("net_lengths", {"query": "GND"}),
            ("run_command", {"command": "select", "args": {"query": "R9"}, "mode": "read"}),
        ):
            err = client.tool(tool_name, bad_args, expect_error=True)
            self.assertEqual(err["code"], "invalid_arguments", (tool_name, err))

        # 2. First-class `query` actions: search, count, plan, rule_applicability, saved queries CRUD, and pipeline step
        plan = client.tool("query", {"action": "plan", "query": "part where designator like \"R*\""})
        self.assertTrue(plan["complete"])
        self.assertEqual(plan["untrusted_design_text"]["status"], "ready")
        self.assertTrue(plan["untrusted_design_text"]["plans"])

        cnt = client.tool("query", {"action": "count", "query": "part where designator like \"R*\""})
        self.assertGreaterEqual(cnt["count"], 2)

        saved_create = client.tool("query", {
            "action": "save_query",
            "name": "All Resistors",
            "query": "part where designator like \"R*\"",
            "columns": ["designator", "value"],
            "mode": "write",
        })
        saved_id = saved_create["untrusted_design_text"]["record"]["id"]
        self.assertTrue(saved_id)

        listed = client.tool("query", {"action": "list_saved"})
        saved_list = listed["untrusted_design_text"]["records"]
        self.assertTrue(any(q["id"] == saved_id for q in saved_list), listed)

        fetched = client.tool("query", {"action": "get_saved", "id": saved_id})
        self.assertEqual(fetched["untrusted_design_text"]["record"]["name"], "All Resistors", fetched)

        by_saved = client.tool("query", {"action": "search", "saved_query_id": saved_id, "fields": ["designator"]})
        self.assertGreaterEqual(len(by_saved["untrusted_design_text"]["rows"]), 2)

        rules = client.tool("list_rules", {})["items"]
        self.assertTrue(rules)
        appl = client.tool("query", {"action": "rule_applicability", "rule_id": rules[0]["id"], "limit": 10})
        self.assertTrue(appl.get("complete") or "untrusted_design_text" in appl, appl)

        # query works inside a pipeline step too
        pipe = client.tool("pipeline", {"steps": [
            {"id": "q1", "tool": "query", "args": {"action": "count", "query": "part"}},
            {"id": "q2", "tool": "query", "args": {"action": "list_saved"}},
        ]})
        self.assertGreaterEqual(pipe["steps"][0]["result"]["count"], 2)
        self.assertTrue(pipe["steps"][1]["result"]["untrusted_design_text"]["records"])

        deleted = client.tool("query", {"action": "delete_saved", "id": saved_id, "mode": "write"})
        self.assertTrue(deleted)
        after_del = client.tool("query", {"action": "list_saved"})
        self.assertFalse(any(q["id"] == saved_id for q in after_del["untrusted_design_text"]["records"]))

        # 3. Under --read-only (and foreign sources), query schema exposes only read actions and refuses save_query
        ro = McpClient(target_waffle, "--read-only")
        self.addCleanup(ro.close)
        ro_tools = {t["name"]: t for t in ro.request("tools/list", {})["result"]["tools"]}
        ro_actions = ro_tools["find_objects"]["inputSchema"]["properties"]["action"]["enum"]
        self.assertEqual(set(ro_actions), {"search", "count", "plan", "lint", "rule_applicability", "list_saved", "get_saved"})
        ro_err = ro.tool("query", {"action": "save_query", "name": "Nope", "query": "part"}, expect_error=True)
        self.assertEqual(ro_err["code"], "read_only")
        # Invalid action on read-only returns invalid_arguments (not read_only)
        bad_act = ro.tool("query", {"action": "bogus", "query": "part"}, expect_error=True)
        self.assertEqual(bad_act["code"], "invalid_arguments")

        # 4. rule_applicability accepts rule NAME as well as ID
        by_name = client.tool("query", {"action": "rule_applicability", "rule_id": rules[0]["name"], "limit": 10})
        self.assertIn("untrusted_design_text", by_name)
        self.assertEqual(by_name["untrusted_design_text"]["ruleId"], rules[0]["id"])

        # 5. Reviewer security & protocol hardening regressions:
        #    a) prompts/get rejects missing required argument with JSON-RPC -32602
        bad_prompt = client.request("prompts/get", {"name": "transplant-eval-kit-block", "arguments": {}})
        self.assertEqual(bad_prompt["error"]["code"], -32602)

        #    b) malformed JSON-RPC request (id without method/result/error) returns -32600 instead of hanging
        client.proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 99999}) + "\n")
        client.proc.stdin.flush()
        malformed = json.loads(client.proc.stdout.readline())
        self.assertEqual(malformed["error"]["code"], -32600)

        #    c) apply_client_roots rejects empty file://, file://localhost, and UNC file:////attacker/share
        from server import Server
        srv = Server(None, allow_write=False, read_only=True, workspace_roots=[])
        accepted = srv.apply_client_roots([
            {"uri": "file://"},
            {"uri": "file://localhost"},
            {"uri": "file:////attacker.example/share"},
            {"uri": "file://localhost//attacker.example/share"},
            {"uri": self.ws.as_uri()},
        ])
        self.assertEqual(accepted, [self.ws.resolve()])

        #    d) extract_layout_block(save_file=True) without active project returns clean error instead of AttributeError
        ws_only = McpClient(None, "--workspace-root", str(self.ws))
        self.addCleanup(ws_only.close)
        eval_pro = write_4layer_kicad_eval_kit(self.ws / "save-file-eval")
        sf_err = ws_only.tool("extract_layout_block", {
            "source_project": str(eval_pro),
            "components": ["U1"],
            "save_file": True,
        }, expect_error=True)
        self.assertIn("open_project", sf_err["message"])

        #    e) Default mode="proposal" transplant creates .waffle-ai with verification summary and applies via apply_proposal
        prop_dir = self.ws / "proposal-board"
        prop_dir.mkdir()
        prop_waffle = make_target_project(prop_dir)
        prop_client = McpClient(prop_waffle, "--trust", "full", "--workspace-root", str(self.ws))
        self.addCleanup(prop_client.close)
        ext = prop_client.tool("extract_layout_block", {"source_project": str(eval_pro), "components": ["U1", "C1"]})
        prop = prop_client.tool("transplant_layout_block", {
            "block_id": ext["block_id"],
            "at": [35, 35],
            "auto_map_layers": True,
            "mode": "proposal",
        })
        self.assertTrue(prop["proposal_file"])
        self.assertIn("verification", prop)
        plan_ap = prop_client.tool("apply_proposal", {"file": Path(prop["proposal_file"]).name, "mode": "plan"})
        self.assertGreater(plan_ap["total"], 0)
        applied = prop_client.tool("apply_proposal", {
            "file": Path(prop["proposal_file"]).name,
            "mode": "write",
            "proposal_sha256": plan_ap["proposal_sha256"],
            "source_sha256": plan_ap["source_sha256"],
        })
        self.assertTrue(applied["written"])

    def test_orcad_discovery_atomic_open_enums_and_round_trip(self):
        """OrCAD MCP regressions: CFB magic sniff in workspace discovery, atomic failed open_project,
        exportable-only vendor enums, audit prompt description, and read-only round_trip_report."""
        target_dir = self.ws / "my-board"
        target_dir.mkdir()
        target_waffle = make_target_project(target_dir)

        orcad_dir = self.ws / "orcad"
        orcad_dir.mkdir()
        # Third-party fixture: CutiePi V2.3 (https://github.com/cutiepi-io/cutiepi-board, BSD-3-Clause);
        # see tests/fixtures/orcad/cutiepi/NOTICE and LICENSE.txt.
        cutiepi_src = FIXTURES / "orcad/cutiepi/CutiePi_V2.3-20210409.DSN"
        cutiepi_dst = orcad_dir / "CutiePi_V2.3-20210409.DSN"
        shutil.copyfile(cutiepi_src, cutiepi_dst)
        # Specctra ASCII .dsn, empty .dsn, damaged CFB .dsn, and companion Variants.lst beside the real OrCAD .DSN
        (orcad_dir / "specctra.dsn").write_text('(pcb "demo.dsn"\n  (parser (string_quote ")))\n', encoding="utf-8")
        (orcad_dir / "empty.dsn").write_bytes(b"")
        (orcad_dir / "damaged.dsn").write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 64)
        variants_lst = orcad_dir / "Variants.lst"
        variants_lst.write_text(
            '(\r\n\t("Prod"\r\n\t\t(base C2485 C2502 D1)\r\n\t\t(R3096 VALUE="4.7k")\r\n\t)\r\n)\r\n',
            encoding="utf-8",
        )

        # Broken native Format 2.0 folder to verify atomic failure in native open_project
        broken_native = self.ws / "broken-native"
        broken_native.mkdir()
        (broken_native / "broken.waffle").write_text("{not valid json", encoding="utf-8")

        # Direct unit checks for _is_orcad_dsn: O_BINARY/O_NONBLOCK flags and FIFO non-blocking
        mcp_dir = str(ROOT / "mcp")
        if mcp_dir not in sys.path:
            sys.path.insert(0, mcp_dir)
        from unittest import mock
        import foreign_design
        self.assertTrue(foreign_design._is_orcad_dsn(cutiepi_dst))
        self.assertFalse(foreign_design._is_orcad_dsn(orcad_dir / "specctra.dsn"))
        self.assertFalse(foreign_design._is_orcad_dsn(orcad_dir / "empty.dsn"))
        self.assertFalse(foreign_design.is_foreign_design(variants_lst))
        seen_flags = []
        real_open = os.open
        has_o_binary = hasattr(os, "O_BINARY")
        fake_o_binary = os.O_BINARY if has_o_binary else (1 << 30)

        def spy_open(p, flags, *args, **kwargs):
            seen_flags.append(flags)
            # Strip synthetic O_BINARY on POSIX before calling real os.open
            real_flags = flags if has_o_binary else (flags & ~fake_o_binary)
            return real_open(p, real_flags, *args, **kwargs)

        with mock.patch.object(os, "O_BINARY", fake_o_binary, create=True), mock.patch.object(os, "open", side_effect=spy_open):
            self.assertTrue(foreign_design._is_orcad_dsn(cutiepi_dst))
        self.assertEqual(len(seen_flags), 1)
        self.assertTrue(seen_flags[0] & fake_o_binary, "O_BINARY must be passed to os.open")
        if hasattr(os, "O_NONBLOCK"):
            self.assertTrue(seen_flags[0] & os.O_NONBLOCK, "O_NONBLOCK must be passed to os.open")
        if hasattr(os, "mkfifo"):
            fifo_dsn = orcad_dir / "fifo.dsn"
            os.mkfifo(fifo_dsn)
            try:
                self.assertFalse(foreign_design._is_orcad_dsn(fifo_dsn))
            finally:
                fifo_dsn.unlink()

        client = McpClient(target_waffle, "--allow-write", "--workspace-root", str(self.ws))
        self.addCleanup(client.close)

        # 1. list_workspace_projects() sniffs MS-CFB magic for .dsn: keeps real OrCAD, skips Specctra & empty .dsn
        ws_list = client.tool("list_workspace_projects")
        by_path = {p["path"]: p for p in ws_list["projects"]}
        self.assertIn("orcad/CutiePi_V2.3-20210409.DSN", by_path)
        self.assertEqual(by_path["orcad/CutiePi_V2.3-20210409.DSN"]["format"], "orcad")
        self.assertEqual(by_path["orcad/CutiePi_V2.3-20210409.DSN"]["kind"], "foreign")
        self.assertNotIn("orcad/specctra.dsn", by_path)
        self.assertNotIn("orcad/empty.dsn", by_path)
        self.assertNotIn("orcad/Variants.lst", by_path)

        # 2. prompts/list mentions OrCAD in audit-foreign-board
        prompts = {p["name"]: p for p in client.request("prompts/list", {})["result"]["prompts"]}
        self.assertIn("OrCAD", prompts["audit-foreign-board"]["description"])

        # 3. tools/list excludes non-exportable "orcad" & "altium-dblib" from target_format enum and documents OrCAD
        native_tools = {t["name"]: t for t in client.request("tools/list", {})["result"]["tools"]}
        import_schema = native_tools["import_design"]["inputSchema"]["properties"]
        self.assertNotIn("orcad", import_schema["target_format"]["enum"])
        self.assertNotIn("altium-dblib", import_schema["target_format"]["enum"])
        self.assertTrue({"2.0", "altium", "kicad", "eagle", "easyeda"} <= set(import_schema["target_format"]["enum"]))
        self.assertIn("OrCAD", native_tools["import_design"]["description"])

        # 4. Atomic open_project: failing on Specctra/empty/damaged .dsn or corrupt native .waffle leaves active session intact
        client.drain_notifications()
        for bad_path, expect_specctra in (
            ("orcad/specctra.dsn", True),
            ("orcad/empty.dsn", True),
            ("orcad/damaged.dsn", False),
            ("orcad/Variants.lst", False),
            ("broken-native/broken.waffle", False),
        ):
            with self.subTest(bad_open=bad_path):
                err = client.tool("open_project", {"path": bad_path}, expect_error=True)
                self.assertTrue(err["message"], bad_path)
                self.assertNotIn("Select the importer for the bound EDA source", err["message"])
                if expect_specctra:
                    self.assertIn("not an OrCAD Capture design", err["message"])
                    self.assertIn("Specctra", err["message"])
                notes = client.drain_notifications()
                self.assertFalse(any(n.get("method") == "notifications/tools/list_changed" for n in notes), notes)
                after = client.tool("list_workspace_projects")
                self.assertEqual(after["active_project"]["path"], str(target_waffle))
                self.assertEqual(after["active_project"]["kind"], "native")
                self.assertTrue(after["active_project"]["allow_write"])
                self.assertEqual([p["path"] for p in after["open_projects"]], [str(target_waffle)])
                summary = client.tool("project_summary")
                self.assertEqual(summary["name"], "TargetBoard")

        # 5. Open real OrCAD CutiePi .DSN -> succeeds, emits list_changed, and foreign export_design enum excludes non-exporters
        opened = client.tool("open_project", {"path": "orcad/CutiePi_V2.3-20210409.DSN"})
        self.assertEqual(opened["kind"], "foreign")
        self.assertEqual(opened["format"], "foreign:orcad")
        self.assertTrue(opened["read_only"])
        notes = client.drain_notifications()
        self.assertTrue(any(n.get("method") == "notifications/tools/list_changed" for n in notes), notes)

        foreign_tools = {t["name"]: t for t in client.request("tools/list", {})["result"]["tools"]}
        export_enum = foreign_tools["export_design"]["inputSchema"]["properties"]["translator"]["enum"]
        self.assertNotIn("orcad", export_enum)
        self.assertNotIn("altium-dblib", export_enum)
        self.assertTrue({"altium", "kicad", "eagle", "easyeda"} <= set(export_enum))
        import_enum = foreign_tools["import_design"]["inputSchema"]["properties"]["target_format"]["enum"]
        self.assertNotIn("orcad", import_enum)
        self.assertNotIn("altium-dblib", import_enum)

        # 6. round_trip_report() without target_format on bound OrCAD returns explicit read-only / import-only report
        rt = client.tool("round_trip_report")
        self.assertEqual(rt["target_format"], "orcad")
        self.assertEqual(rt["source_format"], "orcad")
        self.assertFalse(rt["export_supported"])
        self.assertEqual(rt["would_write_files"], [])
        self.assertIn("import_fidelity", rt)
        self.assertGreater(rt["import_fidelity"]["kept"], 0)
        self.assertIn("project_summary", rt["boundary"]["safe_operations"])
        self.assertIn("round_trip_report", rt["boundary"]["safe_operations"])
        eb = rt["boundary"]["edit_and_export_back"]
        self.assertFalse(eb["safe_for_round_trip"])
        self.assertFalse(eb["supported"])
        self.assertEqual(eb["risk_level"], "unsupported")
        self.assertIn("import_design", rt["note"])
        self.assertIn("target_format", rt["note"])
        self.assertTrue(any("no OrCAD Capture exporter" in w for w in rt["warnings"]), rt["warnings"])

        # Targeting an exportable format (e.g. kicad) on the bound OrCAD design still runs the exporter dry-run
        # and reports schema-parity export_supported=True / supported=True
        rt_kicad = client.tool("round_trip_report", {"target_format": "kicad"})
        self.assertEqual(rt_kicad["target_format"], "kicad")
        self.assertEqual(rt_kicad["source_format"], "orcad")
        self.assertTrue(rt_kicad["export_supported"])
        self.assertTrue(rt_kicad["boundary"]["edit_and_export_back"]["supported"])
        self.assertIn("export_fidelity", rt_kicad)

        # Explicit target_format="orcad" and empty string "" are rejected (never fall back silently)
        client.tool("round_trip_report", {"target_format": "orcad"}, expect_error=True)
        client.tool("round_trip_report", {"target_format": ""}, expect_error=True)
        from server import Server
        import round_trip
        srv = Server(cutiepi_dst, allow_write=False, read_only=True, workspace_roots=[self.ws])
        self.addCleanup(srv.close)
        srv.automation.sync()
        with self.assertRaisesRegex(ValueError, "does not support export"):
            round_trip.round_trip_report(srv.automation, {"target_format": "orcad"})
        with self.assertRaisesRegex(ValueError, "does not support export"):
            round_trip.round_trip_report(srv.automation, {"target_format": ""})

        # Native project with retained import-only ("orcad") provenance branches round_trip_report() note for native source
        native_srv = Server(target_waffle, allow_write=False, read_only=True, workspace_roots=[self.ws])
        self.addCleanup(native_srv.close)
        native_srv.automation.sync()
        real_folder_run = native_srv.folder.run

        def stub_orcad_prov(action, *args, **kwargs):
            if action == "export_provenance":
                return {}, json.dumps([{"translator": "orcad"}])
            return real_folder_run(action, *args, **kwargs)

        with mock.patch.object(native_srv.folder, "run", side_effect=stub_orcad_prov):
            rt_native = round_trip.round_trip_report(native_srv.automation, {})
        self.assertEqual(rt_native["source_kind"], "native")
        self.assertEqual(rt_native["target_format"], "orcad")
        self.assertFalse(rt_native["export_supported"])
        self.assertFalse(rt_native["boundary"]["edit_and_export_back"]["supported"])
        self.assertFalse(rt_native["boundary"]["edit_and_export_back"]["requires_save_as"])
        self.assertNotIn("import_design(mode='save-as'", rt_native["note"])
        self.assertIn("native Waffle project", rt_native["note"])
        self.assertIn("target_format", rt_native["note"])

        # Failed open_project from an active foreign OrCAD session also preserves the OrCAD session intact
        spec_err = client.tool("open_project", {"path": "orcad/specctra.dsn"}, expect_error=True)
        self.assertIn("Specctra", spec_err["message"])
        still_orcad = client.tool("list_workspace_projects")
        self.assertEqual(still_orcad["active_project"]["path"], str(cutiepi_dst))
        self.assertEqual(still_orcad["active_project"]["kind"], "foreign")

        # 7. Open CutiePi with companion Variants.lst, save-as Format 2.0, and verify fidelity + persisted variant records
        opened_lst = client.tool("open_project", {
            "path": "orcad/CutiePi_V2.3-20210409.DSN",
            "source_files": ["Variants.lst"],
        })
        self.assertEqual(opened_lst["kind"], "foreign")
        self.assertEqual(opened_lst["format"], "foreign:orcad")
        imp_var = client.tool("import_design", {
            "paths": ["CutiePi_V2.3-20210409.DSN", "Variants.lst"],
            "mode": "save-as",
            "target_format": "2.0",
            "destination": "CutiePi-variants",
        })
        av_row = next((r for r in imp_var["report"]["kinds"] if r["kind"] == "Assembly variant"), None)
        self.assertIsNotNone(av_row, imp_var["report"]["kinds"])
        self.assertGreaterEqual(av_row["kept"], 1, av_row)
        saved_manifest = Path(imp_var["path"])
        self.assertTrue(saved_manifest.is_file(), saved_manifest)
        manifest_records = [json.loads(line) for line in saved_manifest.read_text(encoding="utf-8").splitlines() if line.strip()]
        variant_records = [r for r in manifest_records if r.get("kind") == "variant"]
        self.assertGreaterEqual(len(variant_records), 1, manifest_records)
        self.assertIn("Prod", {r.get("value", {}).get("name") for r in variant_records})


if __name__ == "__main__":
    unittest.main()
