"""Flex and rigid-flex boards through the live MCP server, with no app open.

A flat outline becomes two rigid regions joined by a flex region with a bend line, by stackup_propose and
run_command flex_setup, in every way an edit finishes: plan, proposal, pipeline and direct write. run_drc and
check report what is wrong with it and name the rules they could not evaluate; STEP and IDX carry the bend.

Run: python3 -B tests/automation/mcp-flex.py
"""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "support"))
from mcp_stdio import Client, SERVER  # noqa: E402
from native_sample import ensure_native_host, read_design, write_design  # noqa: E402

SUBSTACK = {"substacks": [{"id": "flex", "name": "Flex", "flex_copper": ["Top", "Bottom"]}]}
SPLIT = [{"action": "split_region", "line": [[30, 0], [30, 20]]}, {"action": "split_region", "line": [[70, 0], [70, 20]]},
         {"action": "edit_region", "at": [50, 10], "name": "Tail", "substack": "flex"}]
BEND = {"action": "add_bend", "line": [[50, 0], [50, 20]], "radius": 0.5, "angle": 90, "name": "Fold"}
ALL_FLEX = [{"type": "Coverlay", "thickness": 0.0125}, {"type": "Adhesive", "thickness": 0.025}, {"type": "Signal", "key": "Top", "thickness": 0.018},
            {"type": "Dielectric", "name": "Core", "material": "Polyimide", "thickness": 0.05, "dk": 3.4}, {"type": "Signal", "key": "Bottom", "thickness": 0.018},
            {"type": "Adhesive", "thickness": 0.025}, {"type": "Coverlay", "thickness": 0.0125}]


def rect(x0, x1, y0=0, y1=20):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


class Flex(Client, unittest.TestCase):
    def setUp(self):
        ensure_native_host()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "Flex.waffle"
        write_design(self.path, {"format": "atrium", "version": 1, "name": "Flex", "library": [], "documents": [
            {"id": "pcb", "kind": "pcb", "name": "Board", "grid": 0.1, "outline": rect(0, 100), "notes": [],
             "items": [{"id": "v1", "kind": "via", "x": 50, "y": 10, "diameter": 0.6, "drill": 0.3, "net": "A"}]}]})
        self.start()

    def start(self):
        self.seq = 0
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(self.path), "--allow-write"],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        self.addCleanup(self.stop_server)
        self.initialize()

    def call(self, name, args=None, error=False):
        return self.tool(name, args, error=error, timeout=30)

    def setup_flex(self, changes, mode="proposal", error=False):
        out = self.call("run_command", {"command": "flex_setup", "args": {"changes": changes}, "mode": mode}, error=error)
        return out if error else dict(out, **out["untrusted_design_text"])

    def stackup(self):
        return next(d for d in read_design(self.path)["documents"] if d["id"] == "pcb").get("stackup")

    def pipeline(self, *steps):
        return [s["result"] for s in self.call("pipeline", {"steps": [{"tool": t, "args": a} for t, a in steps]})["steps"]]

    def check_board(self, drc):
        found = {(v["type"], v["id"]): v for v in drc["items"]}
        self.assertIn(("flexVias", "v1"), found, "a via in the bend area")
        tight, = [v for (check, _), v in found.items() if check == "bendRadius"]
        self.assertEqual((tight["actual"], tight["required"]), (0.5, 1.95), "a bend tighter than ten times 0.195 mm")

    def test_a_flat_outline_becomes_a_checked_rigid_flex_board(self):
        self.assertEqual(self.call("stackup_get")["regions"], [{"id": "board", "name": "Board", "substack": "main", "flex": False, "copper": ["Top", "Bottom"],
                                                                "thickness": 1.6003, "area": 2000, "whole_board": True}])
        # Steps of a pipeline: each sees the board the earlier ones made, and one proposal holds it all.
        flex = {"command": "flex_setup", "args": {"changes": [*SPLIT, BEND]}}
        _, _, drc, check = self.pipeline(("stackup_propose", SUBSTACK), ("run_command", flex), ("run_drc", {}), ("check", {}))
        self.check_board(drc)
        self.assertLessEqual({"layout.flexVias", "layout.bendRadius"}, set(check["by_check"]))
        self.assertIsNone(self.stackup(), "a proposal leaves the project as it was")
        # The same edits planned, proposed and written.
        self.assertEqual([s["id"] for s in self.call("stackup_propose", dict(SUBSTACK, mode="plan"))["stacks"]], ["main", "flex"])
        self.assertTrue(Path(self.call("stackup_propose", SUBSTACK)["proposal_file"]).is_file())
        self.call("stackup_propose", dict(SUBSTACK, mode="write"))
        plan = self.setup_flex([*SPLIT, BEND], "plan")
        proposal = self.setup_flex([*SPLIT, BEND])
        ops = json.loads(Path(proposal["proposal_file"]).read_text(encoding="utf-8"))["ops"]
        self.assertEqual({op["path"][0] for op in ops}, {"stackup"})
        self.assertNotIn("regions", self.stackup())
        written = self.setup_flex([*SPLIT, BEND], "write")
        shape = lambda out: [{k: v for k, v in r.items() if k != "id"} for r in out["regions"]]  # noqa: E731
        self.assertEqual(shape(plan), shape(written))
        self.assertEqual(shape(proposal), shape(written))
        # The region that stays flat: one, rigid, kept in the file; the fold turns round it.
        rigid = [r["id"] for r in written["regions"] if not r["flex"]]
        self.assertIn("Choose a rigid region", self.setup_flex([{"action": "edit_region", "id": "Tail", "fixed": True}], "write", error=True))
        for at in rigid:
            out = self.setup_flex([{"action": "edit_region", "id": at, "fixed": True}], "write")
            self.assertEqual([r["id"] for r in out["regions"] if r.get("fixed")], [at])
        self.assertEqual([r["id"] for r in self.stackup()["regions"] if r.get("fixed")], rigid[-1:])
        self.setup_flex([{"action": "edit_region", "id": rigid[-1], "fixed": False}], "write")
        got = self.call("stackup_get")
        self.assertEqual(sorted((r["substack"], r["flex"], r["area"]) for r in got["regions"]), [("flex", True, 800), ("main", False, 600), ("main", False, 600)])
        self.assertEqual([l["type"] for l in got["substacks"][0]["layers"]], ["Coverlay", "Adhesive", "Signal", "Dielectric", "Signal", "Adhesive", "Coverlay"])
        bend, = got["bends"]
        self.assertEqual((bend["name"], bend["line"], bend["radius"], bend["minimum_radius"], bend["auto_width"]), ("Fold", BEND["line"], 0.5, 1.95, True))
        self.assertAlmostEqual(bend["width"], 0.9386, places=3, msg="90 degrees on the neutral axis, half the thickness outside the radius")
        self.check_board(self.call("run_drc"))
        # Impedance is planned on each substack.
        self.assertEqual({r["stack"] for r in self.call("impedance_plan", {"spec": "50"})["layers"]}, {"main", "flex"})
        # The fold: the far end of the board stands up from the plane of the flat one.
        heights = []
        models = [Path(self.call("export_step", {"fold": fold})["path"]) for fold in (0, 1)]
        self.assertEqual(models[1].name, models[0].stem + " folded.step", "two files")
        for step in (m.read_text(encoding="utf-8") for m in models):
            points = [line.split("(", 2)[2].split(")")[0].split(",") for line in step.splitlines() if "CARTESIAN_POINT(" in line]
            heights.append(max(float(p[2]) for p in points if len(p) == 3) - min(float(p[2]) for p in points if len(p) == 3))
        self.assertLess(heights[0], 2)
        self.assertGreater(heights[1], 40)
        # A panel cannot carry a stack that differs by region, and says so, also in a session that read no flex data before.
        self.stop_server()
        self.start()
        report = self.call("run_command", {"command": "panel_report", "args": {}, "mode": "read"})
        self.assertIn("is rigid-flex: its layer stack differs", json.dumps(report))
        idx = self.call("export_idx", {"kind": "baseline"})
        self.assertEqual(idx["stats"]["bends"], 1)

    def test_a_flex_board_and_a_rigid_board_share_a_project(self):
        design = read_design(self.path)
        design["documents"].append({"id": "tail", "kind": "pcb", "name": "Tail", "grid": 0.1, "outline": rect(0, 60), "notes": [], "items": []})
        self.stop_server()
        write_design(self.path, design)
        self.start()
        rules = lambda board: {k: v for k, v in self.call("list_rules", {"document_id": board}).items() if k != "file_revision"}  # noqa: E731
        self.call("apply_fab_preset", {"preset": "jlcpcb-2l", "document_id": "pcb", "mode": "write"})
        rigid, stack = rules("pcb"), self.stackup()
        self.call("apply_fab_preset", {"preset": "jlcpcb-2l-fpc", "document_id": "tail", "mode": "write"})
        self.assertEqual(rules("pcb"), rigid, "the flex preset of one board leaves the rules of the other")
        self.assertEqual(self.stackup(), stack)
        self.assertNotEqual(rules("tail"), rigid)
        out = self.call("run_command", {"command": "flex_setup", "mode": "write", "args": {"document_id": "tail", "changes": [
            dict(BEND, line=[[30, 0], [30, 20]], radius=0.2), {"action": "add_stiffener", "side": "Bottom", "points": rect(50, 60), "thickness": 0.2}]}})
        self.assertEqual(out["untrusted_design_text"]["bends"][0]["name"], "Fold")
        self.assertEqual(self.stackup(), stack, "the first board has no bend line")
        self.assertEqual((self.call("stackup_get", {"document_id": "pcb"})["bends"], len(self.call("stackup_get", {"document_id": "tail"})["bends"])), ([], 1))
        flex = lambda board: [v["type"] for v in self.call("run_drc", {"document_id": board})["items"] if v["type"] in ("bendRadius", "flexVias", "flexBuild")]  # noqa: E731
        self.assertEqual((flex("pcb"), flex("tail")), ([], ["bendRadius"]))

    def test_checks_name_the_rules_they_could_not_evaluate(self):
        steps = lambda **a: self.pipeline(("stackup_propose", dict(layers=ALL_FLEX, **a)), ("run_drc", {}), ("check", {}))[1:]  # noqa: E731
        for result in steps():
            self.assertRegex(" ".join(result["notes"]), "flex materials .*no part of it is marked as flex.*Minimum Bend Radius")
        for result in steps(flex=True):
            self.assertRegex(" ".join(result["notes"]), "no bend lines.*Minimum Bend Radius")
        only = lambda check: self.pipeline(("stackup_propose", dict(layers=ALL_FLEX, flex=True)), ("check", {"checks": [check]}))[1]["notes"]  # noqa: E731
        self.assertNotIn("bend lines", " ".join(only("layout.clearance")))
        self.assertIn("bend lines", " ".join(only("layout.bendRadius")))
        self.call("stackup_propose", {"layers": ALL_FLEX, "mode": "write"})
        self.assertRegex(" ".join(self.call("run_drc")["notes"]), "no part of it is marked as flex")

    def test_a_list_of_changes_applies_completely_or_not_at_all(self):
        self.call("stackup_propose", dict(SUBSTACK, mode="write"))
        before = self.stackup()
        for change, message in (
                ({"action": "set_regions", "regions": [{"points": rect(0, 40)}, {"points": rect(40, 90)}]}, "cover 1800 mm² of its 2000 mm²"),
                ({"action": "set_regions", "regions": [{"points": rect(0, 40)}, {"points": rect(30, 100)}]}, "1 pair overlaps"),
                ({"action": "set_regions", "regions": [{"points": rect(0, 40, 5, 25)}, {"points": rect(40, 100, 5, 25)}]}, "outside the outline"),
                ({"action": "set_regions", "regions": [{"id": " ", "points": rect(0, 100)}]}, "region id is blank"),
                ({"action": "edit_region", "id": "board", "substack": "tail"}, 'substack "tail" is no substack of this board. It has main'),
                ({"action": "edit_region", "at": [200, 0], "name": "X"}, "outside every board region"),
                ({"action": "delete_bend", "id": "Fold"}, "no bend line of this board"),
                ({"action": "split_region", "line": [[0, 50], [100, 50]]}, "does not cross a board region"),
                ({"action": "split_region", "line": [[50, 0], [50, 20]], "radius": 2}, "radius is not used here; it takes line, id"),
                ({"action": "add_bend", "line": [[50, 0], [50, 10], [50, 20]]}, "a bend line has two"),
                ({"action": "add_bend"}, 'action "add_bend" and line')):
            with self.subTest(change=change):
                text = self.setup_flex([SPLIT[0], change], "write", error=True)
                self.assertIn(message, text)
                self.assertIn("changes[1]", text)
        self.assertEqual(self.stackup(), before)
        # Regions by polygon, a merge, a curved split and stiffeners, each kept as given.
        out = self.setup_flex([
            {"action": "set_regions", "regions": [{"id": " a", "name": " A ", "points": rect(0, 30)}, {"id": "b", "substack": "Flex", "points": rect(30, 70)}, {"id": "c", "points": rect(70, 100)}]},
            {"action": "merge_regions", "ids": ["b", "c"]},
            {"action": "add_stiffener", "side": "Bottom", "points": rect(80, 100), "thickness": 0.3, "name": "Connector"},
            {"action": "edit_stiffener", "id": "Connector", "material": "Polyimide"},
            {"action": "add_bend", "line": [[50, 0], [50, 20]], "order": 2}, {"action": "edit_bend", "id": "Bend 1", "order": None, "width": 4, "dynamic": True}], "write")
        self.assertEqual([(r["id"], r["substack"], r["area"]) for r in out["regions"]], [("a", "main", 600), ("b", "flex", 1400)])
        self.assertEqual([(s["name"], s["material"], s["points"]) for s in out["stiffeners"]], [("Connector", "Polyimide", rect(80, 100))])
        self.assertEqual([(b["radius"], b["width"], b["order"], b["dynamic"], b["minimum_radius"]) for b in out["bends"]], [(2, 4, None, True, 29.25)])
        self.assertEqual(self.call("stackup_get")["stiffeners"], out["stiffeners"])
        out = self.setup_flex([{"action": "delete_stiffener", "id": "Connector"}, {"action": "delete_bend", "id": "Bend 1"},
                               {"action": "split_region", "id": "b", "line": [[60, 0], [62, 10], [60, 20]]}], "write")
        self.assertEqual((out["bends"], out["stiffeners"], len(out["regions"])), ([], [], 3))

    def test_substacks_are_added_changed_and_removed_by_id(self):
        def refused(message, **change):
            self.assertIn(message, self.call("stackup_propose", {"substacks": [change]}, error=True))
        refused("needs layers, or flex_copper", id="tail")
        refused('flex_copper[0] "Inner 1" is no copper layer of the main stack: Top, Bottom', flex_copper=["Inner 1"])
        refused("needs the key of the main copper layer it shares: Top, Bottom", layers=[{"type": "Signal"}])
        refused("takes its thickness from the main stack", layers=[{"type": "Signal", "key": "Top", "thickness": 0.01}])
        refused("is no substack of this board", id="tail", remove=True)
        self.assertIn("not both", self.call("stackup_propose", {"preset": "4", "layers": ALL_FLEX}, error=True))
        self.call("stackup_propose", dict(SUBSTACK, mode="write"))
        # What stackup_get lists goes back in, here with a stiffener layer added.
        layers = self.call("stackup_get")["substacks"][0]["layers"] + [{"type": "Stiffener", "material": "FR-4", "thickness": 0.4}]
        self.call("stackup_propose", {"substacks": [{"id": "flex", "layers": layers}], "mode": "write"})
        sub, = self.call("stackup_get")["substacks"]
        self.assertEqual((sub["name"], sub["flex"], sub["layers"][-1]["type"], len(sub["layers"])), ("Flex", True, "Stiffener", 8))
        self.setup_flex([{"action": "edit_region", "id": "board", "substack": "flex"}], "write")
        self.assertEqual(self.call("stackup_get")["stiffeners"], [{"region": "board", "side": "Bottom", "material": "FR-4", "thickness": 0.4}])
        refused("is used by board region board", id="flex", remove=True)
        self.setup_flex([{"action": "edit_region", "id": "board", "substack": "main"}], "write")
        self.call("stackup_propose", {"substacks": [{"id": "flex", "remove": True}], "mode": "write"})
        self.assertEqual(self.call("stackup_get")["substacks"], [])

    def test_a_stack_read_goes_back_as_it_was(self):
        self.call("stackup_propose", dict(SUBSTACK, mode="write"))
        self.setup_flex([{"action": "edit_region", "id": "board", "substack": "flex"},
                         {"action": "add_bend", "name": "One", "line": [[20, 0], [20, 20]], "radius": 3}, {"action": "add_bend", "name": "Two", "line": [[40, 0], [40, 20]], "radius": 3}], "write")
        self.stop_server()
        design = read_design(self.path)
        stack = next(d for d in design["documents"] if d["id"] == "pcb")["stackup"]
        stack["layers"][next(i for i, l in enumerate(stack["layers"]) if l["type"] == "Dielectric")].update(materialId="fr4-a", glassStyle="2116", resinPct=55)
        next(l for l in stack["layers"] if l["type"] == "Solder Mask")["color"] = "#112233"
        stack["substacks"][0]["layers"][0].update(materialId="cl-a", dkFreq=2, supplier="kept")
        # Two bends with one id, and one without a shape between them.
        one, two = stack["bends"]
        stack["bends"] = [one, {"name": "Broken"}, dict(two, id=one["id"])]
        write_design(self.path, design)
        self.start()
        before, got = self.stackup(), self.call("stackup_get")
        self.assertEqual([b["name"] for b in got["bends"]], ["One", "Two"])
        self.assertEqual(len({b["id"] for b in got["bends"]}), 2)
        self.assertEqual(got["unusable"], "1 bend line saved without a usable shape")
        out = self.setup_flex([{"action": "edit_bend", "id": "Two", "angle": 30}], "write")
        self.assertEqual([(b["name"], b["angle"]) for b in out["bends"]], [("One", 90), ("Two", 30)])
        known = lambda l: {k: v for k, v in l.items() if k != "supplier"}  # noqa: E731
        whole = {"layers": [known(l) for l in got["layers"]], "substacks": [{"id": "flex", "layers": [known(l) for l in got["substacks"][0]["layers"]]}]}
        # With every field, and with only what names the layer.
        brief = {"layers": [{k: l[k] for k in ("type", "name", "key") if k in l} for l in got["layers"]],
                 "substacks": [{"id": "flex", "layers": [{k: l[k] for k in ("type", "name", "key") if k in l} for l in got["substacks"][0]["layers"]]}]}
        for change in (whole, brief):
            self.call("stackup_propose", dict(change, mode="write"))
            after = self.stackup()
            self.assertEqual(after["layers"], before["layers"])
            self.assertEqual(after["substacks"], before["substacks"])
        # Another material brings nothing over from the old one.
        self.call("stackup_propose", {"substacks": [{"id": "flex", "layers": [dict(brief["substacks"][0]["layers"][0], material="LCP", thickness=0.02)] + brief["substacks"][0]["layers"][1:]}], "mode": "write"})
        top = self.stackup()["substacks"][0]["layers"][0]
        self.assertEqual((top["material"], top.get("materialId"), top.get("supplier")), ("LCP", None, None))


if __name__ == "__main__":
    unittest.main()
