"""What follows an edit made through the MCP server (app/kernel/transactions/commit.js), through its tools: the answers name
the design as it stands once everything has followed, the notes say what the person would be told in the editor, and a
locked object that only follows refuses nothing."""
import copy
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

_SUPPORT = (Path(__file__).resolve().parent / "../support").resolve()
sys.path.insert(0, str(_SUPPORT))
from mcp_stdio import Client, SERVER  # noqa: E402
from native_sample import read_design, write_design  # noqa: E402

PINS = [{"number": "1", "name": "1", "x": -2.54, "y": 0}, {"number": "2", "name": "2", "x": 2.54, "y": 0}]


def part(ident, ref, x, y=7.62, **more):
    return {"id": ident, "kind": "part", "def": "r", "ref": ref, "value": "10k", "x": x, "y": y, "angle": 0, "pinNets": {}, **more}


def via(ident, x, **more):
    return {"id": ident, "kind": "via", "x": x, "y": 10, "diameter": .6, "drill": .3, "net": "", "layer": "Multi", **more}


def design():
    """A sheet whose channel CH2 follows CH1, and a board with a dimension on two vias."""
    frame = lambda ident, x: {"id": ident, "kind": "textframe", "role": "frame", "x": x, "y": 0, "w": 38.1, "h": 38.1, "text": ident}
    channel = lambda n, role, a: {"id": f"c{n}", "label": f"CH{n}", "role": role, "ordinal": n, "dx": (n - 1) * 50.8, "dy": 0, "frameId": f"f{n}", "members": {"a": a}}
    return {
        "format": "atrium", "version": 1, "id": "followers", "name": "Followers",
        "documents": [
            {"id": "sheet", "kind": "schematic", "name": "Amps", "grid": 2.54, "outline": [], "notes": [],
             "items": [frame("f1", 0), frame("f2", 50.8), part("a1", "R1_CH1", 10.16), part("a2", "R1_CH2", 60.96), part("lone", "R9", 10.16, 76.2)],
             "channelGroups": [{"id": "g", "prefix": "CH", "channels": [channel(1, "master", "a1"), channel(2, "linked", "a2")]}]},
            {"id": "board", "kind": "pcb", "name": "Board", "grid": .5, "outline": [[0, 0], [80, 0], [80, 60], [0, 60]], "notes": [],
             "items": [via("v1", 10), via("v2", 30), via("v3", 50),
                       {"id": "dim", "kind": "graphic", "layer": "Mechanical 1", "width": .1, "points": [[10, 10], [30, 10]],
                        "dimension": {"type": "aligned", "offset": 3, "refs": [{"id": "v1"}, {"id": "v2"}], "anchor": [[10, 10], [30, 10]]}}]},
        ],
        "library": [{"id": "r", "name": "Resistor", "prefix": "R", "symbol": {"pins": PINS, "shapes": []}}],
    }


class Followers(Client, unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.opened = 0

    def open_design(self, project):
        self.opened += 1
        self.path = Path(self.temp.name) / str(self.opened) / "Followers.waffle"
        self.path.parent.mkdir()
        write_design(self.path, project)
        self.start()

    def start(self, *options):
        if hasattr(self, "proc"):
            self.stop_server()
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--allow-write", *options],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        self.addCleanup(self.stop_server)
        self.seq = 0
        self.initialize()

    def write(self, name, args, error=False):
        return self.tool(name, {**args, "mode": "write"}, error=error, timeout=60)

    def command(self, name, args, error=False):
        return self.write("run_command", {"command": name, "args": args}, error)

    def item(self, doc, ident):
        return next((i for i in self.items(doc) if i["id"] == ident), None)

    def items(self, doc):
        return next(d for d in read_design(self.path)["documents"] if d["id"] == doc)["items"]

    def notes(self, answer):
        """The notes, wherever an answer has them: always marked as text of the design."""
        for at in (answer, answer.get("result", {})):
            if isinstance(at, dict):
                if "notes" in at:
                    self.assertTrue(answer.get("untrusted_design_text"))
                    return " ".join(at["notes"])
        text = answer.get("untrusted_design_text")
        return " ".join(text.get("notes", [])) if isinstance(text, dict) else ""

    def test_answers_name_what_the_settled_design_has(self):
        self.open_design(design())
        placed = self.write("place_part", {"def": "r", "sheet": "sheet", "x": 20.32, "y": 20.32})
        now = self.item("sheet", placed["id"])
        self.assertRegex(now["ref"], r"_CH1")
        self.assertEqual(placed["untrusted_design_text"]["ref"], now["ref"])
        copy_ = self.command("duplicate", {"document_id": "sheet", "ids": ["a1"], "dx": 0, "dy": 20.32})
        text = str(copy_)
        self.assertEqual(copy_["untrusted_design_text"]["items"], [{"id": i, "ref": self.item("sheet", i)["ref"]} for i in copy_["ids"]])
        self.assertNotRegex(text, r"'R\d+'", "no designator from before the edit settled")
        label = self.write("add_net_label", {"sheet": "sheet", "x": 7.62, "y": 7.62, "text": "OUT"})
        self.assertEqual(label["untrusted_design_text"]["text"], self.item("sheet", label["id"])["text"])

    def test_notes_say_what_followed(self):
        # An override of a linked channel, and a channel that no longer fits its Master.
        self.open_design(design())
        kept = self.command("edit_components", {"document_id": "sheet", "changes": [{"component_id": "a2", "value": "22k"}]})
        self.assertRegex(self.notes(kept), r"CH2 keeps its own R1_CH2 comment")
        gone = self.write("run_script", {"code": "return (await api.transaction('Take out', tx => tx.remove('a2'))).notes;"})
        self.assertRegex(self.notes(gone), r"CH2 unlinked")
        self.assertIn("CH2 unlinked", str(gone["result"]), "the transaction's own answer says so too")
        self.assertNotIn("notes", self.command("edit_components", {"document_id": "sheet", "changes": [{"component_id": "lone", "value": "1k"}]}).get("result", {}))

    def test_deleting_in_a_linked_channel_names_the_way(self):
        self.open_design(design())
        self.assertRegex(self.write("delete_items", {"document_id": "sheet", "ids": ["a2"]}, error=True), r"run_script")

    def test_a_board_left_unsettled_is_said_once(self):
        project = design()
        dim = project["documents"][1]["items"][3]
        dim["points"], dim["dimension"]["anchor"] = [[10, 10], [25, 10]], [[10, 10], [25, 10]]
        self.open_design(project)
        first = self.write("delete_items", {"document_id": "board", "ids": ["v3"]})
        self.assertRegex(self.notes(first), r"1 teardrop or attached dimension of Board")
        self.assertEqual(self.item("board", "dim")["points"], [[10, 10], [30, 10]])
        self.assertEqual(self.notes(self.write("delete_items", {"document_id": "sheet", "ids": ["lone"]})), "")

    def test_a_locked_follower_refuses_nothing(self):
        project = design()
        for items, ident in ((project["documents"][0]["items"], "a2"), (project["documents"][1]["items"], "dim")):
            next(i for i in items if i["id"] == ident)["locked"] = True
        self.open_design(project)
        self.write("run_script", {"code": "await api.transaction('Move', tx => { tx.update('a1', {value: '4k7'}); tx.move('v2', 5, 0); });"})
        self.assertEqual([self.item("sheet", "a2")["value"], self.item("board", "dim")["points"]], ["4k7", [[10, 10], [35, 10]]])
        asked = self.write("run_script", {"code": "await api.transaction('Move', tx => tx.move('dim', 5, 0));"})
        self.assertEqual([asked["transactions"], asked["changes"]], [0, 0], "the locked object itself is not moved")
        self.assertIn("locked", str(asked["log"]))
        # A command that moves the objects under it, and one asked to take locked objects along.
        self.command("rotate", {"document_id": "board", "ids": ["v1", "v2"]})
        ends = lambda: [[round(v, 6) for v in p] for p in self.item("board", "dim")["points"]]
        on = lambda: [[round(self.item("board", i)[k], 6) for k in "xy"] for i in ("v1", "v2")]
        self.assertEqual(ends(), on())
        self.command("rotate", {"document_id": "board", "ids": ["v1", "v2", "dim"], "include_locked": True})
        self.assertEqual(ends(), on())

    def test_a_butter_command_loads_what_follows_it(self):
        # A command that runs once waits for the code of the teardrops; one that is refused ends, and the session goes on.
        project = design()
        project["documents"][1]["items"] += [via("v4", 60, net="N"), {"id": "t", "kind": "track", "layer": "Top", "width": .3, "net": "N", "points": [[60, 10], [70, 10]]},
                                             {"id": "held", "kind": "track", "layer": "Top", "width": .3, "net": "M", "points": [[60, 30], [70, 30]], "locked": True}]
        self.open_design(project)
        self.command("teardrops", {"document_id": "board", "action": "add", "ids": ["v4"]})
        drop = lambda: [i for i in self.items("board") if i.get("teardrop")]
        before = drop()
        self.assertEqual(len(before), 1)
        # Create two tables on the channelled sheet and lock one: table-commands.js does not pre-check item.locked, so
        # butter.tables.configure enters butterResult, loads channels, deletes its job and is refused by WaffleCommit.
        self.start("--enable-butter", "tables")
        self.command("butter.tables.create", {"documentId": "sheet", "x": 10, "y": 50, "rows": 2, "columns": 1, "title": "Locked"})
        self.command("butter.tables.create", {"documentId": "sheet", "x": 60, "y": 50, "rows": 2, "columns": 1, "title": "Open"})
        t_locked = next(i["id"] for i in self.items("sheet") if i.get("text") == "Locked")
        t_open = next(i["id"] for i in self.items("sheet") if i.get("text") == "Open")
        self.write("run_script", {"code": f"await api.transaction('Lock', tx => tx.update({t_locked!r}, {{locked: true}}));"})
        self.start("--enable-butter", "macros", "--enable-butter", "numericFields", "--enable-butter", "tables")  # fresh engine
        cfg = lambda ident, banded, error=False: self.command("butter.tables.configure", {"documentId": "sheet", "itemId": ident, "banded": banded}, error)
        self.assertRegex(cfg(t_locked, True, error=True), "(?i)locked")
        self.assertFalse(self.item("sheet", t_locked)["widget"]["state"]["banded"])
        self.assertRegex(cfg(t_locked, True, error=True), "(?i)locked")  # same refused request sent again
        cfg(t_open, True)
        self.assertTrue(self.item("sheet", t_open)["widget"]["state"]["banded"])
        self.write("run_script", {"code": f"await api.transaction('Unlock', tx => tx.update({t_locked!r}, {{locked: false}}));"})
        cfg(t_locked, True)  # same request sent again once unlocked
        self.assertTrue(self.item("sheet", t_locked)["widget"]["state"]["banded"])
        width = lambda ident, value, error=False: self.command("butter.macros.set-track-width", {"documentId": "board", "ids": [ident], "width": value}, error)
        self.assertRegex(width("held", .5, error=True), "(?i)locked")
        self.command("butter.numericFields.set", {"target": {"scope": "item", "documentId": "board", "itemId": "v4", "path": ["x"]}, "source": "60.25 mm"})
        width("t", .4)
        self.assertEqual([self.item("board", "v4")["x"], self.item("board", "t")["width"]], [60.25, .4])
        self.assertEqual(self.item("board", "held")["width"], .3)
        after = drop()
        self.assertEqual(len(after), 1)
        self.assertNotEqual(after[0]["points"], before[0]["points"])
        # A non-Butter request refused on a locked object succeeds when sent again after unlocking.
        self.assertRegex(self.write("delete_items", {"document_id": "board", "ids": ["held"]}, error=True), "(?i)locked")
        self.assertIsNotNone(self.item("board", "held"))
        self.write("run_script", {"code": "await api.transaction('Unlock', tx => tx.update('held', {locked: false}));"})
        self.write("delete_items", {"document_id": "board", "ids": ["held"]})
        self.assertIsNone(self.item("board", "held"))

    def test_an_extension_settles_as_every_other_edit(self):
        # tests/automation/browser-commit-hosts.cjs has the edits; here: what a plan lists, and the notes.
        self.open_design(design())
        bundle = Path(self.temp.name) / "extension"
        bundle.mkdir()
        (bundle / "waffle-extension.json").write_text('{"id": "test.edit", "name": "Edit", "version": "1.0.0", "apiVersion": 1, "main": "main.js", "activationEvents": ["onCommand:test.edit"],'
                                                      '"permissions": ["read:project", "write:edits", "ui:command"], "contributes": {"commands": [{"command": "test.edit", "title": "Edit", "edits": "document"}]}}')
        (bundle / "main.js").write_text('"use strict";\nexports.activate = api => api.commands.register("test.edit", async id => (await api.transaction("Edit", tx => id === "a2" ? tx.remove(id) : tx.update(id, {value: "3k3"}))).applied);\n')
        self.start("--extension", str(bundle))
        before = copy.deepcopy(read_design(self.path))
        run = lambda ident, mode: self.tool("run_extension_command", {"command": "test.edit", "args": [ident], "document_id": "sheet", "mode": mode}, timeout=60)
        plan = run("a1", "plan")
        self.assertEqual([plan["changed"], plan["proposed_edits"][0]["total"]], [False, 2], "the channel's copy is in the plan")
        self.assertEqual(read_design(self.path), before)
        self.assertTrue(run("a1", "write")["changed"])
        self.assertEqual(self.item("sheet", "a2")["value"], "3k3")
        self.assertRegex(self.notes(run("a2", "write")), "CH2 unlinked")

    def test_a_widget_edits_through_the_commit(self):
        example = Path(__file__).resolve().parents[2] / "extensions/examples/widget-inspection"
        self.open_design(design())
        self.start("--extension", str(example))
        made = self.write("notebook_widgets", {"action": "add", "document_id": "sheet", "type": "ext.example.inspection.counter", "x": 10, "y": 100})
        release = {"overrides": [{"check": c, "reason": "test"} for c in ("drc", "erc", "bom", "variants", "outputs", "dfm")]}
        self.command("release_revision", release)
        for _ in range(8):  # (an answer has 160 ms, which a busy computer does not always keep to)
            said = self.write("notebook_widgets", {"action": "trigger", "widget_id": made["widget_id"], "event_type": "touch"}, error=True)
            if "budget" not in said:
                break
        self.assertRegex(said, r"released|read-only")


if __name__ == "__main__":
    unittest.main()
