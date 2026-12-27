"""Exercise the opt-in numeric command set over MCP stdio using saved Format 2."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import ROOT, authored_files, ensure_native_host, read_design, write_design
from board_runner import jsc_cli_path, load_jsc  # native_sample.py put mcp/ on the path

ENGINES = [*(["jsc-cli"] if jsc_cli_path() else []), *(["inprocess"] if load_jsc() else []), "node"]  # those this host has
# Loaded into a Node engine, so that a numeric update takes several calls on any computer: each look at the clock finds a time
# slice used up, and work that gave way goes on only after the next call. The engine asks for setImmediate once after each
# answer that an update is still pending, and those are logged.
SLICED = """let t = 0; performance.now = () => t += 6;
const next = setImmediate, timer = setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => ms ? timer(fn, ms, ...args) : next(fn, ...args);
globalThis.setImmediate = fn => { require("node:fs").appendFileSync(__filename + ".pending", "+"); return next(fn); };
"""


class NumericMCP(unittest.TestCase):
    def setUp(self):
        ensure_native_host()
        scratch = tempfile.TemporaryDirectory(prefix="waffle-numeric-mcp-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name) / "design"
        shutil.copytree(ROOT / "tests/fixtures/cad-native/calculation", self.root)

    def open_server(self, access, enable=True, *, manifest=None, extra_features=(), engine=None):
        features = (("numericFields",) if enable else ()) + tuple(extra_features)
        flags = [arg for feature in features for arg in ("--enable-butter", feature)]
        settings = {"ATRIUM_MCP_ENGINE": engine, "ATRIUM_MCP_TIMEOUT_S": "20"} if engine else {}
        if engine == "node":
            settings["NODE_OPTIONS"] = "--require " + json.dumps(str(self.sliced))
        process = subprocess.Popen([sys.executable, str(ROOT / "mcp/server.py"), "--project",
                                    str(manifest or self.root / "Project.waffle"), access, *flags],
                                   text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env={**os.environ, **settings})

        def stop():
            process.stdin.close()
            try:
                process.wait(timeout=10)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
                process.stdout.close()
                process.stderr.close()

        self.addCleanup(stop)
        seq = 0

        def call(method, params):
            nonlocal seq
            seq += 1
            process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": seq, "method": method, "params": params}) + "\n")
            process.stdin.flush()
            response = json.loads(process.stdout.readline())
            self.assertEqual(response.get("id"), seq, response)
            return response["result"]

        call("initialize", {"protocolVersion": "2025-11-25"})
        return call

    def tool(self, call, name, args=None, error=None):
        response = call("tools/call", {"name": name, "arguments": args or {}})
        result = response["structuredContent"] if "structuredContent" in response else json.loads(response["content"][0]["text"])
        if error:
            self.assertTrue(response["isError"], result)
            self.assertEqual(result["error"]["code"], error, result)
            return result["error"]
        self.assertFalse(response.get("isError"), result)
        return result

    @unittest.skipUnless((ROOT / "app/kernel/records/table-data.js").is_file(), "Needs the combined Task 42 and 53 sources.")
    def test_numeric_only_session_reads_and_writes_native_table_cell(self):
        folder = self.root / "paired"
        folder.mkdir()
        fixture = subprocess.check_output(["node", str(ROOT / "tests/notebook/butter-tables-commands.cjs"),
                                          "--fixture", str(folder)], text=True)
        info = json.loads(fixture)
        manifest, sheet = folder / "Tables.waffle", folder / info["member"]
        doc = {"documentId": info["documentId"]}
        setup = self.open_server("--allow-write", manifest=manifest, extra_features=("tables",))

        def run(call, feature, identifier, args, mode="read"):
            result = self.tool(call, "run_command", {"command": "butter." + feature + "." + identifier,
                                                   "args": args, "mode": mode})
            return {**result, **result.get("untrusted_design_text", {})}

        run(setup, "tables", "upgrade", {**doc, "itemId": info["itemId"]}, "write")
        table = run(setup, "tables", "create", {**doc, "x": 5, "y": 6, "rows": 2, "columns": 2}, "write")
        owner = {**doc, "itemId": table["itemId"]}
        grid = run(setup, "tables", "describe", owner)
        row, column = grid["rows"][0]["id"], grid["columns"][0]["id"]
        run(setup, "tables", "edit-axis", {**owner, "axis": "columns", "axisId": column,
                                          "action": "configure", "attributes": {"unit": "Ω"}}, "write")
        first = self.open_server("--allow-write", manifest=manifest)
        target = {"scope": "item", **owner, "path": ["cells", row, column, "value"]}
        blank = run(first, "numericFields", "inspect", {"target": target})
        self.assertIsNone(blank["value"])
        self.assertEqual(blank["spec"]["unit"], "Ω")
        old_sheet, old_manifest = sheet.read_bytes(), manifest.read_bytes()
        materialized = run(first, "numericFields", "set", {"target": target, "source": "2000 Ω + 1 kΩ"}, "write")
        self.assertTrue(materialized["ok"])
        self.assertEqual(materialized["value"], 3000)
        self.assertEqual(manifest.read_bytes(), old_manifest)
        self.assertEqual(set(old_sheet.splitlines()) - set(sheet.read_bytes().splitlines()), set())
        added, = set(sheet.read_bytes().splitlines()) - set(old_sheet.splitlines())
        self.assertEqual(json.loads(added)["kind"], "tableCell")
        bound = run(first, "numericFields", "set", {"target": target, "source": "= 5 kΩ"}, "write")
        self.assertTrue(bound["ok"])
        second = self.open_server("--allow-write", manifest=manifest)
        reopened = run(second, "numericFields", "inspect", {"target": target})
        self.assertEqual((reopened["value"], reopened["binding"]["source"]), ("5000", " 5 kΩ"))
        saved_owner = sheet.read_bytes()
        run(second, "numericFields", "clear", {"target": target}, "write")
        self.assertIsNone(run(second, "numericFields", "inspect", {"target": target})["binding"])
        self.assertEqual(sheet.read_bytes(), saved_owner)

    def test_every_edit_updates_bound_native_fields_before_save(self):
        """On every engine, for an edit that changes a source at once and for one that finishes after its call (a macro).
        What a field moves takes the locked dimension attached to it along, and a proposal leaves nothing for the next edit.
        Only Node has timers, so only there can an update give way between two calls: a count does so after every 128 objects."""
        self.sliced = self.root.parent / "sliced.cjs"
        self.sliced.write_text(SLICED)
        design = read_design(self.root / "Project.waffle")
        via = {"kind": "via", "id": "v", "x": 1, "y": 1, "diameter": .8, "drill": .4, "net": "A"}
        design["documents"].append({"id": "board", "kind": "pcb", "name": "Board", "grid": .25, "outline": [], "notes": [], "items": [
            via, {"kind": "track", "id": "t", "layer": "Top", "width": .2, "points": [[1, 40], [9, 40]], "net": "B"},
            {"kind": "graphic", "id": "d", "layer": "Mechanical", "width": .1, "locked": True, "points": [[1, 1], [30, 30]],
             "dimension": {"type": "aligned", "offset": 2, "refs": [{"id": "v", "at": [1, 1]}, None]}},
            *({"kind": "track", "id": f"t{n}", "layer": "Top", "width": .2, "points": [[n, 50], [n + .5, 50]], "net": "B"} for n in range(200))]})
        for engine in ENGINES:
            with self.subTest(engine=engine):
                self.updates_bound_fields(engine, write_design(self.root.parent / engine / "Project.waffle", design))

    def updates_bound_fields(self, engine, manifest):
        write = self.open_server("--allow-write", manifest=manifest, engine=engine)
        grid = {"scope": "document", "documentId": "timing", "path": ["grid"]}
        value = {"scope": "item", "documentId": "timing", "itemId": "r5", "path": ["value"]}
        place = lambda axis: {"scope": "item", "documentId": "board", "itemId": "v", "path": [axis]}

        def run(call, command, target, source=None):
            args = {"target": target}
            options = {"command": "butter.numericFields." + command, "args": args}
            if source is not None:
                args["source"] = source
            if command == "set":
                options["mode"] = "write"
            result = self.tool(call, "run_command", options)
            return {**result, **result.get("untrusted_design_text", {})}

        def board():
            items = {i["id"]: i for d in read_design(manifest)["documents"] if d["id"] == "board" for i in d["items"]}
            via, held = items["v"], items["d"]["dimension"]["refs"][0]["at"]
            self.assertEqual([via["x"], via["y"]], held, "the dimension follows the via")
            self.assertEqual(items["d"]["points"][0], held, "and is drawn there")
            return held

        self.assertEqual(run(write, "set", grid, "= count(part) * 1 mm")["value"], 2)
        run(write, "set", place("x"), "= R5.Value / 1 kΩ * 1 mm")
        run(write, "set", place("y"), "= count(track where width > 0.4 mm) * 1 mm + 3 mm")
        self.assertEqual(board(), [10, 3])
        generic = self.open_server("--allow-write", enable=False, manifest=manifest, extra_features=("macros",), engine=engine)
        self.tool(generic, "run_command", {"command": "new_revision", "args": {"letter": "A"}, "mode": "write"})  # its engine judges proposals
        pending = Path(f"{self.sliced}.pending")
        pending.unlink(missing_ok=True)
        self.tool(generic, "propose_component_edits", {"changes": [{"component_id": "r5", "field": "value", "value": "33 kΩ"}]})
        if engine == "node":  # the first answer is always pending: the update only starts in that call
            self.assertGreater(pending.stat().st_size, 1, "the count that follows the moved via gives way to another call")
        self.tool(generic, "delete_items", {"document_id": "timing", "ids": ["c3"], "mode": "write"})
        self.assertEqual(run(write, "inspect", grid)["value"], 1)
        self.assertEqual(board(), [10, 3])
        macro = {"format": "waffle-macro", "version": 1, "id": "01952010-a000-7000-8000-000000000001", "alias": "width", "name": "Width", "selectionOnly": False, "parameters": [],
                 "steps": [{"id": "01952010-a000-7000-8000-000000000002", "command": "butter.macros.set-track-width", "args": {"documentId": "board", "ids": ["t"], "width": .5}}]}
        self.tool(generic, "run_command", {"command": "butter.macros.run", "args": {"documentId": "board", "macro": macro}, "mode": "write"})
        self.assertEqual(board(), [10, 4])
        expression = "= R5.Value / 1 kΩ * 1 mm"
        self.assertEqual(run(write, "set", grid, expression)["value"], 10)
        self.assertEqual(run(write, "set", value, "22 kΩ")["value"], 22000)
        self.assertEqual(run(write, "inspect", grid)["value"], 22)
        self.assertEqual(board(), [22, 4])
        fresh = self.open_server("--read-only", manifest=manifest, engine=engine)
        self.assertEqual(run(fresh, "inspect", grid)["value"], 22)
        self.assertEqual(run(fresh, "evaluate", grid, expression)["value"], 22)
        # A field of a locked object keeps its value, and refuses nothing.
        design = read_design(manifest)
        item = lambda project, ident: next(i for d in project["documents"] for i in d["items"] if i["id"] == ident)
        item(design, "v")["locked"] = True
        held = write_design(self.root.parent / (engine + "-held") / "Project.waffle", design)
        edit = self.open_server("--allow-write", enable=False, manifest=held, engine=engine)
        self.tool(edit, "run_command", {"command": "edit_components", "args": {"document_id": "timing", "changes": [{"component_id": "r5", "value": "33 kΩ"}]}, "mode": "write"})
        after = read_design(held)
        self.assertEqual([item(after, "r5")["value"], item(after, "v")["x"], item(after, "d")["points"]], ["33 kΩ", 22, item(design, "d")["points"]])

    def test_flag_unit_diagnostic_scoped_writes_and_reopen(self):
        target = {"scope": "item", "documentId": "timing", "itemId": "r5", "path": ["value"]}
        before = authored_files(self.root)
        none = self.open_server("--read-only", enable=False)

        def command(call, identifier, args, mode=None, error=None):
            options = {"command": "butter.numericFields." + identifier, "args": args}
            if mode:
                options["mode"] = mode
            result = self.tool(call, "run_command", options, error=error)
            return {**result, **result.get("untrusted_design_text", {})}

        command(none, "inspect", {"target": target}, error="butter_disabled")
        self.assertEqual(authored_files(self.root), before)
        read = self.open_server("--read-only")
        catalogue = self.tool(read, "list_commands")
        for name in ("evaluate", "inspect", "set", "clear"):
            self.assertIn("butter.numericFields." + name, json.dumps(catalogue))
        self.assertEqual(command(read, "inspect", {"target": target})["value"], "10k")
        self.assertEqual(command(read, "evaluate", {"source": "10mil + 0.1mm", "unit": "mm"})["value"], .354)
        counted = command(read, "evaluate", {"source": "count(part) * 0.1 mm",
                                              "target": {"scope": "item", "documentId": "timing",
                                                         "itemId": "r5", "path": ["x"]}})
        self.assertEqual(counted["value"], .2)
        invalid = command(read, "evaluate", {"source": "=1 V", "target": target})
        self.assertEqual(invalid["diagnostic"]["span"], [1, 4])
        command(read, "set", {"target": target, "source": "11 kΩ"}, mode="write", error="write_not_allowed")
        self.assertEqual(authored_files(self.root), before)

        write = self.open_server("--allow-write")
        changed = command(write, "set", {"target": target, "source": "= 22 kΩ"}, mode="write")
        self.assertTrue(changed["ok"])
        self.assertEqual(changed["value"], 22000)
        current = command(write, "inspect", {"target": target})
        self.assertEqual(current["value"], "22000")
        self.assertEqual(current["binding"]["source"], " 22 kΩ")
        after = authored_files(self.root)
        self.assertEqual({name for name in before if before[name] != after[name]}, {"Timing.wsch", "Project.waffle"})
        fresh = self.open_server("--allow-write")
        self.assertEqual(command(fresh, "inspect", {"target": target})["binding"], current["binding"])
        cleared = command(fresh, "clear", {"target": target}, mode="write")
        self.assertTrue(cleared["ok"])
        inspected = command(fresh, "inspect", {"target": target})
        self.assertIsNone(inspected["binding"])
        self.assertEqual(inspected["value"], "22000")
        self.assertEqual(authored_files(self.root)["Timing.wsch"], after["Timing.wsch"])


if __name__ == "__main__":
    unittest.main()
