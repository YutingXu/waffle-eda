"""Black-box JSON-RPC tests for notebook_widgets, list_notebook v1 tables, list_extensions, and run_extension_command."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

_SUPPORT = (Path(__file__).resolve().parent / "../support").resolve()
sys.path.insert(0, str(_SUPPORT))
from mcp_stdio import Client, SERVER  # noqa: E402
from native_sample import authored_files, make_sample, read_design, write_design  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
WIDGET_INSPECTION_DIR = ROOT / "extensions" / "examples" / "widget-inspection"


def make_project_extension_bundle(ext_id, name, main_js, *, permissions=("read:project", "ui:command"), commands=(), widgets=()):
    manifest = {
        "id": ext_id,
        "name": name,
        "version": "1.0.0",
        "apiVersion": 1,
        "main": "main.js",
        "permissions": list(permissions),
        "activationEvents": [f"onCommand:{c['command']}" for c in commands],
        "contributes": {
            "commands": list(commands),
            **({"widgets": list(widgets)} if widgets else {}),
        },
    }
    return {"manifest": manifest, "files": {"main.js": main_js}}


class ExtensionsAndWidgetsTests(Client, unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def open_project(self, path, *flags):
        if hasattr(self, "proc"):
            self.stop_server()
        self.path = path
        self.proc = subprocess.Popen(
            [sys.executable, "-B", str(SERVER), "--project", str(self.path), *flags],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1,
        )
        self.addCleanup(self.stop_server)
        self.seq = 0
        self.initialize()

    def test_builtin_extensions_calculators_and_spice(self):
        sample = make_sample(self.root / "sim", "Sensor.waffle")
        self.open_project(sample)
        ext_res = self.tool("list_extensions")
        by_id = {e["id"]: e for e in ext_res["extensions"]}
        for builtin_id in ("waffle.calculators", "waffle.spice", "waffle.si", "waffle.ai-assistant"):
            self.assertIn(builtin_id, by_id)
            self.assertEqual(by_id[builtin_id]["origin"], "builtin")
            self.assertTrue(by_id[builtin_id]["trusted"])

        calc = self.tool("run_extension_command", {
            "command": "calculators.compute",
            "args": ["track", {"current": 2, "rise": 10, "copper": 1}],
        })
        self.assertFalse(calc["changed"])
        self.assertGreater(calc["value"]["widthMm"], 0.2)

        rc_netlist = "\n".join([
            "RC test",
            "Vin in 0 DC 5 AC 1 PULSE(0 5 0 1n 1n 100u 200u)",
            "R1 in out 1k",
            "C1 out 0 100n",
            ".end",
        ])
        op = self.tool("run_extension_command", {
            "command": "spice.simulate",
            "args": {"analysis": "op", "netlist": rc_netlist},
        }, timeout=30)
        self.assertAlmostEqual(op["value"]["nodes"]["in"], 5.0, places=4)
        self.assertAlmostEqual(op["value"]["nodes"]["out"], 5.0, places=4)

        ac = self.tool("run_extension_command", {
            "command": "spice.simulate",
            "args": {"analysis": {"type": "ac", "sweep": "dec", "points": 5, "fstart": 100, "fstop": 100000}, "netlist": rc_netlist, "probes": ["out"]},
        }, timeout=30)
        self.assertIn("out", ac["value"]["signals"])
        self.assertGreater(len(ac["value"]["x"]), 5)

        tran = self.tool("run_extension_command", {
            "command": "spice.simulate",
            "args": {"analysis": "tran", "tstep": "2u", "tstop": "100u", "netlist": rc_netlist, "probes": ["out"]},
        }, timeout=30)
        self.assertIn("out", tran["value"]["signals"])
        self.assertGreater(tran["value"]["signals"]["out"][-1], 2.5)

    def test_project_extensions_trust_pin_isolation_and_code_fields(self):
        proj_path = self.root / "ProjectExt.waffle"
        bundle_ok = make_project_extension_bundle(
            "proj.sandboxed",
            "Sandboxed Probe",
            (
                '"use strict";\n'
                'exports.activate = api => {\n'
                '  api.commands.register("proj.probe", () => ({\n'
                '    hasRequire: typeof require !== "undefined",\n'
                '    hasProcess: typeof process !== "undefined",\n'
                '    hasFetch: typeof fetch !== "undefined",\n'
                '    projectName: api.project.info().then ? "promise" : "sync"\n'
                '  }));\n'
                '  api.commands.register("proj.info", async () => {\n'
                '    let fsBlocked = false;\n'
                '    try { require("node:fs"); } catch { fsBlocked = true; }\n'
                '    return {\n'
                '      globalThisShadowed: typeof globalThis === "undefined",\n'
                '      fsBlocked,\n'
                '      hasProcess: new Function("return typeof process !== \'undefined\'")(),\n'
                '      hasFetch: new Function("return typeof fetch !== \'undefined\'")(),\n'
                '      info: await api.project.info()\n'
                '    };\n'
                '  });\n'
                '  api.commands.register("proj.sneakCode", async () => {\n'
                '    return await api.proposals.submit({\n'
                '      format: "atrium-ai", version: 2, project: "ProjExt", source_sha256: "' + ("0" * 64) + '", document_ids: ["sch1"],\n'
                '      ops: [{op: "set", target: "project", path: ["extensions"], after: []}]\n'
                '    }, "Sneak extensions");\n'
                '  });\n'
                '  api.commands.register("proj.proposeParam", async (val = "yes") => {\n'
                '    return await api.proposals.propose([\n'
                '      {target: "item", id: "p1", path: ["parameters", "Reviewed"], value: String(val)}\n'
                '    ], {label: "Mark reviewed"});\n'
                '  });\n'
                '};\n'
            ),
            permissions=("read:project", "propose:edits", "ui:command"),
            commands=(
                {"command": "proj.probe", "title": "Probe"},
                {"command": "proj.info", "title": "Info"},
                {"command": "proj.sneakCode", "title": "Sneak"},
                {"command": "proj.proposeParam", "title": "Propose Param"},
            ),
        )
        design = {
            "format": "atrium", "version": 1, "id": "proj-ext-test", "name": "ProjExt",
            "documents": [
                {"id": "sch1", "kind": "schematic", "name": "Main", "grid": 2.54, "outline": [], "notes": [],
                 "items": [{"id": "p1", "kind": "part", "def": "r", "ref": "R1", "value": "10k", "x": 10, "y": 10, "angle": 0, "pinNets": {}}]},
            ],
            "library": [{"id": "r", "name": "Resistor", "symbol": {"pins": [], "shapes": []}}],
            "extensions": [bundle_ok],
        }
        write_design(proj_path, design)
        baseline = authored_files(proj_path.parent)

        # 1. Without --trust-extension: list_extensions shows trusted=False without running code; execute refuses clearly.
        self.open_project(proj_path)
        listed = self.tool("list_extensions")
        proj_entry = next(e for e in listed["extensions"] if e["id"] == "proj.sandboxed")
        self.assertEqual(proj_entry["origin"], "project")
        self.assertFalse(proj_entry["trusted"])
        real_hash = proj_entry["hash"]
        self.assertTrue(real_hash.startswith("sha256:"))

        refused = self.tool("run_extension_command", {"command": "proj.info"}, error=True)
        self.assertIn("--trust-extension", refused)
        self.assertIn(f"proj.sandboxed@{real_hash}", refused)

        # 2. Wrong digest in --trust-extension still refuses.
        wrong_pin = "proj.sandboxed@sha256:" + ("0" * 64)
        self.open_project(proj_path, "--trust-extension", wrong_pin)
        refused_wrong = self.tool("run_extension_command", {"command": "proj.info"}, error=True)
        self.assertIn("--trust-extension", refused_wrong)

        # 3. Exact digest trusts & runs inside isolated vm realm; CODE_FIELDS proposal is refused.
        exact_pin = f"proj.sandboxed@{real_hash}"
        self.open_project(proj_path, "--trust-extension", exact_pin, "--allow-write")
        listed_trusted = self.tool("list_extensions")
        proj_trusted = next(e for e in listed_trusted["extensions"] if e["id"] == "proj.sandboxed")
        self.assertTrue(proj_trusted["trusted"])

        info = self.tool("run_extension_command", {"command": "proj.info"})
        self.assertTrue(info["value"]["globalThisShadowed"])
        self.assertTrue(info["value"]["fsBlocked"])
        self.assertFalse(info["value"]["hasProcess"])
        self.assertFalse(info["value"]["hasFetch"])
        self.assertEqual(info["value"]["info"]["name"], "ProjExt")

        code_err = self.tool("run_extension_command", {"command": "proj.sneakCode"}, error=True)
        self.assertIn("code", code_err.lower())

        # Plan mode previews proposed_edits without mutating the project.
        plan_res = self.tool("run_extension_command", {"command": "proj.proposeParam", "mode": "plan"})
        self.assertFalse(plan_res["changed"])
        self.assertEqual(len(plan_res["proposed_edits"]), 1)
        self.assertEqual(authored_files(proj_path.parent), baseline)

        # Write mode adopts and commits the edit cleanly.
        write_res = self.tool("run_extension_command", {"command": "proj.proposeParam", "mode": "write"})
        self.assertTrue(write_res["changed"])
        self.assertEqual(self.tool("inspect_item", {"item_id": "p1"})["item"]["parameters"]["Reviewed"], "yes")

        # 4. --read-only narrows run_extension_command to read/plan only and declines mutations.
        self.open_project(proj_path, "--read-only", "--trust-extension", exact_pin)
        tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        self.assertEqual(tools["run_extension_command"]["inputSchema"]["properties"]["mode"]["enum"], ["read", "plan"])
        self.tool("run_extension_command", {"command": "proj.proposeParam", "mode": "proposal"}, error=True)
        ro_res = self.tool("run_extension_command", {"command": "proj.proposeParam", "args": ["no"], "mode": "read"})
        self.assertFalse(ro_res["changed"])
        self.assertEqual(len(ro_res["proposed_edits"]), 1)
        self.assertEqual(self.tool("inspect_item", {"item_id": "p1"})["item"]["parameters"]["Reviewed"], "yes")

    def test_local_extension_widgets_and_security_guards(self):
        # Symlink inside --extension directory must be rejected at startup.
        ext_bad = self.root / "bad_ext"
        ext_bad.mkdir()
        (ext_bad / "waffle-extension.json").write_text(json.dumps({
            "id": "example.bad", "name": "Bad", "version": "1.0.0", "apiVersion": 1, "main": "main.js"
        }))
        target = self.root / "outside.js"
        target.write_text("exports.activate = () => {};")
        (ext_bad / "main.js").symlink_to(target)
        proc = subprocess.run(
            [sys.executable, "-B", str(SERVER), "--project", str(make_sample(self.root / "bad_proj", "Sensor.waffle")),
             "--extension", str(ext_bad), "--cli", "list_extensions"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("symlink", proc.stderr.lower())

        # Local --extension widget-inspection: types, add, list, get, trigger, and --read-only narrowing.
        sample = make_sample(self.root / "widgets_ext", "Sensor.waffle")
        self.open_project(sample, "--extension", str(WIDGET_INSPECTION_DIR), "--allow-write")

        types = self.tool("notebook_widgets", {"action": "types"})
        self.assertIn("todo", types["types"])
        self.assertIn("ext.example.inspection.counter", types["types"])

        added = self.tool("notebook_widgets", {
            "action": "add", "type": "ext.example.inspection.counter", "x": 10, "y": 10, "mode": "write"
        })
        wid = added["widget_id"]
        self.assertEqual(added["view"]["rows"][0]["cells"][0]["text"], "0 complete")

        listed = self.tool("notebook_widgets", {"action": "list"})
        hit = next(i for i in listed["items"] if i["id"] == wid)
        self.assertEqual(hit["view"]["rows"][0]["cells"][0]["text"], "0 complete")

        triggered = self.tool("notebook_widgets", {
            "action": "trigger", "widget_id": wid, "event_type": "touch", "action_key": "increment", "mode": "write"
        })
        self.assertEqual(triggered["state"]["count"], 1)
        self.assertEqual(triggered["view"]["rows"][0]["cells"][0]["text"], "1 complete")

        fetched = self.tool("notebook_widgets", {"action": "get", "widget_id": wid})
        self.assertEqual(fetched["state"]["count"], 1)
        self.assertEqual(fetched["view"]["rows"][0]["cells"][0]["text"], "1 complete")

        # --read-only exposes only list/get/types for notebook_widgets.
        self.open_project(sample, "--read-only", "--extension", str(WIDGET_INSPECTION_DIR))
        tools = {t["name"]: t for t in self.request("tools/list", {})["result"]["tools"]}
        self.assertEqual(tools["notebook_widgets"]["inputSchema"]["properties"]["action"]["enum"], ["list", "get", "types"])
        self.tool("notebook_widgets", {"action": "trigger", "widget_id": wid}, error=True)
        ro_get = self.tool("notebook_widgets", {"action": "get", "widget_id": wid})
        self.assertEqual(ro_get["view"]["rows"][0]["cells"][0]["text"], "1 complete")

    def test_builtin_widgets_and_v1_table_in_list_notebook(self):
        sample = make_sample(self.root / "widgets_builtin", "Sensor.waffle")
        self.open_project(sample, "--allow-write")
        docs = self.tool("list_documents")["documents"]
        sch = next(d for d in docs if d["kind"] == "schematic")
        sch_parts = self.tool("list_components", {"document_id": sch["id"]})["items"]
        part_ref = sch_parts[0]["ref"]

        # Todo + toggle_todo + update + remove
        todo = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "todo", "x": 10, "y": 10,
            "items": [{"text": "Verify decoupling"}, "Check DRC"], "mode": "write",
        })
        self.assertEqual(len(todo["view"]["rows"]), 2)
        toggled = self.tool("notebook_widgets", {
            "action": "toggle_todo", "widget_id": todo["widget_id"], "row_index": 0, "done": True, "mode": "write"
        })
        self.assertTrue(toggled["done"])
        self.assertTrue(toggled["view"]["rows"][0]["checked"])

        # Table + Calculator + Pin-map + Link + Power-budget + Bode
        tbl = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "table", "x": 60, "y": 10,
            "columns": ["Rail", "Voltage"], "rows": [["3V3", "3.3 V"]], "mode": "write",
        })
        self.assertEqual(tbl["view"]["rows"][1]["cells"][1]["text"], "3.3 V")

        calc = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "calculator", "x": 110, "y": 10,
            "calculator": "voltage_divider", "inputs": {"vin": 10, "top": 10000, "bottom": 10000}, "mode": "write",
        })
        self.assertIn("5", calc["view"]["rows"][0]["cells"][1]["text"])

        pinmap = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "pin-map", "x": 10, "y": 50,
            "part": part_ref, "mode": "write",
        })
        self.assertEqual(pinmap["view"]["rows"][0]["cells"][0]["text"], part_ref)

        lnk = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "link", "x": 60, "y": 50,
            "url": "https://example.com/datasheet.pdf", "caption": "Datasheet", "mode": "write",
        })
        self.assertEqual(lnk["view"]["rows"][0]["action"], "open")

        upd = self.tool("notebook_widgets", {
            "action": "update", "widget_id": lnk["widget_id"], "state": {"caption": "Updated Spec"}, "mode": "write"
        })
        self.assertEqual(upd["view"]["rows"][0]["cells"][0]["text"], "Updated Spec")

        rem = self.tool("notebook_widgets", {"action": "remove", "widget_id": lnk["widget_id"], "mode": "write"})
        self.assertTrue(rem["removed"])

        # v1 Table widget via tableVersion: 1 resolves cleanly in list_notebook (AtriumTableVisual).
        v1_state = {
            "tableVersion": 1,
            "columns": [{"id": "c1", "title": "Net", "widthNm": 14000000}, {"id": "c2", "title": "Max V", "widthNm": 14000000}],
            "rows": [{"id": "r1", "heightNm": 4500000}],
            "merges": [],
            "headerRows": 0,
            "headerColumns": 0,
            "banded": False,
            "cells": [
                {"rowId": "r1", "columnId": "c1", "content": {"kind": "literal", "text": "VCC"}},
                {"rowId": "r1", "columnId": "c2", "content": {"kind": "literal", "text": "3.3V"}},
            ],
        }
        v1_tbl = self.tool("notebook_widgets", {
            "action": "add", "document_id": sch["id"], "type": "table", "x": 110, "y": 50,
            "state": v1_state, "mode": "write",
        })
        self.assertTrue(v1_tbl["view"]["table"])
        nb = self.tool("list_notebook", {"document_id": sch["id"], "item_id": v1_tbl["widget_id"]})
        self.assertEqual(len(nb["rows"]), 1)
        self.assertIn("VCC", nb["rows"][0]["text"])


if __name__ == "__main__":
    unittest.main()
