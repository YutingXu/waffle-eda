"""Read a calculation through the existing MCP tools and inspect both exported sheets."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
import zlib

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
from native_sample import ensure_native_host


class CalculationOutput(unittest.TestCase):
    def test_read_only_and_static_fidelity(self):
        ensure_native_host()
        bindings = [{"id": "r", "name": "R5", "span": [0, 2],
                     "target": {"scope": "item", "itemId": "r5", "docId": "sheet", "field": "value"}}]
        def note(key, expression, inputs, y, order):
            return {"kind": "calculation", "id": key, "at": [10_000_000, y * 1_000_000],
                    "w": 50_000_000, "h": 18_000_000, "order": order, "text": expression,
                    "calculation": {"languageVersion": 1, "bindings": inputs, "assertions": []}}
        def jsonl(rows):
            return "".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n" for row in rows)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "libraries").mkdir()
            project = root / "Project.waffle"
            project.write_text(jsonl([
                {"kind": "project", "formatVersion": "2.0", "id": "calc-output", "name": "Tolerance notebook"},
                {"kind": "library", "id": "resistor", "order": "K", "path": "libraries/Resistor.wlib"},
                {"kind": "document", "id": "sheet", "docKind": "schematic", "name": "Timing", "order": "V", "path": "Timing.wsch"},
            ]), encoding="utf-8")
            (root / "libraries" / "Resistor.wlib").write_text(jsonl([
                {"kind": "library", "formatVersion": "2.0", "id": "resistor", "name": "Resistor"},
                {"kind": "librarySettings", "id": "resistor/settings", "value": {"prefix": "R", "symbol": {"pins": [], "shapes": []}}},
            ]), encoding="utf-8")
            (root / "Timing.wsch").write_text(jsonl([
                {"kind": "schematic", "formatVersion": "2.0", "id": "sheet"},
                note("live", "R5 * 2", bindings, 20, "U"),
                note("missing", "R404", [], 45, "j"),
                {"kind": "part", "id": "r5", "at": [0, 0], "def": "resistor", "order": "F", "ref": "R5", "value": "10k"},
                {"kind": "documentSettings", "id": "sheet/settings", "value": {"grid": 2540000, "notes": [], "outline": []}},
            ]), encoding="utf-8")
            original = {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}
            def call(name, **args):
                p = subprocess.run([sys.executable, "-B", str(ROOT / "mcp/server.py"), "--project", str(project), "--cli", name,
                                    "--args", json.dumps(args)], capture_output=True, text=True)
                self.assertEqual(p.returncode, 0, p.stderr or p.stdout)
                return json.loads(p.stdout)
            revision = call("project_summary")["file_revision"]
            expression = call("calculate", expression="R5 * 2", document_id="sheet")
            block = call("calculate", block_id="live", document_id="sheet")
            self.assertEqual(expression["result"]["display"], "20 kΩ")
            self.assertEqual(expression["result"], block["records"][0]["result"])
            self.assertEqual(revision, block["file_revision"])
            self.assertEqual(block["records"][0]["inputs"][0]["target"]["itemId"], "r5")
            self.assertIn("tolerance unknown", block["records"][0]["result"]["warnings"][0])
            broken = call("calculate", block_id="missing")["records"][0]["result"]
            self.assertFalse(broken["ok"])
            self.assertEqual(broken["diagnostic"]["span"], [0, 4])
            self.assertEqual(call("calculate", calculator="eseries", inputs={"value": 5000})["calculator"], "eseries")
            row = call("list_notebook", item_id="live")["rows"][0]
            self.assertEqual(row["evaluation"]["result"]["display"], "20 kΩ")
            self.assertEqual(row["evaluation"]["inputs"][0]["target"]["itemId"], "r5")
            printed = call("export_pdf", documents=["sheet"], date="2026-01-05T00:00:00Z")
            pdf = next(Path(temp).rglob("*.pdf")).read_bytes()
            self.assertEqual(printed["file_revision"], revision)
            streams = []
            for stream in re.findall(rb"stream\r?\n(.*?)\r?\nendstream", pdf, flags=re.S):
                try:
                    streams.append(zlib.decompress(stream))
                except zlib.error:
                    streams.append(stream)
            actual_text = ("FEFF" + "R5 * 2".encode("utf-16-be").hex()).upper().encode("ascii")
            self.assertIn(b"/ACTUALTEXT <" + actual_text + b">", b"\n".join(streams).upper())
            kicad = call("export_kicad", document_id="sheet")
            altium = call("export_altium")
            self.assertEqual({f["blockId"] for f in kicad["files"][0]["fidelity"]}, {"live", "missing"})
            self.assertEqual({f["blockId"]:f["status"] for f in altium["fidelity"]}, {"live":"static", "missing":"incomplete"})
            k = next(Path(temp).rglob("*.kicad_sch")).read_text(encoding="utf-8")
            self.assertIn("20 kΩ", k)
            a = next(Path(temp).rglob("*.SchDoc")).read_bytes()
            self.assertIn("20 kΩ".encode("utf-8"), a)
            self.assertTrue(any("missing" in n and "live bindings" in n for n in altium["diagnostics"]))
            self.assertEqual(original, {k: (root / k).read_bytes() for k in original})
            self.assertFalse(project.with_suffix(".waffle.bak").exists())


if __name__ == "__main__":
    unittest.main()

