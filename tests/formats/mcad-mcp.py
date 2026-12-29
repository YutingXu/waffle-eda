"""ECAD-MCAD through the MCP server (mcp/mcad.py, docs/mcad.md):

- mcad_status is read-only, and with an enclosure STEP inside the project folder reports the
  component that collides with the enclosure boss;
- export_idx writes only into <project>-outputs/mcad/ and records the baseline as a proposal;
  with --allow-write and mode write, the project file gets the baseline;
- import_mcad_changes returns an MCAD edit's proposals; accepting finishes as a proposal or a write;
- files outside the project folder, unsupported files and XML with a DOCTYPE are refused.

Usage: python3 tests/formats/mcad-mcp.py [-v]
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import unittest
import sys as _test_sys
from pathlib import Path as _TestPath
_test_sys.path.insert(0, str((_TestPath(__file__).resolve().parent / "../support").resolve()))
from native_sample import authored_files, ensure_native_host, read_design

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
_spec = importlib.util.spec_from_file_location("mcp_authoring", ROOT / "tests/automation/mcp-authoring.py")
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)
Server = _mod.Server
FIX = ROOT / "tests" / "fixtures" / "mcad"
DATE = "2026-11-19T12:00:00Z"


class MCADTools(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="atrium-mcad-")).resolve()
        ensure_native_host()
        shutil.copytree(FIX / "native", self.dir, dirs_exist_ok=True)
        self.path = self.dir / "Board.waffle"
        shutil.copy(FIX / "tray.step", self.dir / "tray.step")
        # A zone away from UTC all year (no daylight saving): exchange files must not depend on the machine's zone.
        os.environ["TZ"], self.zone = "Asia/Kolkata", os.environ.get("TZ")
        self.server = Server(self, self.path, True)

    def tearDown(self):
        self.server.stop()
        if self.zone is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = self.zone
        shutil.rmtree(self.dir, ignore_errors=True)

    def call(self, name, args):
        return self.server.tool(name, args)

    def test_status_and_enclosure(self):
        before = authored_files(self.dir)
        s = self.call("mcad_status", {})
        self.assertIsNone(s["baseline"])
        self.assertEqual(s["board"]["parts"], 3)
        c = self.call("mcad_status", {"enclosure": "tray.step", "gap": 0.5, "derive": {"mode": "face", "z": 5, "up": False}})
        self.assertEqual(c["clearance"]["untrusted_design_text"]["designators"], ["J1"])
        self.assertEqual(c["clearance"]["findings"][0]["kind"], "collision")
        self.assertEqual([p["kind"] for p in c["derived"]["proposals"]], ["keepout-add"])
        self.assertEqual(authored_files(self.dir), before, "mcad_status changes nothing")
        self.assertFalse(list(self.dir.glob("*.waffle-ai")))

    def test_export_import_round_trip(self):
        out = self.call("export_idx", {"kind": "baseline", "date": DATE})
        idx = Path(out["files"][0]["path"])
        self.assertEqual(idx.parent, self.dir / "Board-outputs" / "mcad")
        self.assertEqual(out["problems"], [])
        # The saved project has an id of its own, which the golden's does not.
        text = re.sub(r"      <foundation:UserProperty (?:(?!</foundation:UserProperty>)[\s\S])*PROJECT_ID[\s\S]*?</foundation:UserProperty>\n", "", idx.read_text())
        self.assertNotEqual(text, idx.read_text())
        self.assertEqual(text, (FIX / "baseline.idx").read_text(), "the same baseline as the golden")
        self.assertRegex(out["frame"], r"^Units: mm\. .*Z = 0 is the outside of the board's bottom")
        self.assertTrue(out["proposal_file"].endswith(".waffle-ai"), out)
        # Write the baseline into the project, then simulate an MCAD move of R1.
        out = self.call("export_idx", {"kind": "baseline", "date": DATE, "mode": "write"})
        self.assertEqual(read_design(self.path)["documents"][0]["mcad"]["baseline"]["seq"], 1)
        text = idx.read_text()
        m = re.search(r'<foundation:Item id="IT_\d+" geometryType="COMPONENT">\s*<foundation:Name>R1</foundation:Name>[\s\S]*?</foundation:Item>', text)
        edited = text.replace(m.group(0), re.sub(r"(<pdm:tx>\s*<property:Value>)10<", r"\g<1>13<", m.group(0)))
        (self.dir / "from-mcad.idx").write_text(edited)
        r = self.call("import_mcad_changes", {"path": "from-mcad.idx"})
        self.assertEqual([p["kind"] for p in r["proposals"]], ["place"])
        self.assertEqual(r["proposals"][0]["after"]["x"], 13)
        self.assertEqual(r["untrusted_design_text"]["labels"], ["R1 moved"])
        self.assertTrue(r["proposal_file"].endswith(".waffle-ai"))
        r = self.call("import_mcad_changes", {"path": "from-mcad.idx", "accept": "all", "mode": "write"})
        self.assertEqual(r["accepted"], [r["proposals"][0]["id"]])
        saved = read_design(self.path)
        self.assertEqual(next(i for i in saved["documents"][0]["items"] if i["id"] == "pR1")["x"], 13)
        self.assertEqual(self.call("mcad_status", {})["inbox"]["accepted"], 1)
        resp = self.call("export_idx", {"kind": "response", "date": DATE})
        self.assertEqual((resp["stats"]["accepted"], resp["stats"]["rejected"]), (1, 0))
        self.assertNotIn("proposal_file", resp, "a response records nothing in the project unless asked")
        batch = resp["stats"]["batch"]
        self.assertEqual(self.call("mcad_status", {})["unanswered"], [batch])
        self.call("export_idx", {"kind": "response", "date": DATE, "record": True, "mode": "write"})
        self.assertEqual(self.call("mcad_status", {})["unanswered"], [])
        idf = self.call("export_idx", {"kind": "idf", "date": DATE})
        self.assertEqual(sorted(Path(f["path"]).suffix for f in idf["files"]), [".emn", ".emp"])
        for f in idf["files"]:
            self.assertIn(' 2026/11/19.12:00:00 1\n', Path(f["path"]).read_text(), "the IDF header date is the UTC time given")
        # Heights are in the library, which can come along.
        emn, emp = (Path(f["path"]) for f in idf["files"])
        (self.dir / "case.emn").write_text(emn.read_text())
        (self.dir / "case.emp").write_text(re.sub(r'("R0603" "res_0\.5" MM) 0\.5', r"\1 0.7", emp.read_text()))
        labels = lambda **a: self.call("import_mcad_changes", {"path": "case.emn", **a})["untrusted_design_text"]["labels"]
        self.assertRegex(" ".join(labels()), "library file .*not compared")
        self.assertEqual(labels(library="case.emp"), ["MCAD has another component height: R1 0.5 \u2192 0.7 mm (not applied; edit it in Waffle if intended)."])
        self.assertIn("inside", self.server.tool("import_mcad_changes", {"path": "case.emn", "library": "../case.emp"}, error=True))

    def test_encodings_and_local_edits(self):
        text = re.sub(r">R1<", ">R\u00e41<", (FIX / "baseline.idx").read_text())
        (self.dir / "latin.idx").write_bytes(text.replace('"UTF-8"', '"ISO-8859-1"').encode("latin-1"))
        (self.dir / "wide.idx").write_bytes(text.replace('"UTF-8"', '"UTF-16"').encode("utf-16"))
        for name in ("latin.idx", "wide.idx"):
            r = self.call("import_mcad_changes", {"path": name})
            self.assertEqual([p for p in r["proposals"] if p["status"] == "pending"], [], name)
        for label, raw in {"utf-16": b"R\xe41", "x-none": b"R\xe41", "GB2312": "R\u00e41".encode(), "gbk": b"\xd6\xd0", "windows-1254": b"R\xe41"}.items():
            body = text.replace('"UTF-8"', f'"{label}"').encode().replace("R\u00e41".encode(), raw)
            (self.dir / "odd.idx").write_bytes(body)
            r = self.call("import_mcad_changes", {"path": "odd.idx"})
            self.assertEqual([p for p in r["proposals"] if p["status"] == "pending"], [], label)
        read = lambda label, raw: sys.modules["mcad"]._text(b'<?xml version="1.0" encoding="' + label.encode() + b'"?><a>' + raw + b"</a>", "idx").split("<a>")[1][:-4]
        for label, raw, said in (("GB_2312-80", b"\xd6\xd0", "\u4e2d"), ("cp936", b"\xd6\xd0", "\u4e2d"), ("cp932", b"\x92\xef", "\u62b5"), ("CP949", b"\xc0\xfa", "\uc800"),
                                 ("UTF-8", "\u7535\u963b".encode() + b"\xff", "\u7535\u963b\ufffd"), ("UTF-8", b"R\xe4", "R\u00e4")):
            self.assertEqual(read(label, raw), said, label)

    def test_a_pending_proposal_over_a_later_edit_is_marked(self):
        text = (FIX / "baseline.idx").read_text()
        item = re.search(r'<foundation:Item id="IT_\d+" geometryType="COMPONENT">\s*<foundation:Name>R1</foundation:Name>[\s\S]*?</foundation:Item>', text).group(0)
        moved = text.replace(item, re.sub(r"(<pdm:tx>\s*<property:Value>)10<", r"\g<1>13<", item))
        self.call("import_mcad_changes", {"text": moved, "format": "idx", "mode": "write"})
        waiting = lambda: self.call("mcad_status", {})["untrusted_design_text"]["proposals"]
        self.assertEqual([p.get("changed_here") for p in waiting()], [None])
        touched = self.call("mcad_status", {"affected": True})["untrusted_design_text"]["proposals"][0]
        self.assertEqual((touched["nets"], touched["near"]), ([], []))
        idf = next(Path(f["path"]) for f in self.call("export_idx", {"kind": "idf", "date": DATE})["files"] if f["path"].endswith(".emn")).read_text()
        self.call("import_mcad_changes", {"text": re.sub(r"(?m)^10 (-10 0 0 TOP)", r"11 \1", idf), "format": "idf", "accept": "all", "mode": "write"})
        self.assertEqual([(p["key"], p["after"]["x"], p.get("changed_here")) for p in waiting()], [("pR1", 13, True)])
        # An edit made after the export the file answers, before the import, is marked too.
        self.call("export_idx", {"kind": "baseline", "date": DATE, "mode": "write"})
        sent = next((self.dir / "Board-outputs" / "mcad").glob("*-baseline.idx")).read_text()
        self.call("import_mcad_changes", {"text": re.sub(r"(?m)^10 (-10 0 0 TOP)", r"12 \1", idf), "format": "idf", "accept": "all", "mode": "write"})
        r = self.call("import_mcad_changes", {"text": sent, "format": "idx"})
        self.assertEqual([(p["key"], p.get("changed_here")) for p in r["proposals"] if p["key"] == "pR1"], [("pR1", True)])

    def test_accept_all_leaves_a_choice(self):
        text = (FIX / "baseline.idx").read_text()
        item = re.search(r'<foundation:Item id="IT_\d+" geometryType="COMPONENT">\s*<foundation:Name>R1</foundation:Name>[\s\S]*?</foundation:Item>', text).group(0)
        place = re.search(r"<pdm:ItemInstance [\s\S]*?</pdm:ItemInstance>", item).group(0)
        second = re.sub(r"(<pdm:tx>\s*<property:Value>)10<", r"\g<1>33<", re.sub(r'id="\w+"', 'id="II_second"', place, count=1))
        r = self.call("import_mcad_changes", {"text": text.replace(item, item.replace(place, place + second)), "format": "idx", "accept": "all"})
        self.assertEqual(([p.get("one_of_several_places") for p in r["proposals"]], r["accepted"]), ([True], []))
        self.assertRegex(r["errors"][0], "several places")

    def test_what_mcad_refused_is_reported_and_sent_again(self):
        self.call("export_idx", {"kind": "baseline", "date": DATE, "mode": "write"})
        ns = "http://www.prostep.org/EDMD/3.0/"
        answer = f"""<foundation:EDMDDataSet xmlns:foundation="{ns}foundation" xmlns:pdm="{ns}pdm" xmlns:computational="{ns}computational" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<foundation:Header/><foundation:Body><foundation:Item id="a"><pdm:ItemType>assembly</pdm:ItemType><pdm:Identifier><foundation:SystemScope>ATRIUM</foundation:SystemScope><foundation:Number>pR1</foundation:Number><foundation:Version>1</foundation:Version></pdm:Identifier></foundation:Item></foundation:Body>
<foundation:ProcessInstruction xsi:type="computational:EDMDProcessInstructionSendChanges"><computational:Changes><computational:NewItem>a</computational:NewItem><computational:Accepted>false</computational:Accepted><computational:Comment>hits the rib</computational:Comment></computational:Changes></foundation:ProcessInstruction></foundation:EDMDDataSet>"""
        r = self.call("import_mcad_changes", {"text": answer, "format": "idx", "mode": "write"})
        told = [{"number": "pR1", "label": "R1", "comment": "hits the rib"}]
        self.assertEqual((r["kind"], r["responses"], r["untrusted_design_text"]["refused"]), ("response", [{"number": "pR1", "accepted": False}], told))
        status = self.call("mcad_status", {})
        self.assertEqual(status["changes_since_baseline"], {"added": 1, "changed": 0, "removed": 0})
        self.assertEqual(status["untrusted_design_text"]["received"][0]["refused"], told)

    def test_kicad_models(self):
        """A model that a KiCad part only names is read from the folders the server was given, and from no other."""
        library = self.dir / "libraries" / "R0603.wlib"
        lines = [json.loads(row) for row in library.read_text().splitlines()]
        link, own = "${KICAD10_3DMODEL_DIR}/Box.3dshapes/tray.step", "${KIPRJMOD}/tray.step"
        for row in lines:
            if row["kind"] == "librarySettings":
                row["value"]["footprint"]["model3d"] = {"file": link, "offset": [0, 0, 2000000], "rotation": [0, 0, 0], "source": "kicad", "more": [{"modelId": "k2", "offset": [0, 0, 0], "rotation": [0, 0, 0]}]}
                row["value"]["footprint"]["bodyModels"] = [{"id": "k2", "file": "tray.step", "link": own}]
        library.write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in lines))
        with tempfile.TemporaryDirectory(prefix="atrium-kicad-models-") as folder:
            models = Path(folder).resolve()
            (models / "3dmodels" / "Box.3dshapes").mkdir(parents=True)
            shutil.copy(FIX / "tray.step", models / "3dmodels" / "Box.3dshapes" / "tray.step")
            def run(granted):
                self.server.stop()
                before = os.environ.pop("ATRIUM_LIBRARY_FOLDERS", None)
                if granted:
                    os.environ["ATRIUM_LIBRARY_FOLDERS"] = str(models)
                try:
                    self.server = Server(self, self.path, True)
                finally:
                    os.environ.pop("ATRIUM_LIBRARY_FOLDERS", None)
                    if before is not None:
                        os.environ["ATRIUM_LIBRARY_FOLDERS"] = before
                step = self.call("export_step", {"copper": False, "silkscreen": False})
                kicad = self.call("export_kicad", {"document_id": "pcb1"})
                idx = self.call("export_idx", {"kind": "baseline", "date": DATE})
                return step, kicad, Path(idx["files"][0]["path"]).read_text()
            step, kicad, near = run(False)
            self.assertTrue(any(link + " was not found in a KiCad 3D model folder" in note for note in step["notes"]), step["notes"])
            self.assertFalse(any(own in note for note in step["notes"]), step["notes"])
            whole, again, far = run(True)
            self.assertFalse(any("was not found" in note for note in whole["notes"]), whole["notes"])
            self.assertGreater(whole["bytes"], step["bytes"], "the model of KiCad's folder is in the file")
            tall = "<property:Value>13</property:Value>"  # the tray is 11 mm high, and KiCad's stands 2 mm over the board
            self.assertEqual((tall in near, tall in far), (False, True), "the height of the part comes from it too")
            for out in (kicad, again):
                board = next(Path(f["path"]) for f in out["files"] if f["name"].endswith(".kicad_pcb"))
                self.assertEqual([f["name"] for f in out["files"] if f["name"].endswith(".step")], ["Board.3dshapes/tray.step"])
                self.assertEqual((board.parent / "Board.3dshapes" / "tray.step").read_bytes(), (FIX / "tray.step").read_bytes())
                self.assertIn('(model "' + link + '"', board.read_text())
                self.assertIn('(model "${KIPRJMOD}/Board.3dshapes/tray.step"', board.read_text())
            # The saved project keeps the names, not the files.
            self.assertNotIn("stepText", library.read_text())
            # The same server follows a file that goes, comes back and gives way to another one.
            def values():
                idx = self.call("export_idx", {"kind": "baseline", "date": DATE})
                return tall in Path(idx["files"][0]["path"]).read_text()
            file = models / "3dmodels" / "Box.3dshapes" / "tray.step"
            self.assertTrue(values())
            file.unlink()
            self.assertFalse(values(), "the file is gone")
            shutil.copy(FIX / "tray.step", file)
            self.assertTrue(values(), "it is back")
            file.write_text("ISO-10303-21;\nEND-ISO-10303-21;\n")
            self.assertFalse(values(), "another file is there")

    def test_kicad_model_paths(self):
        """A name in a board opens no file outside the folder it stands for."""
        import kicad_models
        from types import SimpleNamespace
        project = self.dir / "project"
        project.mkdir()
        shutil.copy(FIX / "tray.step", self.dir / "outside.step")
        shutil.copy(FIX / "tray.step", project / "inside.step")
        (project / "way-out.step").symlink_to(self.dir / "outside.step")
        automation = SimpleNamespace(server=SimpleNamespace(path=project / "Board.waffle"))
        self.assertTrue(kicad_models.read(automation, "${KIPRJMOD}/inside.step"))
        for link in ("${KIPRJMOD}/../outside.step", "${KIPRJMOD}/way-out.step", "${KIPRJMOD}//" + str(self.dir / "outside.step"),
                     "${KIPRJMOD}/Board.waffle", "${HOME}/outside.step", str(self.dir / "outside.step")):
            self.assertIsNone(kicad_models.read(automation, link), link)

    def test_refusals(self):
        (self.dir / "bad.idx").write_text('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>')
        for args, pattern in [({"path": "../outside.idx"}, "inside"), ({"path": "/etc/hosts"}, "inside"), ({"path": "tray.txt"}, "path tray.txt is not a supported file"),
                              ({"path": "bad.idx"}, "document type declaration"), ({}, "path")]:
            text = self.server.tool("import_mcad_changes", args, error=True)
            self.assertIn(pattern, text)
        self.server.tool("export_idx", {"kind": "baseline", "output_dir": "../x"}, error=True)


if __name__ == "__main__":
    unittest.main()
