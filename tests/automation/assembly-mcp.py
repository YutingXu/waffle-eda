"""A product made of boards of other projects, through the live MCP server and its command line.

A host with two bays of three springs and a card with three bare lands are made, publish their interfaces and are
released, all through the server. A product project then installs one host and two cards, connects the bays, is
reported on, edited, moved to newer revisions and released. The boards' own folders never change.

Run: python3 -B tests/automation/assembly-mcp.py
"""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import uuid
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "support"))
from mcp_stdio import Client, SERVER  # noqa: E402
from native_sample import authored_files, ensure_native_host, evaluate, read_design, write_design  # noqa: E402

PINS, ROLES = ("P1", "P2", "P3"), ("signal", "return", "identification")
SPRING = {"id": "spring", "name": "Spring", "prefix": "X", "value": "Spring", "height": 2,
          "symbol": {"pins": [{"number": "1", "name": "P1", "x": 0, "y": 0, "length": 2.54, "orientation": 0, "electrical": 4}], "shapes": []},
          "footprint": {"name": "Spring", "pads": [{"number": "1", "x": 0, "y": 0, "w": 1, "h": 2, "shape": "rect", "angle": 0, "drill": 0, "layer": "Top"}], "shapes": []}}


def kind(check):
    """What a check is about. One that speaks of a cause has its fingerprint after it."""
    return check.get("kind") or check["id"].split("/")[0].removeprefix("assembly.")


class ANY(str):
    """Equal to every check of this kind."""
    __hash__ = str.__hash__

    def __eq__(self, other):
        return str(other).split("/")[0] == str(self)


ASSEMBLY = {"assembly_report", "edit_assembly", "export_assembly_step", "release_assembly"}
HOST, CARD = "../Host/Host.waffle", "../Card/Card.waffle"
BUILD = [
    {"op": "add_board", "name": "Host", "project": HOST, "revision": "A", "variant": None},
    *({"op": "add_board", "name": name, "project": CARD, "revision": "A"} for name in ("Left", "Right")),
    {"op": "connect", "name": "Bay 1", "from": ["Host", "Bay 1"], "to": ["Left"], "pins": [{"from": "P1", "to": "P1"}, {"from": "P2", "to": "P2"}, {"from": "P3", "to": "P3", "via": "r"}],
     "harness": {"name": "Lead", "parts": [{"id": "r", "comment": "1k", "footprint": "0603", "mpn": "RC0603FR-071KL", "manufacturer": "Yageo", "quantity": 1}]}},
    {"op": "copy_pairing", "id": "Bay 1", "copies": [{"name": "Bay 2", "from": ["Host", "Bay 2"], "to": ["Right", "Edge"]}]}]


def spring(n, net):
    return {"id": "x%d" % n, "kind": "part", "def": "spring", "ref": "X%d" % n, "x": n * 5, "y": 10, "angle": 0, "value": "Spring", "pinNets": {"1": net}}


def land(n, net):
    return {"id": "l%d" % n, "kind": "pad", "number": str(n), "x": n * 5, "y": 10, "w": 1, "h": 2, "shape": "rect", "angle": 0, "layer": "Bottom", "net": net}


def model(name, items, library=()):
    board = {"id": name.lower() + "-pcb", "kind": "pcb", "name": name + " board", "grid": 0.1, "outline": [[0, 0], [40, 0], [40, 20], [0, 20]], "notes": [], "items": list(items)}
    return {"format": "atrium", "version": 1, "name": name, "library": list(library), "documents": [board]}


def enclosure_digest(step):
    """WaffleMCADStep.digest of an ASCII file."""
    a, b, mask = 0x811c9dc5, 0x01000193 ^ len(step), 0xffffffff
    for c in step.encode("ascii"):
        a, b = (a ^ c) * 16777619 & mask, ((b ^ c) * 2246822519 & mask) + (b >> 13) & mask
    return "%08x%08x" % (a, b)


def keep_enclosure(manifest, board, step, digest):
    """Put the STEP file of an enclosure with the imports of a project, as the MCAD panel does. Returns its path."""
    files = json.loads(evaluate("""((text, board, step, digest) => {
      const F = WaffleFormat2, I = WaffleImportSidecars, M = WaffleFormat2Model, bytes = new TextEncoder().encode(step), name = "lid.step";
      const made = I.prepareSync([{documents: [board], names: [name], report: {translator: "step", kinds: []},
        provenance: {files: [{name, bytes, sha256: F.sha256(bytes)}], enclosure: {documentId: board, digest, file: name}}}]);
      const root = M.parse(new TextEncoder().encode(text), {kind: "project"}), read = data => new TextDecoder().decode(data);
      return JSON.stringify([["", read(F.serialize(F.edit(root, {put: made.refs})))], ...[...made.files].map(([path, data]) => [path, read(data)])]);
    })(""" + ",".join(json.dumps(v) for v in (manifest.read_text(encoding="utf-8"), board, step, digest)) + ")"))
    for name, text in files:
        path = manifest.parent / name if name else manifest
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))
    return next(manifest.parent / name for name, text in files if text == step)


class Assembly(Client, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """The boards and the product as every test starts with them."""
        ensure_native_host()
        cls.made = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.made.cleanup)
        cls("prepare").prepare(Path(cls.made.name))

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "Work"
        shutil.copytree(self.made.name, self.root)
        self.path = self.root / "Product/Instrument.waffle"

    @contextmanager
    def product(self, *flags, roots=True):
        """The server on the product. Whatever is asked of it, the folders of the boards stay as they are."""
        folders = lambda: {name: {p: p.read_bytes() for p in (self.root / name).rglob("*") if p.is_file()} for name in ("Host", "Card")}  # noqa: E731
        before = folders()
        with self.server(self.path, *(("--workspace-root", str(self.root)) if roots else ()), *flags):
            yield
        self.assertEqual(folders(), before, "a board's own project is never written")

    def report(self, **args):
        """A report, with the design text beside the rest."""
        out = self.call("assembly_report", args)
        return dict(out, **out["untrusted_design_text"])

    def prepare(self, root):
        write_design(root / "Host/Host.waffle", model("Host", [spring(n + 1, ("SIG%d", "GND", "ID%d")[n % 3].replace("%d", str(n // 3 + 1))) for n in range(6)], [SPRING]))
        write_design(root / "Card/Card.waffle", model("Card", [land(n + 1, net) for n, net in enumerate(("SIG", "GND", "ID"))]))
        write_design(root / "Product/Instrument.waffle", model("Instrument", []))
        with self.server(root / "Host/Host.waffle", "--allow-write"):
            self.command("variant_edit", {"op": "create", "name": "No ID"})
            self.command("variant_edit", {"op": "set_parts", "variant": "No ID", "designators": ["X6"], "fitted": False})
            for bay in (1, 2):
                self.command("publish_interface", {"name": "Bay %d" % bay, "contacts": [
                    {"object": "X%d" % (bay * 3 - 2 + k), "pad": "1", "name": PINS[k], "role": ROLES[k]} for k in range(3)]})
            self.command("release_revision", {"letter": "A", "overrides": [{"check": "drc", "reason": "Nets are joined on the bench"}]})
        with self.server(root / "Card/Card.waffle", "--allow-write"):
            self.command("publish_interface", {"name": "Edge", "contacts": [{"object": "l%d" % (k + 1), "name": PINS[k], "role": ROLES[k]} for k in range(3)]})
            self.command("release_revision", {"letter": "A"})
        with self.server(root / "Product/Instrument.waffle", "--allow-write", "--workspace-root", str(root)):
            self.edit(BUILD, "write")

    def edit(self, edits, mode="proposal", error=False):
        return self.call("edit_assembly", {"edits": edits, "mode": mode}, error)

    def command(self, name, args, mode="write", error=False):
        return self.call("run_command", {"command": name, "args": args, "mode": mode}, error)

    def call(self, name, args=None, error=False):
        return self.tool(name, args, error=error, timeout=60)

    @contextmanager
    def server(self, path, *flags):
        self.seq = 0
        self.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", str(path), *flags],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        try:
            self.initialize()
            yield
        finally:
            self.stop_server()

    def test_report(self):
        with self.product():
            out = self.report()
            self.assertEqual((out["complete"], out["blocking"], out["items"]), (True, 0, []))
            self.assertEqual((out["examined"]["objects"], out["examined"]["instances"], out["examined"]["not_checked"]), (6, 3, ["placement and clearance"]))
            boards = self.report(section="instances")["items"]
            self.assertEqual([(b["name"], b["source_name"], b["letter"], b["status"], b["variant"], b["read"]) for b in boards],
                             [("Host", "Host", "A", "released", None, True), ("Left", "Card", "A", "released", None, True), ("Right", "Card", "A", "released", None, True)])
            for child in ("Card", boards[1]["source"], boards[1]["project"]):
                self.assertEqual([b["name"] for b in self.report(uses=child)["items"]], ["Left", "Right"], "which boards use a child")
            self.assertEqual({f["name"]: [c["name"] for c in f["contacts"]] for f in self.report(section="interfaces")["items"]}, {"Bay 1": list(PINS), "Bay 2": list(PINS), "Edge": list(PINS)})
            wires = self.report(section="connections", offset=2, limit=1)
            self.assertEqual((wires["total"], wires["next_offset"]), (6, 3))
            wire, = wires["items"]
            self.assertEqual((wire["connection"], wire["state"], wire["from"]["ref"], wire["from"]["net"], wire["to"]["net"]), ("Bay 1", "through", "X3", "ID1", "ID"))
            path = self.report(trace=["Left", "P3"])
            self.assertLessEqual({"instance", "contact"}, path["untrusted_design_text"].keys())
            self.assertFalse({"instance", "contact"} & (path.keys() - path["untrusted_design_text"].keys()), "a contact ID is a child's own text")
            self.assertEqual(([r["from"]["ref"] for r in path["rows"]], [t["comment"] for t in path["through"]]), (["X3"], ["1k"]))
            self.assertEqual([r["from"]["ref"] for r in self.report(trace=["Host", "Bay 2", "P1"])["rows"]], ["X4"])
            for args, why in (({"trace": ["Host", "P1"]}, "trace: Name the interface of the board"), ({"trace": ["Left", "P9"]}, 'There is no contact "P9". Edge has P1, P2, P3'),
                              ({"trace": ["Rear", "P1"]}, 'trace: There is no installed board "Rear"'), ({"uses": "Rear"}, 'uses: No board source has the ID, project ID or name "Rear"'),
                              ({"uses": "Card", "section": "findings"}, "uses: It lists the installed boards"), ({"try": {"id": "Host"}}, "needs exactly one of revision or variant"),
                              ({"try": {"id": "Host", "variant": "Full"}}, 'There is no variant "Full". It has No ID'), ({"try": {"id": "Card", "revision": "C"}}, 'Card has no revision "C". It has A (released)')):
                self.assertIn(why, self.call("assembly_report", args, error=True))

    def test_try_compares_without_changing(self):
        with self.product("--allow-write"):
            before = authored_files(self.root / "Product")
            out = self.report(**{"try": {"id": "Host", "variant": "No ID"}})
            self.assertEqual((out["complete"], out["blocking"]), (True, 1), "the counts are those of the changed product")
            self.assertEqual([f["kind"] for f in out["findings"]["new"]], ["contact-open"])
            self.assertEqual(out["total"], len(out["changes"]))
            self.assertGreater(out["total"], 0)
            self.assertEqual([f["kind"] for f in self.report(**{"try": {"id": "Card", "revision": "working"}})["findings"]["new"]], ["child-unreleased"])
            self.assertEqual(self.report()["items"], [])
            self.assertEqual(authored_files(self.root / "Product"), before)

    def test_in_reads_the_boards_of_that_variant(self):
        # US has Rev B of the host, with a connector that Rev A of the base design does not have.
        joint = {"kind": "joint", "opens": {"at": [0, 0, 2], "dir": [0, 0, 1]}, "play": {}}
        with self.server(self.root / "Host/Host.waffle", "--allow-write"):
            self.command("new_revision", {"letter": "B"})
            self.command("publish_interface", {"name": "Magnet", "contacts": [], "connector": {"object": "X1", "at": 0, **joint}})
            self.command("release_revision", {"letter": "B", "overrides": [{"check": "drc", "reason": "Bench fixture"}]})
        with self.product("--allow-write"):
            self.command("variant_edit", {"op": "create", "name": "US"})
            self.edit([{"op": "choose", "id": "Host", "in": "US", "revision": "B"}], "write")
            for edit in ({"op": "set_connector", "connector": ["Host", "Magnet"], "at": 3, **joint}, {"op": "publish", "name": "Out", "on": ["Host", "Magnet"], "contacts": []}):
                self.assertIn("Magnet", self.edit([edit], "write", error=True))
                self.edit([dict(edit, **{"in": "US"})], "write")
            rows = [r for k, r in read_design(self.path).items() if k.startswith("interface.")]
            self.assertEqual(sorted((len(r.get("connectors", [])), r["name"]) for r in rows), [(0, "Out"), (1, "X1 connector")])
            # Edits that take no `in` name the contacts of the base design.
            on = {"on": ["Host", "Bay 1", "P1"]}
            self.edit([{"op": "place", "id": "Left", "pose": dict(on, datum=["Edge", "P1"], at=[0, 0, 2])}, {"op": "add_part", "name": "Shim", "part": {"comment": "Shim"}, "pose": dict(on, at=[0, 0, 1])},
                       {"op": "set", "id": "Shim", "pose": dict(on, at=[0, 0, 3])}], "write")
            rows = {r["name"]: r for r in read_design(self.path).values() if isinstance(r, dict) and "pose" in r}
            self.assertEqual({name: (r["pose"]["at"][2], bool(r["pose"]["on"]["contact"])) for name, r in rows.items()}, {"Left": (2, True), "Shim": (3, True)})
            # Another revision is tried where it is asked about, and the base design has Rev A already.
            host, = [i["instance"] for i in self.report(section="instances")["items"] if i["name"] == "Host"]
            tried = {"try": {"id": host, "revision": "A"}}
            self.assertEqual([[f["kind"] for f in self.report(**tried, **more)["findings"]["new"]] for more in ({}, {"variant": "US"})], [[], ["child-newer"]])

    def test_edits(self):
        # Every edit, one after another, each on what the last one wrote. The children are read before each write.
        with self.product("--allow-write"):
            self.assertIn("proposal_file", self.edit([{"op": "set", "id": "Left", "name": "Port"}]))
            self.assertEqual({b["name"] for b in self.report(section="instances")["items"]}, {"Host", "Left", "Right"}, "a proposal changes nothing")
            self.edit([{"op": "set", "id": "Left", "name": "Port"}, {"op": "set", "id": "Host", "variant": "No ID"}], "write")
            self.assertEqual({b["name"]: b["variant_name"] for b in self.report(uses="Host")["items"]}, {"Host": "No ID"})
            finding, = self.report()["items"]
            self.assertEqual(finding["kind"], "contact-open")
            self.edit([{"op": "set", "id": "Host", "variant": None}], "write")
            self.edit([{"op": "place", "id": "Host", "pose": {}}, {"op": "place", "id": "Port", "pose": {"on": ["Host", "Bay 1", "P1"], "datum": ["Edge", "P1"], "at": [0, 0, 2], "turn": [180, 0, 0]}}], "write")
            self.assertEqual({b["name"]: b["placed"] for b in self.report(section="instances")["items"]}, {"Host": True, "Port": True, "Right": False})
            # One card at the saved design: its source is split, and the connection keeps its contacts.
            self.edit([{"op": "update_revision", "id": "Card", "revision": "working", "instances": ["Right"]}], "write")
            self.assertEqual({b["name"]: b["letter"] for b in self.report(section="instances")["items"] if b["name"] != "Host"}, {"Port": "A", "Right": None})
            out = self.report()
            self.assertFalse(out["complete"], "partial placement adds unassessed diagnostic")
            self.assertTrue({"child-unreleased", "two-revisions", "boards-collide"} <= {f["kind"] for f in out["items"]}, [f["kind"] for f in out["items"]])
            # An interface kept here for a board without one, which only the working design shows.
            self.edit([{"op": "publish", "id": "Host", "name": "Test", "contacts": [{"object": "X6", "role": "probe", "required": False}]}], "write")
            kept, = [f for f in self.report(section="interfaces")["items"] if f["kept_in"] == "product"]
            self.assertEqual((kept["name"], [(c["name"], c["role"], c["required"]) for c in kept["contacts"]]), ("Test", [("1", "probe", False)]))
            self.edit([{"op": "publish", "id": "Host", "interface": "Test", "name": "Probe", "contacts": [{"object": "X6"}, {"object": "X5", "pad": "1", "name": "GND"}]}], "write")
            again, = [f for f in self.report(section="interfaces")["items"] if f["kept_in"] == "product"]
            self.assertEqual((again["interface"], again["name"], again["contacts"][0]["contact"]), (kept["interface"], "Probe", kept["contacts"][0]["contact"]), "a contact keeps its ID by name")
            # A connection made again without the harness, by equal names, then taken away with its board.
            mate = self.report(section="connections")["items"][0]["mate"]
            again = self.edit([{"op": "connect", "id": "Bay 1", "from": ["Host", "Bay 1"], "to": ["Port", "Edge"]}], "write")
            self.assertIn("the lead of the base design", json.dumps(again))
            wires = [w for w in self.report(section="connections")["items"] if w["mate"] == mate]
            self.assertEqual([(w["connection"], w["state"], w["from"]["name"], w["to"]["name"]) for w in wires], [("Bay 1", "joined", p, p) for p in PINS])
            self.edit([{"op": "remove", "id": "Port"}], "write")
            self.assertEqual({w["connection"] for w in self.report(section="connections")["items"]}, {"Bay 2"})
            rows = [r for k, r in read_design(self.path).items() if k.startswith("assembly.")]
            self.assertEqual(sorted((r["type"], r["name"]) for r in rows), [("instance", "Host"), ("instance", "Right"), ("mate", "Bay 2"), ("source", "Card"), ("source", "Host")])

    def test_later_edits_use_what_earlier_ones_named(self):
        with self.server(self.root / "Card/Card.waffle", "--allow-write"):
            self.command("new_revision", {"letter": "B"})
            self.command("release_revision", {"letter": "B"})
        shutil.copytree(self.root / "Card", self.root / "Copy")
        with self.product("--allow-write"):
            # Revision B is read for a source that has its name and its path only since the edits before.
            self.edit([{"op": "set", "id": "Card", "name": "Port"}, {"op": "set", "id": "Port", "path": "../Copy/Card.waffle"}, {"op": "update_revision", "id": "Port", "revision": "B"}], "write")
            card, = [s for s in self.report()["sources"] if s["name"] == "Port"]
            self.assertEqual((card["letter"], card["status"]), ("B", "released"))
            # The saved designs of two folders are two sources, one of them however its path is written, also as its folder.
            add = [{"op": "add_board", "name": name, "project": path, "revision": "working"} for name, path in (("One", CARD), ("Two", "../Copy/Card.waffle"), ("Three", "../Copy/./"))]
            self.edit([*add, {"op": "add_board", "name": "Four", "project": CARD, "revision": "A"}, {"op": "update_revision", "id": "Card", "revision": "B", "instances": ["One"]}], "write", error=True)
            self.edit(add, "write")
            boards = {b["name"]: b["source"] for b in self.report(section="instances")["items"]}
            self.assertEqual((boards["Two"], len({boards[n] for n in ("One", "Two", "Left")})), (boards["Three"], 3))
            # A revision is one source in both folders. It takes the new path once its own cannot be read.
            revised = {"op": "add_board", "name": "Five", "project": CARD, "revision": "B"}
            self.edit([revised], "write")
            path = lambda: next(r for r in read_design(self.path).values() if isinstance(r, dict) and r.get("name") == "Port")["project"]["path"]  # noqa: E731
            self.assertEqual(path(), "../Copy/Card.waffle")
            shutil.rmtree(self.root / "Copy")
            self.edit([dict(revised, name="Six"), {"op": "remove", "id": "Two"}, {"op": "remove", "id": "Three"}], "write")
            self.assertEqual(path(), CARD)
            self.assertTrue(self.report()["complete"])

    @unittest.skipIf(os.name == "nt" or not hasattr(os, "geteuid") or os.geteuid() == 0, "needs a file this user cannot read")
    def test_a_child_without_read_permission_is_one_unread_board(self):
        manifest = self.root / "Card/Card.waffle"
        for locked in (manifest, manifest.parent):
            mode = locked.stat().st_mode
            locked.chmod(0)
            try:
                with self.server(self.path, "--allow-write", "--workspace-root", str(self.root)):
                    out = self.report()
                    self.assertEqual((out["complete"], {s["name"]: s.get("reason") for s in out["sources"]}), (False, {"Host": None, "Card": "no-access"}))
                    said = " ".join(f["text"] for f in out["items"])
                    self.assertIn(CARD, said)
                    self.assertNotIn(str(self.root), said)
                    self.assertFalse(self.call("release_assembly", {"build": 1, "dry_run": True})["ready"])
                    self.assertIn("proposal_file", self.edit([{"op": "set", "id": "Left", "name": "Port"}]))
            finally:
                locked.chmod(mode)

    def test_edits_refused(self):
        connect = {"op": "connect", "from": ["Host", "Bay 1"], "to": ["Left", "Edge"]}
        with self.product("--allow-write"):
            before = authored_files(self.root / "Product")
            for entry, why in (
                    ({"op": "place", "id": "Left"}, "pose"),
                    ({"op": "remove", "id": "Left", "name": "x"}, "edits[0].name: remove does not take it. It takes id."),
                    ({"op": "remove", "id": "Host"}, "Several rows are called \"Host\". Give the ID of one"),
                    ({"op": "remove", "id": "Rear"}, "edits[0].id: There is no row \"Rear\""),
                    ({"op": "set", "id": "Left", "variant": "Full"}, "edits[0].variant: There is no variant \"Full\". It has no variants"),
                    ({"op": "set", "id": "Left", "path": "../Card/Card.waffle"}, "edits[0].id: There is no board source \"Left\""),
                    ({"op": "add_board", "name": "Rear", "project": HOST, "revision": "A"}, "edits[0].variant: Choose the variant that is installed. It has No ID"),
                    ({"op": "add_board", "name": "Rear", "project": CARD, "revision": "B"}, "edits[0].revision: Card has no revision \"B\". It has A (released)"),
                    ({"op": "add_board", "name": "Rear", "project": CARD, "revision": "A", "board": "Main"}, "edits[0].board: There is no board \"Main\". It has Card board"),
                    ({"op": "add_board", "name": "Rear", "project": "../Rear/Rear.waffle", "revision": "A"}, "There is nothing at ../Rear/Rear.waffle"),
                    ({"op": "add_board", "name": "Rear", "project": "Instrument.waffle", "revision": "working"}, "cannot contain itself"),
                    ({"op": "add_board", "name": "Rear", "project": str(self.root / "Card/Card.waffle"), "revision": "A"}, "is not relative to this project's folder"),
                    ({"op": "update_revision", "id": "Card", "revision": "A", "instances": ["Host"]}, "edits[0]"),
                    ({"op": "publish", "id": "Host", "name": "T", "contacts": [{"object": "X9"}]}, "contacts[0].object: There is no component or free pad \"X9\""),
                    ({"op": "publish", "id": "Host", "name": "T", "contacts": [{"object": "X1", "pad": "7"}]}, "contacts[0].pad: X1 has no pad \"7\". Its pads are 1."),
                    ({"op": "publish", "id": "Host", "name": "T", "interface": "U", "contacts": [{"object": "X1"}]}, "edits[0].interface: There is no interface kept in this product \"U\""),
                    (dict(connect, pins=[{"from": "P1", "to": "P7"}]), "edits[0].pins[0].to: There is no contact \"P7\""),
                    (dict(connect, to=["Left", "Rim"]), "edits[0].to: There is no interface \"Rim\". It has Edge."),
                    (dict(connect, **{"from": ["Host"]}), "edits[0].from: Name the interface of the board after the board. It has Bay 1, Bay 2.")):
                self.assertIn(why, self.edit([entry], "write", error=True), entry)
            # All or none: the first edit alone would do.
            self.assertIn("edits[1].id", self.edit([{"op": "set", "id": "Left", "name": "Port"}, {"op": "remove", "id": "Left"}], "write", error=True))
            self.assertEqual(authored_files(self.root / "Product"), before)
            stale = self.call("edit_assembly", {"edits": [{"op": "remove", "id": "Left"}], "mode": "write", "source_sha256": "0" * 64}, error=True)
            self.assertIn("changed since revision", stale)
        with self.product():
            self.assertIn("--allow-write", self.edit([{"op": "remove", "id": "Left"}], "write", error=True))

    def test_a_child_that_cannot_be_read_makes_the_answer_incomplete(self):
        def reasons(**options):
            with self.product(**options):
                out = self.report()
                self.assertFalse(out["complete"])
                self.assertGreater(out["blocking"], 0)
                self.assertFalse(self.report(section="quantities")["complete"])
                self.assertFalse(self.call("release_assembly", {"build": 1, "dry_run": True})["ready"])
                return {s["name"]: s.get("reason") for s in out["sources"]}, " ".join(f["text"] for f in out["items"])
        why, text = reasons(roots=False)
        self.assertEqual(why, {"Host": "no-access", "Card": "no-access"})
        self.assertIn("--workspace-root", text)
        card = self.root / "Card"
        card.rename(self.root / "Moved")
        try:
            before = authored_files(self.root / "Moved")
            (self.root / "Card").mkdir()
            why, text = reasons()
            self.assertEqual(why, {"Host": None, "Card": "not-found"})
            with self.product("--allow-write"):
                self.edit([{"op": "set", "id": "Card", "path": "../Moved/Card.waffle"}], "write")
                self.assertTrue(self.report()["complete"], "a project that moved is found again by its new path")
                self.assertEqual(authored_files(self.root / "Moved"), before)
                self.edit([{"op": "set", "id": "Card", "path": HOST}], "write")
            self.assertEqual(reasons()[0]["Card"], "wrong-project")
        finally:
            shutil.rmtree(card)
            (self.root / "Moved").rename(card)
        with self.product("--allow-write"):
            self.edit([{"op": "set", "id": "Card", "path": CARD}], "write")
        packs = [p for p in card.rglob("*") if p.is_file() and p.parent.name == "assets"]
        self.assertTrue(packs, "the card's released revision is stored")
        for pack in packs:
            pack.unlink()
        self.assertEqual(reasons()[0]["Card"], "damaged")
        manifest = card / "Card.waffle"
        whole = manifest.read_text(encoding="utf-8")
        manifest.write_text(whole.replace('"formatVersion":"2.0"', '"formatVersion":"9.0"', 1), encoding="utf-8")
        self.assertEqual(reasons()[0]["Card"], "newer-format")
        manifest.write_text(whole[:len(whole) // 2], encoding="utf-8")
        self.assertEqual(reasons()[0]["Card"], "damaged")
        (card / "Card.kicad_pcb").write_text("(kicad_pcb)", encoding="utf-8")
        with self.product("--allow-write"):
            self.edit([{"op": "set", "id": "Card", "path": "../Card/Card.kicad_pcb"}], "write")
        why, text = reasons()
        self.assertEqual(why["Card"], "not-found")
        self.assertIn("Import a design of another tool", text)

    def clearance(self, **args):
        """The clearance section: the report, and its findings as (kind, reason or None)."""
        out = self.report(section="clearance", **args)
        return out, [(f["kind"], f.get("reason")) for f in out["items"]]

    def test_flat_cables(self):
        nets = ("+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "GND", "SPARE", "+3V3")
        pins = [{"number": str(k + 1), "name": str(k + 1), "x": 0, "y": k * 2.54, "length": 2.54, "orientation": 0, "electrical": 4} for k in range(10)]
        header = {"id": "header", "name": "Header", "prefix": "J", "value": "Header", "height": 9, "symbol": {"pins": pins, "shapes": []}, "footprint": {"name": "Header", "shapes": [], "pads": [
            {"number": str(k + 1), "x": 1.27 if k % 2 else -1.27, "y": (k // 2 - 2) * 2.54, "w": 1, "h": 1, "shape": "rect", "angle": 0, "drill": 0, "layer": "Top"} for k in range(10)]}}
        for name in ("Main", "Panel"):
            path = self.root / name / (name + ".waffle")
            write_design(path, model(name, [{"id": "j1", "kind": "part", "def": "header", "ref": "J1", "x": 20, "y": 10, "angle": 0, "value": "Header", "pinNets": {str(k + 1): net for k, net in enumerate(nets)}}], [header]))
            with self.server(path, "--allow-write"):
                self.command("publish_interface", {"name": "Data", "contacts": [{"object": "J1", "pad": str(k + 1), "name": str(k + 1)} for k in range(10)]})
        boards = [{"op": "add_board", "name": name, "project": "../%s/%s.waffle" % (name, name), "revision": "working"} for name in ("Main", "Panel")]
        join = {"op": "connect_cable", "name": "W1", "cable": {"kind": "ribbon", "name": "RC10", "supply": "drawing", "ends": [{"along": 0, "face": "back", "stripe": "first"}, {"along": 90, "face": "back", "stripe": "last"}]},
                "plugs": [{"on": ["Main"]}, {"on": ["Panel", "Data"]}]}
        with self.product("--allow-write"):
            self.edit([*boards, join], "write")
            finding, = [f for f in self.report()["items"] if f["kind"] == "cable-wiring"]
            self.assertIn("W1 arrives reversed at Panel J1", finding["text"])
            cable, = self.report(section="cables")["items"]
            self.assertEqual((cable["name"], cable["cable"]["ways"], cable["cable"]["pitch"], cable["judged"]["state"]), ("W1", 10, 1.27, "wrong"))
            self.assertEqual([(e["number"], e["board"], e["pattern"], e["stripe"]) for e in cable["ends"]], [(1, "Main", "straight", "first"), (2, "Panel", "ends", "last")])
            # The repair, by the name of the cable. An end without an ID is the one at its place.
            fixed = [dict(join["cable"]["ends"][k], stripe="first") for k in (0, 1)]
            self.edit([{"op": "set_cable", "id": "RC10", "cable": {"ends": fixed, "tolerance": [2, 5]}}], "write")
            again, = self.report(section="cables")["items"]
            self.assertEqual((again["judged"], [e["end"] for e in again["ends"]]), ({"state": "right", "by": "names"}, [e["end"] for e in cable["ends"]]))
            wire = [w for w in self.report(section="connections")["items"] if w["connection"] == "W1"][2]
            self.assertEqual((wire["wire"], wire["state"], [e["net"] for e in wire["ends"]]), (3, "joined", ["SDA", "SDA"]))
            self.assertEqual([r["wire"] for r in self.report(trace=["Main", "Data", "3"])["rows"]], [3])
            # Only the wires that were looked at can be accepted.
            self.assertIn("is not the one that was looked at", self.edit([{"op": "accept_wiring", "id": "W1", "wiring": cable["wiring"]}], error=True))
            self.edit([{"op": "accept_wiring", "id": "W1", "wiring": again["wiring"]}], "write")
            self.assertEqual(self.report(section="cables")["items"][0]["judged"]["by"], "want")
            self.assertEqual([(c["name"], c["quantity"], c["length"]) for c in self.report(section="quantities", build=3)["cables"]], [("RC10", 3, 90)])
            # The way of the cable: the side a plug comes from is a fact to be told. Then its least length is known.
            self.edit([{"op": "place", "id": "Main", "pose": {}}, {"op": "place", "id": "Panel", "pose": {"at": [100, 0, 0]}}], "write")
            out_c, _ = self.clearance()
            self.assertIn("cable", [d["reason"] for d in out_c.get("diagnostics", [])])
            self.edit([{"op": "set_connector", "connector": [name], "kind": "ribbon", "entry": "up", "source": "Drawing of the header"} for name in ("Main", "Panel")], "write")
            out, found = self.clearance()
            self.assertIn(("cable-length", "short"), found)
            self.assertEqual((out["cables"][0]["spans"][0]["needs"], out["cables"][0]["proposals"][0]["needs"]), (100, [100]))
            dry = self.call("release_assembly", {"build": 1, "dry_run": True})
            self.assertFalse(dry["ready"])
            self.assertIn(("cable-length", "fail"), [(kind(c), c["status"]) for c in dry["untrusted_design_text"]["checks"]])
            # A board at an angle for which no way is worked out: the check is not complete, and too short stays an error.
            self.edit([{"op": "place", "id": "Panel", "pose": {"at": [100, 0, 0], "turn": [0, 0, 30]}}], "write")
            out, found = self.clearance()
            self.assertFalse(out["complete"])
            self.assertEqual(out["cables"][0]["spans"][0]["reason"], "angle")
            self.assertIn(("cable-length", "short"), found)
            self.assertIn("cable", [d["reason"] for d in out.get("diagnostics", [])])
            # Boards above each other: the proposed faces keep the cable out of both, as the same report says when they are taken.
            self.edit([{"op": "place", "id": "Panel", "pose": {"at": [0, 0, 25]}}], "write")
            best = self.clearance()[0]["cables"][0]["proposals"][0]
            self.assertTrue(best["free"])
            self.edit([{"op": "set_cable", "id": "RC10", "cable": {"ends": [dict(end, face=best["faces"][e["end"]], along=best["along"][e["end"]]) for end, e in zip(fixed, again["ends"])]}}], "write")
            self.assertNotIn(("cable-route", "through"), self.clearance()[1])
            # An FFC on this header does not fit, and what is wrong with an edit is said at its place.
            for entry, why in ((dict(join, plugs=[{"on": ["Main"]}, {"on": ["Rear"]}]), "edits[0].plugs[1].on: There is no installed board \"Rear\""), ({"op": "set_cable", "id": "RC11", "cable": {"note": "x"}}, "edits[0].id: There is no cable \"RC11\""),
                               ({"op": "remove", "id": "RC10"}, "RC10 is used by W1"), (dict(join, plugs=[{"on": ["Main"], "end": 2}, {"on": ["Panel"]}]), "Leave end out"), ({"op": "connect_cable", "name": "W2", "like": "W1"}, "what the copy is plugged into"),
                               ({"op": "set_connector", "connector": ["Main"], "kind": "ribbon", "first": "99"}, "J1 has no pad 99")):
                self.assertIn(why, self.edit([entry], error=True))
            self.edit([{"op": "connect_cable", "id": "W1", "plugs": [{"on": ["Main"], "end": 2}, {"on": ["Panel"], "end": 1}]}, {"op": "remove", "id": "W1"}], "write")
            self.assertEqual(self.report(section="cables")["items"], [])

    def test_positions_and_clearance(self):
        touch = [{"op": "connect", "id": "Bay 1", "from": ["Host", "Bay 1"], "to": ["Left", "Edge"]}]
        with self.product("--allow-write"):
            out, found = self.clearance()
            self.assertEqual((out["complete"], out["blocking"], found, out["examined"]["not_checked"]), (False, 0, [], ["placement and clearance"]))
            seat = {"op": "seat", "id": "Left", "connection": "Bay 1", "height": 3}
            self.assertIn("Bay 1 is a harness", self.edit([seat], error=True))
            self.assertIn("There is no connection \"Bay 9\"", self.edit([dict(seat, connection="Bay 9")], error=True))
            self.assertIn("edits[0].height: set does not take it", self.edit([{"op": "set", "id": "Left", "name": "L", "height": 3}], error=True))
            plan = lambda: self.call("release_assembly", {"build": 1, "dry_run": True})  # noqa: E731
            row = lambda: [(kind(c), c["status"]) for c in plan()["untrusted_design_text"]["checks"] if kind(c) in ("fit", "fit-unassessed", "fit-unchecked", "boards-collide")]  # noqa: E731
            self.assertEqual(row(), [("fit", "skip")], "a product without positions is not checked for them")
            # The card on the springs of its bay. The other card has no position yet.
            self.edit([*touch, {"op": "place", "id": "Host", "pose": {}}, seat], "write")
            out, found = self.clearance()
            self.assertEqual((out["complete"], found), (False, [("fit-unchecked", "height"), ("fit-unchecked", "estimate")]))
            self.assertIn("position", [d["reason"] for d in out.get("diagnostics", [])])
            wire, = out["connections"]
            self.assertEqual((wire["connection"], wire["height"], wire["compression"]), ("Bay 1", [3, 3], None))
            self.assertEqual((out["simplified_total"], {s["ref"] for s in out["simplified"]}), (6, {"X%d" % n for n in range(1, 7)}))
            self.assertEqual(row(), [("fit-unchecked", "warn"), ("fit-unassessed", "warn")], "what was not looked at does not pass")
            dry = plan()
            self.assertEqual((dry["ready"], dry["complete"]), (True, False), "nothing stops the release, but a board was not looked at")
            self.assertRegex(next(c["summary"] for c in dry["untrusted_design_text"]["checks"] if kind(c) == "fit-unassessed"), r"^1 board is not checked for clearance: Right has no position\.")
            self.assertIn("try: It compares the contacts and connections, not the clearance", self.call("assembly_report", {"try": {"id": "Card", "revision": "A"}, "section": "clearance"}, error=True))
            self.edit([{"op": "place", "id": "Right", "pose": {"at": [0, 0, 30]}}], "write")
            out, found = self.clearance()
            self.assertEqual((out["complete"], out["blocking"], found), (True, 0, [("fit-unchecked", "height"), ("fit-unchecked", "estimate")]))
            self.assertTrue(plan()["complete"])
            self.edit([{"op": "set_clearance", "gap": 30}], "write")
            out, found = self.clearance()
            self.assertEqual((out["gap"], {k for k, _ in found if k != "fit-unchecked"}), (30, {"boards-close"}))
            self.edit([{"op": "set_clearance", "gap": 1}, {"op": "place", "id": "Right", "pose": {"at": [0, 0, 1]}}], "write")
            out, found = self.clearance()
            self.assertIn(("boards-collide", None), found)
            self.assertEqual(out["blocking"], sum(k == "boards-collide" for k, _ in found))
            self.assertEqual(self.report()["blocking"], out["blocking"], "section=findings has parity with clearance")
            self.assertIn(("boards-collide", "fail"), row())
            self.assertIn("Not released", self.call("release_assembly", {"build": 1}, error=True))
            overrides = [{"check": c["id"], "reason": "The cards are not fitted together"} for c in plan()["untrusted_design_text"]["checks"] if kind(c) == "boards-collide"]
            made = self.call("release_assembly", {"build": 1, "overrides": overrides})
            self.assertEqual((made["ok"], made["complete"]), (True, True))
            self.edit([{"op": "place", "id": "Right", "pose": None}], "write")
            made = self.call("release_assembly", {"build": 1})
            self.assertEqual((made["ok"], made["complete"]), (True, False))

    def plate(self, width, height):
        """The STEP file of a bare board of this size."""
        block = model("Block", [])
        block["documents"][0]["outline"] = [[0, 0], [width, 0], [width, height], [0, height]]
        with self.server(write_design(self.root / "Block/Block.waffle", block), "--allow-write"):
            return Path(self.call("export_step", {})["path"]).read_text(encoding="utf-8")

    def tall(self, *steps):
        """A board with a post that stands 12 mm high, as its 3D model says, released as A. Its footprint, manifest and saved model."""
        post = dict(SPRING, id="post", name="Post", footprint=dict(SPRING["footprint"], name="Post", model3d={"file": "post.step", "stepText": self.plate(4, 12), "offset": [0, 0, 0], "rotation": [-90, 0, 0]}))
        tall = write_design(self.root / "Tall/Tall.waffle", model("Tall", [dict(spring(1, "SIG"), **{"def": "post", "ref": "H1", "x": 20})], [post]))
        packed, = (self.root / "Tall/models").iterdir()
        with self.server(tall, "--allow-write"):
            for name, args in steps:
                self.call(name, dict(args, mode="write"))
            self.command("release_revision", {"letter": "A", "overrides": [{"check": "drc", "reason": "The net has one end"}]})
        return post, tall, packed

    def test_the_clearance_reads_the_models_of_a_board(self):
        post, tall, packed = self.tall()
        before = authored_files(tall.parent)
        with self.product("--allow-write"):
            for revision in ("A", "working"):
                self.edit([{"op": "add_board", "name": "Tall " + revision, "project": "../Tall/Tall.waffle", "revision": revision}, {"op": "place", "id": "Tall " + revision, "pose": {}},
                           {"op": "place", "id": "Left", "pose": {"at": [0, 0, 8]}}], "write")
                out, found = self.clearance()
                self.assertEqual(found, [("boards-collide", None)], revision)
                self.assertIn("position", [d["reason"] for d in out.get("diagnostics", [])])
                self.assertRegex(out["items"][0]["text"], r"\(H1\).* go into each other")
                self.edit([{"op": "place", "id": "Left", "pose": {"at": [0, 0, 16]}}], "write")
                self.assertEqual(self.clearance()[1], [], revision)
                whole = packed.read_bytes()
                for damaged in (None, b"no model", whole[:-8] + bytes(8)):
                    packed.unlink(missing_ok=True)
                    if damaged is not None:
                        packed.write_bytes(damaged)
                    out, found = self.clearance()
                    self.assertFalse(out["complete"])
                    # A saved design is not used at all with a damaged file, nor a revision without one it names.
                    self.assertIn("Tall " + revision + " cannot be read" if damaged is None or revision == "working" else "H1 (3D model missing or not readable)", " ".join(f["text"] for f in [*out["items"], *out.get("diagnostics", [])]))
                packed.write_bytes(whole)
                self.edit([{"op": "remove", "id": "Tall " + revision}] if revision == "working" else [{"op": "place", "id": "Tall A", "pose": None}], "write")
        self.assertEqual(authored_files(tall.parent), before)
        # A file that is whole but no STEP model is told like one that is missing.
        post["footprint"]["model3d"]["stepText"] = "ISO-10303-21;\nEND-ISO-10303-21;\n"
        write_design(self.root / "Odd/Odd.waffle", model("Odd", [dict(spring(1, "SIG"), **{"def": "post", "ref": "H1"})], [post]))
        with self.product("--allow-write"):
            self.edit([{"op": "add_board", "name": "Odd", "project": "../Odd/Odd.waffle", "revision": "working"}, {"op": "place", "id": "Odd", "pose": {}}], "write")
            out, _ = self.clearance()
            self.assertIn("Odd is not checked in full: H1 (", " ".join(f["text"] for f in [*out["items"], *out.get("diagnostics", [])]))
            self.assertFalse(out["complete"])

    def test_the_clearance_reads_the_enclosure_of_a_board(self):
        # The board keeps where its enclosure stands and the digest of its STEP file, which is with the imports: here a lid 10 mm up.
        step = self.plate(40, 20)
        design = model("Boxed", [])
        design["documents"][0]["mcad"] = {"enclosure": {"name": "lid.step", "digest": enclosure_digest(step), "bytes": len(step), "offset": [0, 0, 10], "rz": 0, "gap": 1}}
        boxed = write_design(self.root / "Boxed/Boxed.waffle", design)
        original = keep_enclosure(boxed, "boxed-pcb", step, enclosure_digest(step))
        with self.server(boxed, "--allow-write"):
            self.command("release_revision", {"letter": "A", "overrides": [{"check": "drc", "reason": "The enclosure is checked in the product"}]})
        before = authored_files(boxed.parent)
        with self.product("--allow-write"):
            for revision in ("A", "working"):
                self.edit([{"op": "add_board", "name": "Lidded", "project": "../Boxed/Boxed.waffle", "revision": revision}, {"op": "place", "id": "Lidded", "pose": {}},
                           {"op": "place", "id": "Left", "pose": {"at": [0, 0, 10.5]}}], "write")
                out, found = self.clearance()
                self.assertEqual(found, [("boards-collide", None)], revision)
                self.assertIn("position", [d["reason"] for d in out.get("diagnostics", [])])
                self.assertRegex(out["items"][0]["text"], r"the enclosure lid\.step.* go into each other")
                self.edit([{"op": "place", "id": "Left", "pose": {"at": [0, 0, 5]}}], "write")
                self.assertEqual(self.clearance()[1], [], revision)
                checks = {c["id"].split("/")[-1]: c for c in self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["checks"] if "Boxed" in c["label"]}
                self.assertEqual(checks["drc"]["status"], "pass", checks["drc"]["summary"])
                if revision == "A":
                    # Without its file a frozen board can still be read, and the clearance says what it lacks.
                    original.unlink()
                    out, found = self.clearance()
                    self.assertEqual((out["complete"], found, [d["reason"] for d in out.get("diagnostics", [])]), (False, [], ["position", "model"]))
                    self.assertIn("lid.step (enclosure not loaded)", out["diagnostics"][1]["text"])
                    original.write_text(step, encoding="utf-8")
                self.edit([{"op": "remove", "id": "Lidded"}], "write")
        self.assertEqual(authored_files(boxed.parent), before)

    def test_release_brings_the_models_of_a_board(self):
        post, tall, packed = self.tall(("propose_rule_change", {"changes": [{"action": "add", "type": "componentHeight", "name": "Low", "set": {"max": 5}}]}))
        order = {"build": 1, "date": "2026-12-26T12:00:00Z"}
        with self.server(tall, "--allow-write"):
            asked = {"job": "Everything", "date": order["date"], "revision": "A", "overrides": [{"check": "drc", "reason": "The post may stand out"}]}
            own = self.call("release", dict(asked, mode="write"))
            drc, = [c["summary"] for c in self.call("release", dict(asked, mode="plan"))["checks"] if c["id"] == "drc"]
        models = lambda files: {Path(name).name: archive.read(name) for f in files if f["path"].endswith(".zip") for archive in [zipfile.ZipFile(f["path"])] for name in archive.namelist() if name.endswith(".step")}  # noqa: E731
        with self.product("--allow-write"):
            self.edit([{"op": "add_board", "name": "Tall", "project": "../Tall/Tall.waffle", "revision": "A"}], "write")
            plan = self.call("release_assembly", dict(order, dry_run=True))["untrusted_design_text"]
            key, = [j["key"] for j in plan["jobs"] if j["name"] == "Tall"]
            # The board has no position in the product, but its own rules measure its parts.
            self.assertEqual([c["summary"] for c in plan["checks"] if c["id"] == key + "/drc"], [drc])
            order.update(jobs={key: "Everything"}, overrides=[{"check": key + "/drc", "reason": "The post may stand out"}])
            made = self.call("release_assembly", order)
            self.assertEqual((made["ok"], made["complete"], self.call("release_assembly", dict(order, dry_run=True))["complete"]), (True, True, True))
            step, = models(made["files"]).values()
            self.assertEqual([step], list(models(own["files"]).values()), "the same 3D model as in a release of the board itself")
            self.assertNotIn("post.step", " ".join(made["untrusted_design_text"]["notes"]))
            packed.write_bytes(packed.read_bytes()[:-8] + bytes(8))
            dry = self.call("release_assembly", dict(order, dry_run=True))
            self.assertEqual((dry["ready"], dry["complete"]), (True, False))
            self.assertIn("1 3D model could not be read: post.step.", next(c["summary"] for c in dry["untrusted_design_text"]["checks"] if c["id"] == key + "/models"))
            made = self.call("release_assembly", order)
            self.assertFalse(made["complete"])
            self.assertIn("Tall-A: 1 3D model could not be read: post.step.", " ".join(made["untrusted_design_text"]["notes"]))
            self.assertNotEqual(list(models(made["files"]).values()), [step])

    def test_release_checks_height_on_another_board_of_a_panel(self):
        post = dict(SPRING, id="post", name="Post", footprint=dict(SPRING["footprint"], name="Post", model3d={"file": "post.step", "stepText": self.plate(4, 12), "offset": [0, 0, 0], "rotation": [-90, 0, 0]}))
        post.pop("height", None)
        design = model("Panelled", [dict(spring(1, "SIG"), x=20)], [SPRING, post])
        small = dict(design["documents"][0], id="small-pcb", name="Small board", items=[dict(spring(1, "SIG"), id="h1", **{"def": "post", "ref": "H1", "x": 20, "dnp": True})])
        panel = {"id": "both-panel", "kind": "panel", "name": "Both", "grid": 1, "items": [], "outline": [], "notes": [],
                 "panel": {"board": design["documents"][0]["id"], "rows": 1, "cols": 2, "cells": {"0,1": {"board": small["id"]}}}}
        design["documents"].extend([small, panel])
        design["outputJobs"] = [{"name": "Array", "panel": panel["id"], "outputs": [{"kind": "gerber"}, {"kind": "step"}]}]
        child = write_design(self.root / "Panelled/Panelled.waffle", design)
        with self.server(child, "--allow-write"):
            self.call("propose_rule_change", {"changes": [{"action": "add", "type": "componentHeight", "name": "Low", "set": {"max": 5}}], "mode": "write"})
            self.command("release_revision", {"letter": "A", "overrides": [{"check": "drc", "reason": "The post may stand out"}]})
            own = self.call("release", {"job": "Array", "revision": "A", "mode": "plan"})
            own_drc, = [(c["status"], c["summary"]) for c in own["checks"] if c["id"] == "drc"]
            self.assertEqual(own_drc[0], "fail")
            self.assertIn("1 violation on Small board", own_drc[1])
        with self.product("--allow-write"):
            self.edit([{"op": "add_board", "name": "Panelled", "project": "../Panelled/Panelled.waffle", "board": "Panelled board", "revision": "A"}], "write")
            order = {"build": 1, "date": "2026-12-26T12:00:00Z", "dry_run": True}
            key, = [j["key"] for j in self.call("release_assembly", order)["untrusted_design_text"]["jobs"] if j["name"] == "Panelled"]
            plan = self.call("release_assembly", dict(order, jobs={key: "Array"}))
            checks = plan["untrusted_design_text"]["checks"]
            drc, = [(c["status"], c["summary"]) for c in checks if c["id"] == key + "/drc"]
            self.assertEqual(drc, own_drc)
            self.assertIn(key + "/drc", plan["untrusted_design_text"]["blocking"])
            self.assertFalse(any(c["id"] == key + "/models" for c in checks))

    def test_release(self):
        with self.product():
            plan = self.call("release_assembly", {"build": 5, "dry_run": True})
            self.assertEqual((plan["complete"], plan["ready"], plan["blocking"], plan["written"]), (True, True, 0, False))
            self.assertEqual({j["folder"]: j["quantity"] for j in plan["untrusted_design_text"]["jobs"]}, {"Host-A": 5, "Card-A": 10})
            carried, = [c["carried"] for c in plan["untrusted_design_text"]["checks"] if "carried" in c]
            self.assertEqual(carried["reason"], "Nets are joined on the bench", "a reason recorded with the revision still holds")
            self.assertFalse((self.root / "Product/Instrument-outputs").exists())
            out = self.report(section="quantities", build=5)
            self.assertEqual(({p["comment"]: p["quantity"] for p in out["items"]}, {b["name"]: b["quantity"] for b in out["boards"]}), ({"1k": 10, "Spring": 30}, {"Host": 5, "Card": 10}))
            self.assertEqual([j["folder"] for j in self.report(section="outputs", build=5, offset=1)["items"]], [j["folder"] for j in plan["untrusted_design_text"]["jobs"]][1:])
            key, = [j["key"] for j in plan["untrusted_design_text"]["jobs"] if j["name"] == "Card"]
            self.assertEqual({j["jobSet"] for j in plan["untrusted_design_text"]["jobs"]}, {"Generic fab + assembly"})
            chosen = self.call("release_assembly", {"build": 5, "dry_run": True, "jobs": {key: "JLCPCB order"}})
            self.assertEqual({j["name"]: j["jobSet"] for j in chosen["untrusted_design_text"]["jobs"]}, {"Host": "Generic fab + assembly", "Card": "JLCPCB order"})
            self.assertIn("orders no board", self.call("release_assembly", {"build": 5, "dry_run": True, "jobs": {"Card": "JLCPCB order"}}, error=True))
            self.assertIn("dry_run", self.call("release_assembly", {"build": 5}, error=True))
            self.assertIn("dry_run", self.call("release_assembly", {"build": 5, "dry_run": False}, error=True))
            self.assertFalse((self.root / "Product/Instrument-outputs").exists())
        with self.product("--allow-write"):
            made = self.call("release_assembly", {"build": 5, "date": "2026-12-26T12:00:00Z", "output_dir": "builds"})
            self.assertEqual((made["ok"], made["recorded"]), (True, True))
            folder = Path(made["output_dir"]) / made["name"]
            self.assertLessEqual({"Host-A", "Card-A", "Connections.csv", "Quantities.csv", "assembly.json"}, {p.name for p in folder.iterdir()})
            for f in made["files"]:
                self.assertEqual(hashlib.sha256(Path(f["path"]).read_bytes()).hexdigest(), f["sha256"])
            self.assertEqual([r["id"] for r in self.call("list_releases")["recorded"]], [made["release"]])
            record, = read_design(self.path)["releases"]
            (built,), things = record["build"]["variants"], record["build"]["things"]
            self.assertEqual((built["quantity"], [(name, things[n]["letter"]) for _, name, n in things[built["thing"]]["holds"]]), (5, [("Host", "A"), ("Left", "A"), ("Right", "A")]))
            # A failed check needs a reason, and an unreleased board is never released.
            self.edit([{"op": "set", "id": "Host", "variant": "No ID"}], "write")
            stopped = self.call("release_assembly", {"build": 1}, error=True)
            self.assertIn("Not released", stopped)
            self.assertEqual(self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"], [ANY("assembly.contact-open")])
            overrides = [{"check": self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"][0], "reason": "The card has no ID here"}]
            self.assertEqual(self.call("release_assembly", {"build": 1, "dry_run": True, "overrides": overrides})["blocking"], 0)
            self.assertTrue(self.call("release_assembly", {"build": 1, "overrides": overrides})["ok"])
            self.edit([{"op": "update_revision", "id": "Card", "revision": "working"}], "write")
            # The saved design is that of Rev A, so the release takes Rev A.
            taken = self.call("release_assembly", {"build": 1, "dry_run": True, "overrides": overrides})
            self.assertEqual((taken["ready"], {j["folder"] for j in taken["untrusted_design_text"]["jobs"]}), (True, {"Host-A", "Card-A"}))
        with self.server(self.root / "Card/Card.waffle", "--allow-write"):
            self.command("new_revision", {"letter": "B"})
            self.command("publish_interface", {"name": "More", "contacts": [{"object": "l1"}]})
        with self.product("--allow-write"):
            plan = self.call("release_assembly", {"build": 1, "dry_run": True, "overrides": [*overrides, {"check": "child-ahead", "reason": "Not asked"}]})
            self.assertEqual((plan["ready"], plan["blocking"], plan["untrusted_design_text"]["blocking"]), (False, 1, [ANY("assembly.child-unreleased")]))
            self.assertIn("Not released", self.call("release_assembly", {"build": 1, "overrides": overrides}, error=True))
            self.assertEqual(len(read_design(self.path)["releases"]), 2)

    def test_a_second_release_of_a_day_has_a_folder_of_its_own(self):
        day = {"build": 1, "date": "2026-12-26T12:00:00Z"}
        with self.server(self.root / "Card/Card.waffle", "--allow-write"):
            self.command("new_revision", {"letter": "B"})
            self.command("release_revision", {"letter": "B"})
        with self.product("--allow-write"):
            first = self.call("release_assembly", day)
            folder = Path(first["output_dir"]) / first["name"]
            before = {p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}
            self.edit([{"op": "update_revision", "id": "Card", "revision": "B"}], "write")
            second = self.call("release_assembly", day)
            self.assertEqual(second["name"], first["name"] + "-2")
            orders = {p.name for p in (Path(second["output_dir"]) / second["name"]).iterdir() if p.is_dir()}
            self.assertEqual(orders, {"Host-A", "Card-B"}, "no order of the first release")
            self.assertEqual({p: p.read_bytes() for p in folder.rglob("*") if p.is_file()}, before)

    def test_an_imported_board_is_released_with_the_files_of_its_own_release(self):
        source, board = Path(__file__).resolve().parents[1] / "fixtures/altium/pidp11-io-expander", self.root / "Imported"
        names = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]
        write_design(board / "Board/Board.waffle", model("Board", []))
        for name in names:
            shutil.copy(source / name, board / "Board" / name)
        accept = lambda out: [{"check": c, "reason": "Only a test"} for c in out.get("untrusted_design_text", out)["blocking"]]  # noqa: E731
        date = "2026-12-26T12:00:00Z"
        with self.server(board / "Board/Board.waffle", "--allow-write"):
            child = Path(self.call("import_design", {"paths": names, "name": "Panel", "mode": "save-as"})["path"])
        with self.server(child, "--allow-write"):
            plan = self.call("release", {"job": "Generic fab + assembly"})
            self.command("release_revision", {"letter": "A", "overrides": accept(plan)})
            own = self.call("release", {"job": "Generic fab + assembly", "mode": "write", "date": date, "overrides": accept(plan)})
        with self.product("--allow-write"):
            self.edit([*({"op": "remove", "id": name} for name in ("Left", "Right")), {"op": "add_board", "name": "Panel", "project": os.path.relpath(child, self.path.parent), "revision": "A", "variant": None}], "write")
            plan = self.call("release_assembly", {"build": 1, "dry_run": True})
            made = self.call("release_assembly", {"build": 1, "date": date, "overrides": accept(plan)})
        def files(out, order):
            """The files of one board's package, without those that hold the reasons and the notes of the release."""
            package, = [f["path"] for f in out["files"] if f["path"].endswith(".zip") and order in f["path"]]
            with zipfile.ZipFile(package) as z:
                return {n.split("/", 1)[1]: z.read(n) for n in z.namelist() if not re.search(r"/(RELEASE\.md|release\.json|SHA256SUMS)$", n)}
        mine, theirs = files(made, "/Panel-A/"), files(own, "Panel")
        self.assertEqual(mine.keys(), theirs.keys())
        self.assertEqual([n for n in mine if mine[n] != theirs[n]], [])
        # Without the import data the board can still be made, and the release says so.
        index, = (p for p in child.parent.rglob("*") if p.is_file() and p.suffix == ".json" and "import" in str(p.relative_to(child.parent)))
        index.write_bytes(b"{}")
        with self.product("--allow-write"):
            made = self.call("release_assembly", {"build": 1, "date": date, "overrides": accept(plan)})
            self.assertTrue(any("import" in note for note in made["untrusted_design_text"]["notes"]), made["untrusted_design_text"]["notes"])

    def test_a_product_is_released_with_its_next_revision(self):
        with self.product("--allow-write"):
            self.edit([{"op": "set", "id": "Host", "variant": "No ID"}], "write")
            # The revision of a product is released with its boards, which are not checked by the command for one project.
            self.assertIn("release_assembly with freeze", self.command("release_revision", {"letter": "A"}, error=True))
            step = {"build": 1, "freeze": {"letter": "A", "notes": "First"}}
            blocking = self.call("release_assembly", dict(step, dry_run=True))["untrusted_design_text"]["blocking"]
            self.assertEqual(blocking, [ANY("assembly.contact-open")])
            made = self.call("release_assembly", dict(step, overrides=[{"check": blocking[0], "reason": "The card has no ID here"}]))
            self.assertRegex(made["name"], r"^Instrument-A-")
            self.assertEqual([r["id"] for r in self.call("list_releases")["recorded"]], [made["release"]])
            self.assertIn("released", self.edit([{"op": "set", "id": "Left", "name": "Port"}], "write", error=True), "the design stays as it was released")
            # The same revision can be built again.
            again = self.call("release_assembly", {"build": 2, "overrides": [{"check": blocking[0], "reason": "The card has no ID here"}]})
            self.assertRegex(again["name"], r"^Instrument-A-.*-2$")
        design = read_design(self.path)
        entry, = design["revisions"]
        self.assertEqual((entry["letter"], entry["notes"], design["revision"]["status"], len(design["releases"])), ("A", "First", "released", 2))
        self.assertEqual({r["revision"] for r in design["releases"]}, {"A"})

    def test_a_product_in_a_product(self):
        # A bay module is a host and a card on it. A rack holds it twice, and one variant leaves the second out.
        module, rack = self.root / "Module/Module.waffle", self.root / "Rack/Rack.waffle"
        write = ("--allow-write", "--workspace-root", str(self.root))
        for path in (module, rack):
            write_design(path, model(path.stem, []))
        with self.server(module, *write):
            self.edit([{"op": "add_board", "name": "Host", "project": HOST, "revision": "A", "variant": None}, {"op": "add_board", "name": "Card", "project": CARD, "revision": "A"},
                       {"op": "connect", "name": "Inside", "from": ["Host", "Bay 1"], "to": ["Card"]}, {"op": "publish", "name": "Port", "on": ["Host", "Bay 2"]}], "write")
        with self.server(rack, *write):
            self.command("variant_edit", {"op": "create", "name": "Small"})
            add = [{"op": "add_board", "name": n, "project": "../Module/Module.waffle", "revision": "working"} for n in ("One", "Two")]
            self.edit([*add, {"op": "add_board", "name": "Spare", "project": CARD, "revision": "A"},
                       {"op": "connect", "name": "Lead", "from": ["One", "Port"], "to": ["Spare"], "harness": {"name": "Lead", "parts": []}},
                       {"op": "choose", "id": "Two", "in": "Small", "installed": False}], "write")
            out = self.report(section="tree")
            self.assertEqual([(r["depth"], r["name"]) for r in out["items"]], [(0, "One"), (1, "Host"), (1, "Card"), (0, "Two"), (1, "Host"), (1, "Card"), (0, "Spare")])
            self.assertEqual((out["complete"], out["examined"]["instances"], out["examined"]["products"]), (True, 5, 2))
            path = self.call("assembly_report", {"trace": ["One › Host", "Bay 2", "P1"]})["untrusted_design_text"]
            self.assertEqual([m["net"] for m in path["net"]], ["SIG2", "SIG"])
            self.assertEqual((path["rows"][0]["from"]["as"]["connector"], path["rows"][0]["state"]), ("Port", "joined"))
            why = self.call("assembly_report", {"variant": "Small", "why": ["Two › Card"]})["untrusted_design_text"]["why"]
            self.assertIn("Small", json.dumps(why, ensure_ascii=False))
            row, = self.report(section="variants")["items"]
            self.assertEqual((row["name"], row["in"]), ("Two", {"Small": "Not installed"}))
            boards = lambda build: {b["name"]: b["quantity"] for b in self.report(section="quantities", build=build)["boards"]}  # noqa: E731
            self.assertEqual(boards([{"variant": None, "quantity": 2}, {"variant": "Small", "quantity": 1}]), {"Host": 5, "Card": 8})
            # What is inside a product is decided in its own project.
            self.assertIn("Open that project to change it", self.edit([{"op": "set", "id": "One › Card", "name": "X"}], "write", error=True))
            plan = self.report(section="before_release")
            self.assertEqual((plan["ready"], [(s["name"], s["state"]) for s in plan["items"]]), (False, [("Module", "never")]))
            self.assertIn("Say how many of each variant", self.call("release_assembly", {"build": 1}, error=True))
            self.assertIn("Not released", self.call("release_assembly", {"build": [{"variant": "Small", "quantity": 1}]}, error=True))
        with self.server(module, *write):
            blocked = self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]
            self.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}, "overrides": [{"check": c, "reason": "Its other bay is met from outside"} for c in blocked]})
        before = {name: authored_files(self.root / name) for name in ("Host", "Card", "Module")}
        with self.server(rack, *write):
            self.assertTrue(self.report(section="before_release")["ready"])
            build = [{"variant": None, "quantity": 2}, {"variant": "Small", "quantity": 1}]
            blocked = self.call("release_assembly", {"build": build, "dry_run": True})["untrusted_design_text"]["blocking"]
            accept = [{"check": c, "reason": "Only a test"} for c in blocked]
            made = self.call("release_assembly", {"build": build, "freeze": {"letter": "A"}, "overrides": accept})
            self.assertEqual((made["ok"], made["complete"]), (True, True))
            self.assertEqual({j: q for j, q in self.orders(made)}, {"Host-A": 5, "Card-A": 8})
            rows = [r for r in read_design(rack).values() if isinstance(r, dict) and r.get("type") == "source" and r["name"] == "Module"]
            self.assertEqual([r["revision"]["letter"] for r in rows], ["A"], "the release pinned the module it was made with")
            second = self.call("release_assembly", {"build": build, "overrides": accept})
            same = self.call("assembly_report", {"compare": [made["name"], second["name"]]})
            self.assertEqual(same["untrusted_design_text"]["items"], [])
        self.assertEqual({name: authored_files(self.root / name) for name in before}, before, "no child is written")

    def orders(self, made):
        """The PCB orders of a release that was made: [(board and revision, quantity)]."""
        told = json.loads((Path(made["output_dir"]) / made["name"] / "assembly.json").read_text(encoding="utf-8"))
        return [("%s-%s" % (told["build"]["things"][o["thing"]]["name"], told["build"]["things"][o["thing"]]["letter"]), o["quantity"]) for o in told["build"]["orders"]]

    def test_every_edit_is_in_the_tool_list(self):
        sys.path.insert(0, str(SERVER.parent))
        import assembly
        said = {m[1]: m[2] for m in re.finditer(r"(?:^|[;\n] ?)([a-z_]+) (\{.*?)(?=;[ \n]|$)", assembly.FIELDS, re.S)}
        self.assertEqual(said.keys(), assembly.EDITS.keys())
        for op, (required, optional) in assembly.EDITS.items():
            for field in required:
                self.assertRegex(said[op], r"\b%s\b(?!\?)" % field, op)
            for field in optional:
                self.assertRegex(said[op], r"\b%s\b" % field, op)

    def test_nothing_is_written_when_a_board_changes_during_the_release(self):
        from server import Server
        server = Server(self.path, allow_write=True, workspace_roots=[str(self.root)])
        self.addCleanup(server.close)
        automation, card = server.automation, self.root / "Card/Card.waffle"
        ask, before = automation.js, authored_files(self.root / "Product")

        def js(op, *args, **options):
            if op == "release_file" and args[0]["index"] == 0:
                card.write_text(card.read_text(encoding="utf-8").replace('"name":"Edge"', '"name":"Rim"'), encoding="utf-8")
            return ask(op, *args, **options)
        def refused(op, *args, **options):
            if op == "assembly_record":
                raise ValueError("The product takes no record.")
            return ask(op, *args, **options)
        for answer, why in ((refused, "takes no record"), (js, "Nothing was written")):
            automation.js = answer
            with self.assertRaisesRegex(ValueError, why):
                automation.call("release_assembly", {"build": 1})
            self.assertFalse((self.root / "Product/Instrument-outputs").exists())
        self.assertEqual(authored_files(self.root / "Product"), before, "the product has no record of it")
        # Another program writes the product between the files of the release and its record. That save is refused, so the files go.
        automation.js, files = ask, server.folder.files
        commit, read, refresh = files.commit, server.saved_bytes, server.folder.refresh
        product = self.root / "Product/Instrument.waffle"

        def overtaken(*args, **options):
            product.write_text(product.read_text(encoding="utf-8").replace('"name":"Instrument"', '"name":"Instrument 2"', 1), encoding="utf-8")
            return commit(*args, **options)
        kept = product.read_bytes()
        with mock.patch.object(type(files), "commit", lambda _, *args, **options: overtaken(*args, **options)), self.assertRaises(ValueError) as refusal:
            automation.call("release_assembly", {"build": 1})
        self.assertEqual(refusal.exception.code, "stale_source")
        self.assertNotEqual(product.read_bytes(), kept)
        self.assertEqual(list((self.root / "Product").glob("Instrument-outputs/releases/*/*")), [], "no folder without a record")
        product.write_bytes(kept)
        # Once the record is saved the release stands, also when the product cannot be read again after it.
        def unread(*_, **__):
            raise ValueError("The product cannot be read.")

        def committed(*args, **options):
            receipt = commit(*args, **options)
            server.saved_bytes = server.folder.refresh = unread
            return receipt
        with mock.patch.object(type(files), "commit", lambda _, *args, **options: committed(*args, **options)):
            made = automation.call("release_assembly", {"build": 1})
        server.saved_bytes, server.folder.refresh = read, refresh
        self.assertIn("could not be read again", made["warnings"][0])
        self.assertTrue(all(Path(f["path"]).is_file() for f in made["files"]))
        self.assertEqual([r["id"] for r in read_design(self.path)["releases"]], [made["release"]])
        self.assertTrue(automation.call("assembly_report", {})["complete"], "the next call reads it")

    def test_a_folder_that_is_no_longer_shared_is_no_longer_read(self):
        from server import Server
        server = Server(self.path, workspace_roots=[str(self.root / "Product")])
        self.addCleanup(server.close)
        reasons = lambda: {f.get("reason") for f in server.automation.call("assembly_report", {})["untrusted_design_text"]["items"]}  # noqa: E731
        server.client_workspace_roots = [self.root]
        self.assertNotIn("no-access", reasons())
        server.client_workspace_roots = []
        self.assertEqual(reasons(), {"no-access"})

    def test_a_product_with_revisions_is_still_saved_after_its_children_were_read(self):
        # The reader of the product must not be the one that last read a child: the next save is planned against it.
        with self.product("--allow-write"):
            self.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}})
            self.assertTrue(self.report()["complete"])
            self.assertIn("released", self.edit([{"op": "set", "id": "Left", "name": "Port"}], "write", error=True))
            self.command("new_revision", {"letter": "B"})
            self.assertTrue(self.report()["complete"])
            self.edit([{"op": "set", "id": "Left", "name": "Port"}], "write")
            self.assertTrue(self.report()["complete"])
            self.call("release_assembly", {"build": 1, "freeze": True})
        letters = [r["letter"] for r in read_design(self.path)["revisions"]]
        self.assertEqual(letters, ["A", "B"])

    def test_publish_interface(self):
        host = self.root / "Host/Host.waffle"
        with self.server(host, "--allow-write"):
            self.assertIn("released", self.command("publish_interface", {"name": "Bay 3", "contacts": [{"object": "X1"}]}, error=True), "a released revision is frozen")
            self.command("new_revision", {"letter": "B"})
            first = self.command("publish_interface", {"name": "Bay 1", "contacts": [{"object": "x1", "name": "P1", "role": "signal"}]})["untrusted_design_text"]
            for args, why in (({"name": "Bay 3", "interface": "Bay 9", "contacts": [{"object": "X1"}]}, "interface: Host board has no interface \"Bay 9\". It has Bay 1, Bay 2."),
                              ({"name": "Bay 3", "contacts": [{"object": "X99"}]}, "contacts[0].object: There is no component or free pad \"X99\"")):
                self.assertIn(why, self.command("publish_interface", args, error=True))
            again = self.command("publish_interface", {"interface": "Bay 1", "name": "Port", "contacts": [{"object": "X1", "name": "P1"}]})["untrusted_design_text"]
            self.assertEqual((again["interface"], again["contacts"][0]["id"]), (first["interface"], first["contacts"][0]["id"]))
        faces = [v["name"] for k, v in read_design(host).items() if k.startswith("interface.")]
        self.assertEqual(sorted(faces), ["Bay 2", "Port"])

    def test_every_session_has_the_tools_and_they_stay_small(self):
        with self.product():
            tools = {t["name"]: t for t in self.request("tools/list", {}, 30)["result"]["tools"]}
            self.assertLessEqual(ASSEMBLY, tools.keys())
            # Every agent session pays for them, also one that never builds a product.
            self.assertLess(sum(len(json.dumps(tools[name], ensure_ascii=False)) for name in ASSEMBLY), 12_000)
            self.assertIn("publish_interface", json.dumps(self.call("list_commands")))

    def test_cached_children_and_row_only_edits_avoid_rereading_tree(self):
        # Hard Condition 4: repeat reports and row-only edits do not re-read unchanged children from disk;
        # changing one child on disk re-reads only that child.
        sys.path.insert(0, str(SERVER.parent))
        import assembly
        import folder_files
        from server import Server

        module, rack, card_copy = self.root / "CacheMod/CacheMod.waffle", self.root / "CacheRack/CacheRack.waffle", self.root / "CacheCard/Card.waffle"
        shutil.copytree(self.root / "Card", self.root / "CacheCard")
        write = ("--allow-write", "--workspace-root", str(self.root))
        for path in (module, rack):
            write_design(path, model(path.stem, []))
        with self.server(module, *write):
            self.edit([{"op": "add_board", "name": "Host", "project": HOST, "revision": "A", "variant": None},
                       {"op": "add_board", "name": "Card", "project": "../CacheCard/Card.waffle", "revision": "A"}], "write")
            self.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}, "overrides": [
                {"check": c, "reason": "Test"} for c in self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]]})
        with self.server(rack, *write):
            self.command("variant_edit", {"op": "create", "name": "Lite"})
            self.edit([{"op": "add_board", "name": "Mod1", "project": "../CacheMod/CacheMod.waffle", "revision": "A"},
                       {"op": "add_board", "name": "Spare", "project": "../CacheCard/Card.waffle", "revision": "A"}], "write")

        server = Server(rack, allow_write=True, workspace_roots=[str(self.root)])
        self.addCleanup(server.close)
        reads, folders = [], []
        orig_read, orig_init = assembly.read_child, folder_files.FolderFiles.__init__

        def count_read(au, path, rows, release):
            reads.append(Path(path).name)
            return orig_read(au, path, rows, release)

        def count_folder(this, selected):
            folders.append(Path(selected).name)
            return orig_init(this, selected)

        assembly.read_child = count_read
        folder_files.FolderFiles.__init__ = count_folder
        try:
            out = server.automation.call("assembly_report", {"section": "findings"})
            self.assertTrue(out["complete"])
            self.assertEqual(sorted(reads), ["CacheMod.waffle", "Card.waffle", "Host.waffle"])
            reads.clear()
            folders.clear()

            # Repeat assembly_report reuses cached decoded children (0 child reads, 0 FolderFiles).
            out2 = server.automation.call("assembly_report", {"section": "tree"})
            self.assertTrue(out2["complete"])
            self.assertEqual((reads, folders), ([], []))

            # Row-only edits (rename, add_part, origin-only place, choose installed, remove) read 0 children.
            server.automation.call("edit_assembly", {"edits": [
                {"op": "set", "id": "Spare", "name": "SpareRenamed"},
                {"op": "add_part", "name": "Label", "part": {"comment": "Label", "mpn": "L-1"}},
                {"op": "place", "id": "SpareRenamed", "pose": {"at": [10, 0, 0]}},
                {"op": "choose", "id": "SpareRenamed", "in": "Lite", "installed": False},
                {"op": "remove", "id": "Label"}], "mode": "write"})
            self.assertEqual((reads, folders), ([], []))

            # Post-edit assembly_report still hits the cache (0 child reads); partial placement adds an unassessed diagnostic.
            out3 = server.automation.call("assembly_report", {"section": "findings"})
            self.assertIn("position", [d["reason"] for d in out3.get("diagnostics", [])])
            self.assertEqual((reads, folders), ([], []))

            # Editing one child on disk (new revision B) re-reads ONLY that child, leaving the other 2 untouched.
            with self.server(card_copy, *write):
                self.command("new_revision", {"letter": "B"})
            out4 = server.automation.call("assembly_report", {"section": "findings"})
            self.assertIn("position", [d["reason"] for d in out4.get("diagnostics", [])])
            self.assertEqual(reads, ["Card.waffle"])
        finally:
            assembly.read_child = orig_read
            folder_files.FolderFiles.__init__ = orig_init

    def test_seat_with_variants_choose_same_name_assembly_override_and_stale_also_path(self):
        write = ("--allow-write", "--workspace-root", str(self.root))
        # 1. seat works on a product with variants, choose resolves same-name board/source unambiguously,
        #    and release_revision accepts check="assembly" in overrides when the product has a PCB of its own.
        hybrid = self.root / "Hybrid/Hybrid.waffle"
        write_design(hybrid, model("Hybrid", [spring(1, "SIG")], [SPRING]))
        with self.server(hybrid, *write):
            self.command("variant_edit", {"op": "create", "name": "Lite"})
            self.edit([{"op": "add_board", "name": "Host", "project": HOST, "revision": "A", "variant": None},
                       {"op": "add_board", "name": "Card", "project": CARD, "revision": "A"},
                       {"op": "connect", "name": "Direct", "from": ["Host", "Bay 1"], "to": ["Card", "Edge"]},
                       {"op": "place", "id": "Host", "pose": {}},
                       {"op": "seat", "id": "Card", "connection": "Direct", "height": 2},
                       {"op": "choose", "id": "Host", "in": "Lite", "variant": "No ID"}], "write")
            self.assertEqual(self.report(variant="Lite", section="instances")["items"][1]["variant_name"], "No ID")
            self.command("release_revision", {"letter": "A", "overrides": [{"check": "assembly", "reason": "Board-only release."}]})
            self.assertEqual([r["letter"] for r in read_design(hybrid)["revisions"]], ["A"])

        # 2. before_release and release_assembly(dry_run=True) succeed via `also` alternate path when first module's path is stale.
        old_card = self.root / "OldCard"
        shutil.copytree(self.root / "Card", old_card)
        mod_a, mod_b, top = self.root / "ModAlsoA/ModAlsoA.waffle", self.root / "ModAlsoB/ModAlsoB.waffle", self.root / "TopAlso/TopAlso.waffle"
        for p in (mod_a, mod_b, top):
            write_design(p, model(p.stem, []))
        with self.server(mod_a, *write):
            self.edit([{"op": "add_board", "name": "Card", "project": "../OldCard/Card.waffle", "revision": "A"}], "write")
            blocked = self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]
            self.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}, "overrides": [{"check": c, "reason": "Test"} for c in blocked]})
        with self.server(mod_b, *write):
            self.edit([{"op": "add_board", "name": "Card", "project": CARD, "revision": "A"}], "write")
            blocked = self.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]
            self.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}, "overrides": [{"check": c, "reason": "Test"} for c in blocked]})
        shutil.rmtree(old_card)
        with self.server(top, *write):
            self.edit([{"op": "add_board", "name": "A", "project": "../ModAlsoA/ModAlsoA.waffle", "revision": "A"},
                       {"op": "add_board", "name": "B", "project": "../ModAlsoB/ModAlsoB.waffle", "revision": "A"}], "write")
            self.assertTrue(self.report(section="findings")["complete"])
            br = self.report(section="before_release")
            self.assertEqual((br["complete"], br["ready"]), (True, True))
            dry = self.call("release_assembly", {"build": 1, "dry_run": True})
            self.assertEqual((dry["complete"], dry["ready"]), (True, True))

    def test_try_reads_grandchildren_set_path_with_connect_and_choose_variant_on_chosen_revision(self):
        sys.path.insert(0, str(SERVER.parent))
        from server import Server

        def run(path, fn, allow_write=True):
            srv = Server(path, allow_write=allow_write, workspace_roots=[str(self.root)])
            try:
                return fn(srv.automation)
            finally:
                srv.close()

        # 1. assembly_report(try=...) reads uncached grandchildren of an already-cached extra revision
        #    (both after an update_revision proposal and after editing a grandchild on disk).
        c1, c2 = self.root / "CardT1/CardT1.waffle", self.root / "CardT2/CardT2.waffle"
        for p, name in ((c1, "CardT1"), (c2, "CardT2")):
            write_design(p, model(name, [spring(1, "SIG")], [SPRING]))
            run(p, lambda au: (
                au.call("run_command", {"command": "publish_interface", "args": {"name": "Port", "contacts": [{"object": "X1", "pad": "1", "name": "P1"}]}, "mode": "write"}),
                au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}),
            ))
        mod_t, top_t = self.root / "ModT/ModT.waffle", self.root / "TopT/TopT.waffle"
        write_design(mod_t, model("ModT", []))
        write_design(top_t, model("TopT", []))

        def build_mod_t(au):
            au.call("edit_assembly", {"edits": [{"op": "add_board", "name": "Card1", "project": "../CardT1/CardT1.waffle", "revision": "A"}], "mode": "write"})
            bl = au.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]
            au.call("release_assembly", {"build": 1, "freeze": {"letter": "A"}, "overrides": [{"check": k, "reason": "Test"} for k in bl]})
            au.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"})
            au.call("edit_assembly", {"edits": [{"op": "add_board", "name": "Card2", "project": "../CardT2/CardT2.waffle", "revision": "A"}], "mode": "write"})
            bl = au.call("release_assembly", {"build": 1, "dry_run": True})["untrusted_design_text"]["blocking"]
            au.call("release_assembly", {"build": 1, "freeze": {"letter": "B"}, "overrides": [{"check": k, "reason": "Test"} for k in bl]})

        run(mod_t, build_mod_t)
        run(top_t, lambda au: au.call("edit_assembly", {"edits": [{"op": "add_board", "name": "ModT", "project": "../ModT/ModT.waffle", "board": None, "revision": "A"}], "mode": "write"}))

        def check_try_after_proposal(au):
            self.assertTrue(au.call("assembly_report", {})["complete"])
            au.call("edit_assembly", {"edits": [{"op": "update_revision", "id": "ModT", "revision": "B"}], "mode": "proposal"})
            res = au.call("assembly_report", {"try": {"id": "ModT", "revision": "B"}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))

        run(top_t, check_try_after_proposal, allow_write=False)

        def check_try_after_grandchild_edit(au):
            self.assertTrue(au.call("assembly_report", {"try": {"id": "ModT", "revision": "B"}})["complete"])
            run(c2, lambda au2: au2.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"}))
            res = au.call("assembly_report", {"try": {"id": "ModT", "revision": "B"}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))

        run(top_t, check_try_after_grandchild_edit, allow_write=False)

        # 2. edit_assembly combining set path with a tree-dependent edit (or another edit needing the child)
        #    re-reads the pruned child at the new path when it was already cached.
        shutil.copytree(self.root / "CardT1", self.root / "NewCardT1")
        (self.root / "NewCardT1/CardT1.waffle").rename(self.root / "NewCardT1/NewCardT1.waffle")
        top_path = self.root / "TopPath/TopPath.waffle"
        write_design(top_path, model("TopPath", []))

        def check_set_path_connect(au):
            au.call("edit_assembly", {"edits": [
                {"op": "add_board", "name": "H1", "project": "../CardT1/CardT1.waffle", "revision": "A"},
                {"op": "add_board", "name": "C1", "project": "../CardT2/CardT2.waffle", "revision": "A"}], "mode": "write"})
            self.assertTrue(au.call("assembly_report", {"section": "findings"})["complete"])
            out = au.call("edit_assembly", {"edits": [
                {"op": "set", "id": "CardT1", "path": "../NewCardT1/NewCardT1.waffle"},
                {"op": "connect", "name": "Link", "from": ["H1", "Port"], "to": ["C1", "Port"]}], "mode": "write"})
            self.assertEqual(out["rows"], 2)
            self.assertEqual(len(au.call("assembly_report", {"section": "connections"})["untrusted_design_text"]["items"]), 1)

        run(top_path, check_set_path_connect)

        # 3. edit_assembly choose validates variant against the variant's already-chosen revision (and loads that source when uncached).
        host_v, top_v = self.root / "HostV/HostV.waffle", self.root / "TopV/TopV.waffle"
        write_design(host_v, model("HostV", [spring(1, "SIG")], [SPRING]))
        write_design(top_v, model("TopV", []))
        run(host_v, lambda au: (
            au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}),
            au.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"}),
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "RevBOnly"}, "mode": "write"}),
            au.call("run_command", {"command": "release_revision", "args": {"letter": "B"}, "mode": "write"}),
        ))
        run(top_v, lambda au: (
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "Lite"}, "mode": "write"}),
            au.call("edit_assembly", {"edits": [
                {"op": "add_board", "name": "Host", "project": "../HostV/HostV.waffle", "revision": "A"},
                {"op": "choose", "id": "Host", "in": "Lite", "revision": "B"}], "mode": "write"}),
        ))

        def check_choose_variant(au):
            # Cold cache: sources() must load the choice source (Rev B) and EDITS.choose must validate against Rev B.
            au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "variant": "RevBOnly"}], "mode": "write"})
            items = au.call("assembly_report", {"section": "instances", "variant": "Lite"})["untrusted_design_text"]["items"]
            self.assertEqual((items[0]["letter"], items[0]["variant_name"]), ("B", "RevBOnly"))
            # Clearing revision in the same choose edit validates variant against Base Rev A (which lacks RevBOnly).
            with self.assertRaisesRegex(Exception, 'no variant "RevBOnly"'):
                au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "clear": ["revision"], "variant": "RevBOnly"}], "mode": "proposal"})
            au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "clear": ["revision"], "variant": None}], "mode": "proposal"})

        run(top_v, check_choose_variant)

    def test_choose_revision_and_variant_together_and_variant_grandchildren(self):
        sys.path.insert(0, str(SERVER.parent))
        from server import Server

        def run(path, fn, allow_write=True):
            srv = Server(path, allow_write=allow_write, workspace_roots=[str(self.root)])
            try:
                return fn(srv.automation)
            finally:
                srv.close()

        # 1. edit_assembly choose setting both revision and variant in one edit (named variant, base design, and working).
        host_v, top_v = self.root / "HostRV/HostRV.waffle", self.root / "TopRV/TopRV.waffle"
        write_design(host_v, model("HostRV", [spring(1, "SIG")], [SPRING]))
        write_design(top_v, model("TopRV", []))
        run(host_v, lambda au: (
            au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}),
            au.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"}),
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "RevBOnly"}, "mode": "write"}),
            au.call("run_command", {"command": "release_revision", "args": {"letter": "B"}, "mode": "write"}),
            au.call("run_command", {"command": "new_revision", "args": {"letter": "C"}, "mode": "write"}),
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "WorkOnly"}, "mode": "write"}),
        ))
        run(top_v, lambda au: (
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "Lite"}, "mode": "write"}),
            au.call("edit_assembly", {"edits": [{"op": "add_board", "name": "Host", "project": "../HostRV/HostRV.waffle", "revision": "A"}], "mode": "write"}),
        ))

        def check_choose_rev_and_var(au):
            # (a) Named product variant choosing both Rev B and RevBOnly in one edit.
            out = au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "revision": "B", "variant": "RevBOnly"}], "mode": "proposal"})
            self.assertGreaterEqual(out["rows"], 1)
            # (b) Base design (in: null) choosing both Rev B and RevBOnly in one edit.
            out_base = au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": None, "revision": "B", "variant": "RevBOnly"}], "mode": "proposal"})
            self.assertGreaterEqual(out_base["rows"], 1)
            # (c) Named product variant choosing both working and WorkOnly in one edit.
            out_work = au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "revision": "working", "variant": "WorkOnly"}], "mode": "proposal"})
            self.assertGreaterEqual(out_work["rows"], 1)
            # (d) Still rejects a variant that does not exist in the target revision.
            with self.assertRaisesRegex(Exception, 'no variant "WorkOnly"'):
                au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "revision": "B", "variant": "WorkOnly"}], "mode": "proposal"})
            # (e) Writing the combined edit persists both revision and variant.
            au.call("edit_assembly", {"edits": [{"op": "choose", "id": "Host", "in": "Lite", "revision": "B", "variant": "RevBOnly"}], "mode": "write"})
            item, = au.call("assembly_report", {"section": "instances", "variant": "Lite"})["untrusted_design_text"]["items"]
            self.assertEqual((item["letter"], item["variant_name"]), ("B", "RevBOnly"))

        run(top_v, check_choose_rev_and_var)

        # 2. assembly_report(try={id, variant}) and edit_assembly set/choose variant + connect
        #    read grandchildren used only by the target sub-product variant (including variant: null).
        card_b = self.root / "CardB/CardB.waffle"
        write_design(card_b, model("CardB", [spring(1, "SIG")], [SPRING]))
        run(card_b, lambda au: (
            au.call("run_command", {"command": "publish_interface", "args": {"name": "Port", "contacts": [{"object": "X1", "pad": "1", "name": "P1"}]}, "mode": "write"}),
            au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}),
            au.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"}),
            au.call("run_command", {"command": "release_revision", "args": {"letter": "B"}, "mode": "write"}),
        ))
        mod_b = self.root / "ModB/ModB.waffle"
        write_design(mod_b, model("ModB", []))

        def build_mod_b(au):
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "Alt"}, "mode": "write"})
            au.call("edit_assembly", {"edits": [
                {"op": "add_board", "name": "Card", "project": "../CardB/CardB.waffle", "revision": "A"},
                {"op": "choose", "id": "Card", "in": "Alt", "revision": "B"},
                {"op": "publish", "name": "Link", "on": ["Card", "Port"]}], "mode": "write"})
            bl = au.call("release_assembly", {"build": [{"variant": None, "quantity": 1}, {"variant": "Alt", "quantity": 1}], "dry_run": True})["untrusted_design_text"]["blocking"]
            au.call("release_assembly", {"build": [{"variant": None, "quantity": 1}, {"variant": "Alt", "quantity": 1}], "freeze": {"letter": "A"},
                                         "overrides": [{"check": k, "reason": "Test"} for k in bl]})

        run(mod_b, build_mod_b)

        top_b, top_alt = self.root / "TopB/TopB.waffle", self.root / "TopAlt/TopAlt.waffle"
        write_design(top_b, model("TopB", []))
        write_design(top_alt, model("TopAlt", []))
        run(top_b, lambda au: (
            au.call("run_command", {"command": "variant_edit", "args": {"op": "create", "name": "UseAlt"}, "mode": "write"}),
            au.call("edit_assembly", {"edits": [
                {"op": "add_board", "name": "Mod", "project": "../ModB/ModB.waffle", "board": None, "revision": "A", "variant": None},
                {"op": "add_board", "name": "Peer", "project": "../CardB/CardB.waffle", "revision": "A"}], "mode": "write"}),
        ))
        run(top_alt, lambda au: au.call("edit_assembly", {"edits": [
            {"op": "add_board", "name": "Mod", "project": "../ModB/ModB.waffle", "board": None, "revision": "A", "variant": "Alt"},
            {"op": "add_board", "name": "Peer", "project": "../CardB/CardB.waffle", "revision": "B"}], "mode": "write"}))

        # (a) assembly_report(try={id: "Mod", variant: "Alt"}) on cold cache and warm cache.
        def check_try_alt_cold(au):
            res = au.call("assembly_report", {"try": {"id": "Mod", "variant": "Alt"}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))

        run(top_b, check_try_alt_cold, allow_write=False)

        def check_try_alt(au):
            self.assertTrue(au.call("assembly_report", {})["complete"])
            res = au.call("assembly_report", {"try": {"id": "Mod", "variant": "Alt"}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))

        run(top_b, check_try_alt, allow_write=False)

        # (b) edit_assembly set variant + connect (cold cache, then warm cache with set/choose variant + connect).
        def check_set_and_choose_connect(au):
            out = au.call("edit_assembly", {"edits": [
                {"op": "set", "id": "Mod", "variant": "Alt"},
                {"op": "connect", "name": "Join", "from": ["Mod", "Link"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertEqual(out["rows"], 2)

        run(top_b, check_set_and_choose_connect, allow_write=False)

        def check_warm_set_and_choose_connect(au):
            self.assertTrue(au.call("assembly_report", {})["complete"])
            out = au.call("edit_assembly", {"edits": [
                {"op": "set", "id": "Mod", "variant": "Alt"},
                {"op": "connect", "name": "Join", "from": ["Mod", "Link"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertEqual(out["rows"], 2)
            out_choose = au.call("edit_assembly", {"edits": [
                {"op": "choose", "id": "Mod", "in": None, "variant": "Alt"},
                {"op": "connect", "name": "Join", "from": ["Mod", "Link"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertGreaterEqual(out_choose["rows"], 2)

        run(top_b, check_warm_set_and_choose_connect, allow_write=False)

        # (c) Symmetrically, TopAlt warmed in variant "Alt" (CardB Rev B) trying variant: None (CardB Rev A)
        #     and setting variant: None + connect.
        def check_try_base(au):
            self.assertTrue(au.call("assembly_report", {})["complete"])
            res = au.call("assembly_report", {"try": {"id": "Mod", "variant": None}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))
            out = au.call("edit_assembly", {"edits": [
                {"op": "set", "id": "Mod", "variant": None},
                {"op": "connect", "name": "Join", "from": ["Mod", "Link"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertEqual(out["rows"], 2)

        run(top_alt, check_try_base, allow_write=False)

    def test_warm_cache_hybrid_working_try_and_connect(self):
        sys.path.insert(0, str(SERVER.parent))
        from server import Server

        def run(path, fn, allow_write=True):
            srv = Server(path, allow_write=allow_write, workspace_roots=[str(self.root)])
            try:
                return fn(srv.automation)
            finally:
                srv.close()

        sub_h = self.root / "SubH/SubH.waffle"
        peer_h = self.root / "PeerH/PeerH.waffle"
        hybrid_h = self.root / "HybridH/HybridH.waffle"
        top_h = self.root / "TopH/TopH.waffle"
        write_design(sub_h, model("SubH", [spring(1, "SIG")], [SPRING]))
        write_design(peer_h, model("PeerH", [spring(1, "SIG")], [SPRING]))
        write_design(hybrid_h, model("HybridH", [spring(1, "SIG")], [SPRING]))
        write_design(top_h, model("TopH", []))
        run(sub_h, lambda au: au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}))
        run(peer_h, lambda au: (
            au.call("run_command", {"command": "publish_interface", "args": {"name": "Port", "contacts": [{"object": "X1", "pad": "1", "name": "P1"}]}, "mode": "write"}),
            au.call("run_command", {"command": "release_revision", "args": {"letter": "A"}, "mode": "write"}),
        ))

        def build_hybrid(au):
            au.call("run_command", {"command": "publish_interface", "args": {"name": "Edge", "contacts": [{"object": "X1", "pad": "1", "name": "P1"}]}, "mode": "write"})
            au.call("edit_assembly", {"edits": [{"op": "add_board", "name": "Sub", "project": "../SubH/SubH.waffle", "revision": "A"}], "mode": "write"})
            au.call("run_command", {"command": "release_revision", "args": {"letter": "A", "overrides": [{"check": "assembly", "reason": "Test"}]}, "mode": "write"})
            au.call("run_command", {"command": "new_revision", "args": {"letter": "B"}, "mode": "write"})

        run(hybrid_h, build_hybrid)
        run(top_h, lambda au: au.call("edit_assembly", {"edits": [
            {"op": "add_board", "name": "Hyb", "project": "../HybridH/HybridH.waffle", "board": "HybridH board", "revision": "A"},
            {"op": "add_board", "name": "Peer", "project": "../PeerH/PeerH.waffle", "revision": "A"}], "mode": "write"}))

        def check_warm_hybrid(au):
            self.assertTrue(au.call("assembly_report", {})["complete"])
            res = au.call("assembly_report", {"try": {"id": "Hyb", "revision": "working"}})
            self.assertTrue(res["complete"])
            self.assertFalse(any(f["kind"] == "child-unavailable" for f in res["untrusted_design_text"]["findings"]["new"]))
            out_upd = au.call("edit_assembly", {"edits": [
                {"op": "update_revision", "id": "HybridH", "revision": "working"},
                {"op": "connect", "name": "Join", "from": ["Hyb", "Edge"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertEqual(out_upd["rows"], 2)
            out_choose = au.call("edit_assembly", {"edits": [
                {"op": "choose", "id": "Hyb", "in": None, "revision": "working"},
                {"op": "connect", "name": "Join", "from": ["Hyb", "Edge"], "to": ["Peer", "Port"]}], "mode": "proposal"})
            self.assertGreaterEqual(out_choose["rows"], 2)

        run(top_h, check_warm_hybrid, allow_write=False)

    def test_check_waive_parity_and_erc_note(self):
        # Test 8: unified check/waive/waivers on assemblies, parity with assembly_report(findings),
        # 0-pose vs partial-pose, and run_erc/run_drc note gating on assembly.* rows only.
        # 1. A child board has interface.* rows and NO assembly.* rows: check/run_erc/run_drc are unchanged.
        with self.server(self.root / "Host/Host.waffle"):
            chk_child = self.call("check", {})
            self.assertNotIn("assembly", chk_child.get("domains", []))
            self.assertNotIn("note", self.call("run_erc", {}))
            self.assertNotIn("note", self.call("run_drc", {}))
        # 2. A product with assembly.* rows: 0-pose passes check with not_checked; run_erc/run_drc carry the note.
        with self.product("--allow-write"):
            chk0 = self.call("check", {})
            self.assertTrue(chk0["passed"])
            self.assertEqual(chk0.get("not_checked"), ["placement and clearance"])
            self.assertEqual(self.call("run_erc", {}).get("note"), "Connections between boards are checked by check.")
            self.assertEqual(self.call("run_drc", {}).get("note"), "Connections between boards are checked by check.")
            # Introduce a waivable finding (contact-open) and check parity between check and assembly_report(findings).
            self.edit([{"op": "set", "id": "Host", "variant": "No ID"}], "write")
            chk1 = self.call("check", {"domains": ["assembly"]})
            rep1 = self.report(section="findings")
            self.assertFalse(chk1["passed"])
            self.assertEqual([f["key"] for f in chk1["items"]], [f["key"] for f in rep1["items"]])
            self.assertEqual(chk1["counts"]["error"], rep1["blocking"])
            f0 = chk1["items"][0]
            self.assertEqual(f0["check"], "assembly.contact-open")
            self.assertTrue(f0.get("paths"), "paths emitted alongside objects")
            # Waive requires a note for assembly.* findings.
            self.assertIn("reason", self.call("waive", {"violation_key": f0["key"], "mode": "write"}, error=True).lower())
            w_out = self.call("waive", {"violation_key": f0["key"], "note": "No ID card in bay 1", "mode": "write"})
            self.assertTrue(w_out["waived"])
            # Both check and assembly_report(findings) now pass and hide the waived finding.
            chk2 = self.call("check", {"domains": ["assembly"]})
            rep2 = self.report(section="findings")
            self.assertTrue(chk2["passed"])
            self.assertEqual(chk2["items"], [])
            self.assertEqual(rep2["items"], [])
            # waivers lists places on the assembly waiver.
            wl = self.call("waivers", {})
            self.assertEqual(len(wl["items"]), 1)
            self.assertTrue(wl["items"][0].get("places"))
            # Partial placement adds unassessed diagnostics in both check and assembly_report(findings).
            self.edit([{"op": "place", "id": "Host", "pose": {}}], "write")
            chk3 = self.call("check", {"domains": ["assembly"]})
            self.assertTrue(any(d.get("code") == "unassessed" for d in chk3.get("diagnostics", [])))
            # Final findings (child-unreleased) cannot be waived, while still passing check (hint) and blocking release.
            self.edit([{"op": "place", "id": "Host", "pose": None}, {"op": "update_revision", "id": "Card", "revision": "working"}], "write")
            chk4 = self.call("check", {"domains": ["assembly"]})
            unrel = [f for f in chk4["items"] if f["check"] == "assembly.child-unreleased"]
            self.assertEqual(len(unrel), 1)
            self.assertEqual(unrel[0]["severity"], "hint")
            self.assertTrue(chk4["passed"], "child-unreleased is a hint so design check passes")
            self.assertIn("cannot be waived", self.call("waive", {"violation_key": unrel[0]["key"], "note": "try", "mode": "write"}, error=True).lower())
            # Variant-scoped check, waive, and waivers match assembly_report(section="findings", variant=...).
            self.edit([{"op": "set", "id": "Host", "variant": None}, {"op": "update_revision", "id": "Card", "revision": "A"}], "write")
            self.command("variant_edit", {"op": "create", "name": "Lite"})
            self.edit([{"op": "choose", "id": "Host", "in": "Lite", "variant": "No ID"}], "write")
            chk_v = self.call("check", {"domains": ["assembly"], "variant": "Lite"})
            rep_v = self.report(section="findings", variant="Lite")
            self.assertEqual([f["key"] for f in chk_v["items"]], [f["key"] for f in rep_v["items"]])
            self.assertEqual(chk_v.get("variant"), "Lite")
            self.assertTrue(chk_v["passed"], "existing waiver for the same contact-open holds in Lite too")
            wl_v = self.call("waivers", {"variant": "Lite"})
            self.assertEqual(wl_v["items"][0]["state"], "holds")
        # 3. --read-only mode accepts waivers(action="list"|"stale", variant=...) matching check(variant=...).
        with self.server(self.path, "--read-only", "--workspace-root", str(self.root)):
            wl_ro = self.call("waivers", {"action": "list", "variant": "Lite"})
            self.assertEqual(len(wl_ro["items"]), 1)
            self.assertEqual(wl_ro["items"][0]["state"], "holds")
            st_ro = self.call("waivers", {"action": "stale", "variant": "Lite"})
            self.assertEqual(st_ro["items"], [])
        # 4. Boardless Format-2 product folder (documents: []) with assembly.* rows loads and runs check + assembly_report in MCP.
        boardless_dir = self.root / "Boardless"
        boardless_path = boardless_dir / "Boardless.waffle"
        base_data = read_design(self.path)
        boardless_model = {k: v for k, v in base_data.items() if k != "revisions" and not k.startswith("boardRevision.")}
        boardless_model["name"] = "Boardless"
        boardless_model["documents"] = []
        boardless_model["library"] = []
        write_design(boardless_path, boardless_model)
        with self.server(boardless_path, "--read-only", "--workspace-root", str(self.root)):
            chk_bl = self.call("check", {"domains": ["assembly"]})
            self.assertTrue(chk_bl["passed"])
            rep_bl = self.call("assembly_report", {"section": "findings"})
            self.assertTrue(rep_bl["complete"])

    def test_generic_w2_w5_w6_w8_w9_edits_and_findings(self):
        # Live MCP coverage for W2 (joint statements + publish_interface connector), W5 (supply bought/none + partIsBoard),
        # W6 (empty slots in base and variants), W8 (placed loose parts with on/pose/thickness/size/body), and
        # W9 (table cables with 1-based end keys + harness length + check/waive parity).
        with self.server(self.root / "Host/Host.waffle", "--allow-write"):
            self.command("new_revision", {"letter": "B"})
            pub = self.command("publish_interface", {"name": "MagnetRef", "contacts": [],
                                                     "connector": {"object": "X1", "kind": "joint",
                                                                   "opens": {"at": [0, 0, 2], "dir": [0, 0, 1]}, "at": 0, "play": {}}})
            self.assertTrue(pub.get("written") or pub.get("ok"), pub)
            saved_if = [v for k, v in read_design(self.root / "Host/Host.waffle").items() if k.startswith("interface.") and v.get("name") == "MagnetRef"]
            self.assertEqual(len(saved_if), 1)
            self.assertEqual(saved_if[0]["connectors"][0]["kind"], "joint")
            self.command("release_revision", {"letter": "B", "overrides": [{"check": "drc", "reason": "Bench fixture"}]})
        with self.product("--allow-write"):
            # W5: mark Card source as bought with MPN -> listed in Parts to buy, omitted from PCB orders!
            self.edit([{"op": "set", "id": "Card", "supply": "bought", "bought": {"comment": "Bought Card", "mpn": "CARD-B1", "manufacturer": "Acme"}}], "write")
            qty = self.report(section="quantities", build=2)
            self.assertEqual([b["name"] for b in qty["boards"]], ["Host"])
            self.assertTrue(any(p["mpn"] == "CARD-B1" and p["quantity"] == 4 for p in qty["items"]))
            # W2: record a joint statement on Host Bay 1 and mark partIsBoard on a direct connection!
            self.edit([{"op": "set_connector", "connector": ["Host", "Bay 1"], "kind": "joint",
                        "opens": {"at": [0, 0, 0], "dir": [0, 0, 1]}, "at": 2, "play": {"nearer": 0.2, "farther": 0.2, "beside": 0.2, "bend": 2}}], "write")
            # W6: create a variant that leaves Right empty on Host Bay 2 without false contact-open errors!
            self.command("variant_edit", {"op": "create", "name": "Single"})
            self.edit([{"op": "choose", "id": "Right", "in": "Single", "installed": False},
                       {"op": "choose", "id": "Bay 2", "in": "Single", "installed": False},
                       {"op": "choose", "id": "Host", "in": "Single", "empty": ["Bay 2"]}], "write")
            chk_single = self.call("check", {"domains": ["assembly"], "variant": "Single"})
            self.assertTrue(chk_single["passed"], chk_single)
            # W8: add a placed loose part (busbar with box body) and check clearance + quantities!
            self.edit([{"op": "place", "id": "Host", "pose": {"at": [0, 0, 0]}},
                       {"op": "place", "id": "Left", "pose": {"at": [80, 0, 0]}},
                       {"op": "place", "id": "Right", "pose": {"at": [140, 0, 0]}},
                       {"op": "add_part", "name": "Busbar", "part": {"comment": "Copper bar", "mpn": "BAR-1"},
                        "pose": {"at": [20, -10, 1]}, "body": {"shape": "box", "size": [10, 4, 3]}}], "write")
            clr = self.report(section="clearance")
            self.assertTrue(any(f["check"] == "assembly.boards-collide" and "Busbar" in f["text"] for f in clr["items"]), clr["items"])
            self.assertTrue(any(p["name"] == "Busbar" for p in clr.get("parts", [])))
            # Move Busbar clear and add W9 harness.length (too short -> cable-length Error, waivable via waive!).
            self.edit([{"op": "set", "id": "Busbar", "pose": {"at": [20, -10, 20]}},
                       {"op": "connect", "id": "Bay 1", "from": ["Host", "Bay 1"], "to": ["Left", "Edge"],
                        "harness": {"name": "ShortLead", "length": 40, "parts": []}}], "write")
            chk_len = self.call("check", {"domains": ["assembly"]})
            short_f = [f for f in chk_len["items"] if f["check"] == "assembly.cable-length"]
            self.assertEqual(len(short_f), 1, chk_len["items"])
            self.assertEqual(short_f[0]["severity"], "error")
            w_len = self.call("waive", {"violation_key": short_f[0]["key"], "note": "Short test lead", "mode": "write"})
            self.assertTrue(w_len["waived"])
            # W9: install a ready-made table cable using 1-based end keys ("1", "2")!
            self.edit([{"op": "remove", "id": "Bay 1"},
                       {"op": "connect_cable", "name": "TabLead",
                        "cable": {"name": "Adapter", "kind": "table", "supply": "ready",
                                  "ends": [{"along": 0}, {"along": 120}],
                                  "wires": [{"1": "P1", "2": "P1"}, {"1": "P2", "2": "P2"}, {"1": "P3", "2": "P3"}]},
                        "plugs": [{"on": ["Host", "Bay 1"]}, {"on": ["Left", "Edge"]}]}], "write")
            cabs = self.report(section="cables")["items"]
            self.assertEqual(len(cabs), 1)
            self.assertEqual((cabs[0]["cable"]["kind"], cabs[0]["cable"]["wires"], cabs[0]["judged"]["state"]), ("table", 3, "right"))
            # Product-side publish with contacts:[] + set_connector with part (contact-less interface) works in live MCP!
            pub_empty = self.edit([
                {"op": "publish", "id": "Host", "name": "NoContactFace", "contacts": []},
                {"op": "set_connector", "connector": ["Host", "NoContactFace"], "kind": "joint", "part": "X1",
                 "opens": {"at": [0, 0, 2], "dir": [0, 0, 1]}, "at": 0, "play": {}}], "write")
            self.assertGreaterEqual(pub_empty["rows"], 1)
            ifaces = self.report(section="interfaces")["items"]
            self.assertTrue(any(f["name"] == "NoContactFace" and f["kept_in"] == "product" and f["contacts"] == [] for f in ifaces), ifaces)

    def test_export_assembly_step(self):
        # Finding 10 (+ Findings 2 & 11): standalone whole-product STEP export via MCP export_assembly_step
        # without --allow-write or full release_assembly, preserving Format-2 external 3D STEP models and child enclosures.
        def step_bbox(step_path):
            code = """const fs = require("node:fs");
            const {appFile} = require("./tests/support/app-source-paths.cjs");
            require(appFile("step-import.js"));
            const res = globalThis.WaffleSTEPImport.tessellate(fs.readFileSync(process.argv[1], "utf8"));
            if (res.error) throw Error(res.error);
            process.stdout.write(JSON.stringify(res.bbox));"""
            out = subprocess.run(["node", "-e", code, str(step_path)], cwd=str(Path(__file__).resolve().parents[2]), capture_output=True, text=True, check=True)
            return json.loads(out.stdout)

        tall_step = self.plate(4, 14)
        enc_step = self.plate(12, 12)
        # Make a fresh child project with a Format-2 external stored 14 mm STEP model AND a Format-2 imported enclosure at z=+20 mm.
        ext_path = self.root / "ExtBox/ExtBox.waffle"
        ext_def = dict(SPRING, id="tall", name="Tall", footprint=dict(SPRING["footprint"], model3d={"file": "tall.step", "stepText": tall_step, "offset": [0, 0, 0], "rotation": [-90, 0, 0]}))
        ext_doc = model("ExtBox", [{"id": "u1", "kind": "part", "def": "tall", "ref": "U1", "x": 10, "y": 10, "angle": 0, "value": "Tall", "pinNets": {"1": "SIG"}}], [ext_def])
        ext_doc["documents"][0]["mcad"] = {"enclosure": {"name": "ExtLid", "digest": enclosure_digest(enc_step), "offset": [0, 0, 20], "rz": 0}}
        write_design(ext_path, ext_doc)
        keep_enclosure(ext_path, "extbox-pcb", enc_step, enclosure_digest(enc_step))

        # 1. Unplaced product returns written: False cleanly.
        with self.product():
            empty_res = self.call("export_assembly_step", {})
            self.assertFalse(empty_res["written"])
            self.assertEqual(empty_res["stats"]["placedBoards"], 0)
            self.assertIn("position", empty_res["notes"][0].lower())
            # Unknown variant refuses actionably naming variant.
            self.assertIn("variant", self.call("export_assembly_step", {"variant": "NoSuchVar"}, error=True))

        # 2. Place boards (including ExtBox with external model + enclosure) and create a variant US.
        with self.product("--allow-write"):
            self.edit([
                {"op": "add_board", "name": "Ext", "project": "../ExtBox/ExtBox.waffle", "revision": "working"},
                {"op": "place", "id": "Host", "pose": {"at": [0, 0, 0]}},
                {"op": "place", "id": "Ext", "pose": {"at": [60, 0, 0]}}
            ], "write")
            self.command("variant_edit", {"op": "create", "name": "US"})

        # 3. Export standalone whole-product STEP WITHOUT --allow-write!
        with self.product():
            res = self.call("export_assembly_step", {})
            self.assertTrue(res["written"])
            self.assertEqual(res["name"], "Instrument.step")
            self.assertEqual(res["stats"]["placedBoards"], 2)
            self.assertFalse(any("not read from the project" in n for n in res["notes"]), res["notes"])
            step_path = Path(res["path"])
            self.assertTrue(step_path.is_file())
            bbox = step_bbox(step_path)
            self.assertGreater(bbox[3], 95, "placed Ext board at x=60 mm appears in STEP")
            self.assertGreater(bbox[5], 21.0, "attached Format-2 enclosure at z=+20 mm appears in STEP: %r" % (bbox,))

            # Export without enclosures still reaches > 14.5 mm from the 14 mm Format-2 external STEP model (not dropped to a ~3 mm box!).
            res_no_enc = self.call("export_assembly_step", {"enclosures": False, "variant": "US"})
            self.assertTrue(res_no_enc["written"])
            self.assertEqual(res_no_enc["name"], "Instrument (US).step")
            self.assertEqual(res_no_enc["variant"], "US")
            us_path = Path(res_no_enc["path"])
            self.assertIn("FILE_NAME('Instrument (US).step'", us_path.read_text(encoding="utf-8"))
            us_bbox = step_bbox(us_path)
            self.assertGreater(us_bbox[5], 14.5, "Format-2 external 14 mm STEP model included (not fallback box): %r" % (us_bbox,))

    def test_read_child_missing_member_restore_and_release_journal(self):
        # Missing working member on pinned child must not permanently poison per-session cache once restored.
        host_dir = self.root / "Host"
        pcb_file = next(host_dir.glob("*.wpcb"))
        backup = host_dir / (pcb_file.name + ".bak")
        with self.product():
            pcb_file.rename(backup)
            try:
                rep_missing = self.report(section="before_release")
                self.assertTrue(rep_missing["changed_after"], "missing working member reports uncompared/changed_after")
            finally:
                backup.rename(pcb_file)
            rep_restored = self.report(section="before_release")
            self.assertEqual(rep_restored["changed_after"], [], "restoring working member clears cached uncompared state immediately")

        # Pending save journal in the product folder must be recovered by release_assembly(dry_run=False)
        # (regression for sync(write=...) in mcp/automation.py; dry_run=True must leave the journal untouched).
        before = self.path.read_bytes()
        head = json.loads(before.splitlines()[0])
        desired = before.replace(b'"name":"Instrument"', b'"name":"Instrument Recovered"', 1)
        self.assertNotEqual(desired, before)
        expected = hashlib.sha256(before).hexdigest()
        digest = hashlib.sha256(desired).hexdigest()
        transaction = str(uuid.uuid4())
        payload = json.dumps({"projectId": head["id"], "transaction": transaction, "plan": [
            {"path": self.path.name, "expected": expected, "desired": {"sha256": digest, "length": len(desired)}}
        ]}, sort_keys=True, separators=(",", ":")).encode() + b"\n"
        journal = self.path.parent / ".waffle" / "journal"
        stage = journal / transaction
        journal.mkdir(mode=0o700, parents=True, exist_ok=True)
        stage.mkdir(mode=0o700, exist_ok=True)
        (journal / "lock").touch(mode=0o600)
        active = journal / "active"
        envelope = b"WAFFLE-TXN 1\n" + hashlib.sha256(payload).hexdigest().encode() + b"\n" + payload
        for path, data in ((stage / digest, desired), (active, envelope)):
            path.touch(mode=0o600)
            path.write_bytes(data)

        with self.product():
            err = self.call("release_assembly", {"build": 1, "dry_run": True}, error=True)
            self.assertTrue(active.exists(), "dry_run must not touch or recover a pending journal")
            self.assertRegex(err.lower(), r"recover|unfinished|pending|save")

        with self.product("--allow-write"):
            rel = self.call("release_assembly", {"build": 1, "dry_run": False})
            self.assertTrue(rel["written"])
            self.assertTrue(rel["recorded"])
            self.assertFalse(active.exists(), "release_assembly(dry_run=False) must recover the pending journal")
            self.assertIn(b'"name":"Instrument Recovered"', self.path.read_bytes())

    def test_command_line(self):
        def run(tool, args, path=self.path):
            return subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(path), "--workspace-root", str(self.root), "--cli", tool, "--args", json.dumps(args)],
                                  capture_output=True, text=True, timeout=60)
        out = run("assembly_report", {"section": "findings"})
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual((json.loads(out.stdout)["complete"], json.loads(out.stdout)["blocking"]), (True, 0))
        self.assertNotEqual(run("assembly_report", {"uses": "Rear"}).returncode, 0)
        # The first edit of a product that has a board with a pour, which loads what follows an edit of one.
        own = self.root / "Own/Own.waffle"
        write_design(own, model("Own", [{"id": "gnd", "kind": "polygon", "layer": "Top", "net": "GND", "points": [[1, 1], [39, 1], [39, 19], [1, 19]]}]))
        first = {"edits": [BUILD[0]], "mode": "proposal"}
        added = run("edit_assembly", first, own)
        self.assertEqual(added.returncode, 0, added.stdout + added.stderr)
        with self.server(own, "--workspace-root", str(self.root)):
            self.assertIn("proposal_file", self.call("edit_assembly", first))


if __name__ == "__main__":
    unittest.main()
