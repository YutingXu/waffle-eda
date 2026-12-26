#!/usr/bin/env python3
"""Independent format 2.0 framing proof. Uses only the standard library and disk fixtures."""

import gzip
import hashlib
import tempfile
import io
import json
import re
import stat
import struct
import unittest
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).parents[1] / "fixtures" / "format-2"
KINDS = {".waffle": "project", ".wpcb": "pcb", ".wsch": "schematic",
         ".wlib": "library", ".wdraw": "drawing", ".wpanel": "panel", ".wblock": "block"}
VERSION = re.compile(r"(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})")


def indexed(pairs):
    record = {}
    for key, value in pairs:
        if key in record:
            raise ValueError("duplicate key")
        record[key] = value
    return record


def invalid_number(token):
    raise ValueError("invalid JSON number " + token)


def row(line):
    if not line.endswith(b"\n") or line.startswith(b"\xef\xbb\xbf"):
        raise ValueError("native UTF-8 line framing")
    value = json.loads(line.decode("utf-8"), object_pairs_hook=indexed,
                       parse_float=Decimal, parse_constant=invalid_number)
    if not isinstance(value, dict) or not all(isinstance(value.get(k), str) and value[k]
                                               for k in ("id", "kind")):
        raise ValueError("missing identity")
    value["id"].encode("utf-8")
    value["kind"].encode("utf-8")
    return value


def version(value):
    match = VERSION.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise ValueError("invalid format version")
    return tuple(map(int, match.groups()))


def read(stream, kind):
    header_line = stream.readline(65_536)
    header = row(header_line)
    current = version(header.get("formatVersion"))
    subset = version(header["compatibleWith"]) if "compatibleWith" in header else None
    if current[0] < 2 or (current[0] > 2 and subset != (2, 0)):
        raise ValueError("unsupported format " + header["formatVersion"])
    if header["kind"] != kind:
        raise ValueError("suffix disagrees with owner kind")
    tokens = header.get("requires", [])
    if (not isinstance(tokens, list) or any(not isinstance(t, str) or not t for t in tokens)
            or len(set(tokens)) != len(tokens)):
        raise ValueError("invalid capabilities")
    minimums = header.get("readerRequires", {})
    if not isinstance(minimums, dict) or minimums.keys() - set(tokens):
        raise ValueError("invalid required reader versions")
    for minimum in minimums.values():
        version(minimum)
    if "continuation-parts-v1" in tokens:
        raise ValueError("unsupported continuation-parts-v1 in format " + header["formatVersion"])
    diagnostics = {token: minimums.get(token, header["formatVersion"]) for token in tokens}
    records = {}
    previous = b""
    for line in stream:
        decoded = row(line)
        identity = decoded["id"].encode("utf-8")
        if identity <= previous or decoded["id"] == header["id"]:
            raise ValueError("record order or repeated identity")
        previous = identity
        if decoded["kind"] == "netlabel":
            at = decoded.get("at")
            if not isinstance(at, list) or len(at) != 2 or any(type(n) is not int or
                    abs(n) > 9_007_199_254_740_991 for n in at):
                raise ValueError("net label requires integer nanometres")
        records[decoded["id"]] = (decoded, line)
    return header, header_line, records, diagnostics


def read_file(path):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("expected a regular native owner")
    with path.open("rb") as stream:
        return read(stream, KINDS[path.suffix])


class IndependentReader(unittest.TestCase):
    def test_durable_preset_members_and_rule_ids(self):
        folder = ROOT / "durable-preset"
        project, _, records, issues = read_file(folder / "Durable Preset.waffle")
        self.assertFalse(issues)
        self.assertEqual(project["formatVersion"], "2.0")
        board, _, _, issues = read_file(folder / "Board.wpcb")
        self.assertFalse(issues)
        self.assertEqual(board["formatVersion"], "2.0")
        self.assertEqual(records[board["id"]][0]["path"], "Board.wpcb")
        rules = [record for record, _ in records.values() if record["kind"] == "rule"]
        preset = [record for record in rules if "presetKey" in record["value"]]
        self.assertEqual(len(preset), 10)
        self.assertLess(len(preset), len(rules), "ordinary rules leave the preset key out")
        self.assertEqual(len({record["value"]["presetKey"] for record in preset}), len(preset))
        for record in preset:
            self.assertRegex(record["id"], r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            self.assertEqual(record["id"], record["value"]["id"])
            self.assertTrue(record["value"]["presetKey"].startswith("fp-jlcpcb-2l-"))

    def check_members(self, folder, manifest):
        """A project's manifest and members, read and checked as Open reads them; returns the member headers by kind."""
        header, _, refs, issues = read_file(folder / manifest)
        self.assertFalse(issues)
        found = {}
        for ref, _ in refs.values():
            if ref["kind"] not in ("document", "library", "layoutBlock"):
                continue
            path = Path(ref["path"])
            self.assertFalse(path.is_absolute() or ".." in path.parts)
            member, _, records, diagnostics = read_file(folder / path)
            self.assertEqual(member["id"], ref["id"])
            root_major, root_minor = version(header["formatVersion"])
            major, minor = version(member["formatVersion"])
            self.assertEqual(major, root_major)
            self.assertLessEqual(minor, root_minor)
            self.assertFalse(diagnostics)
            found.setdefault(member["kind"], []).append((member, records))
        return header, refs, found

    def test_workshop_members(self):
        _, _, found = self.check_members(ROOT / "workshop", "Reference.waffle")
        self.assertEqual(set(found), {"schematic", "pcb", "library", "drawing", "panel", "block"})

    def test_golden_project_digest(self):
        folder = ROOT / "golden"
        _, manifest_head, refs, _ = read_file(folder / "Sensor Board.waffle")
        manifest = manifest_head + b"".join(raw for _, raw in refs.values())
        path = refs["s1"][0]["path"].encode("utf-8")
        _, member_head, records, _ = read_file(folder / path.decode("utf-8"))
        member = member_head + b"".join(raw for _, raw in records.values())
        self.assertEqual(records["n1"][0]["at"], [1_270_000, 2_540_000])
        frame = (b"WAFFLE-PROJECT-V1\0" + struct.pack(">Q", len(manifest)) + manifest
                 + struct.pack(">QI", 1, len(path)) + path + hashlib.sha256(member).digest())
        self.assertEqual(hashlib.sha256(frame).hexdigest(),
                         "0b1e6a5e9b241a9ffb2f1fd92fbafb656d1cd6f3f64e908c7c591d55c8135f64")

    def test_optional_project_metadata_and_unchanged_live_owners(self):
        folder = ROOT / "butter-project-metadata"
        path = folder / "Project Metadata.waffle"
        header, physical_header, records, diagnostics = read_file(path)
        self.assertEqual(header["formatVersion"], "2.1")
        self.assertNotIn("requires", header)
        self.assertFalse(diagnostics)
        self.assertEqual({record["kind"] for record, _ in records.values()}, {
            "document", "library", "savedQuery", "savedView", "slide", "link", "linkAnchor",
            "datasheetRef", "datasheetAnnotation",
        })
        by_kind = {record["kind"]: (record, raw) for record, raw in records.values()}
        entries = []
        for kind in ("document", "library"):
            ref, _ = by_kind[kind]
            member_path = folder / ref["path"]
            member, _, _, issues = read_file(member_path)
            self.assertEqual(member["formatVersion"], "2.0")
            self.assertEqual(member["id"], ref["id"])
            self.assertFalse(issues)
            entries.append((ref["path"].encode("utf-8"), hashlib.sha256(member_path.read_bytes()).digest()))
        frame = by_kind["slide"][0]["value"]["source"]
        view = by_kind["savedView"][0]
        query = by_kind["savedQuery"][0]
        datasheet = by_kind["datasheetRef"][0]
        annotation = by_kind["datasheetAnnotation"][0]["value"]
        self.assertEqual(frame, {"kind": "frame", "documentId": header["entryDocument"], "frameId": "input-frame"})
        self.assertEqual(view["value"]["camera"]["center"], [1_000_000, 2_500_000])
        self.assertEqual(view["value"]["camera"]["referenceScale"], 2)
        self.assertEqual(view["value"]["camera"]["scale"], {"$number": "1.5"})
        self.assertEqual(view["value"]["filter"]["scope"], {"savedQueryId": query["id"]})
        self.assertEqual(annotation["datasheetId"], datasheet["id"])
        self.assertNotIn("id", datasheet["value"])
        _, _, pins, _ = read_file(folder / by_kind["library"][0]["path"])
        self.assertIn(by_kind["linkAnchor"][0]["value"]["terminalId"], pins)

        body = b"".join(raw for _, raw in records.values())
        manifest = physical_header + body
        self.assertIn(b'"x-editor": { "marker":"Re\\u0076iew" }', by_kind["link"][1])
        # An older reader can edit the header while carrying unknown body lines verbatim.
        changed = physical_header.replace(b"Project Metadata", b"Renamed project") + body
        _, _, after, _ = read(io.BytesIO(changed), "project")
        self.assertEqual([raw for _, raw in after.values()], [raw for _, raw in records.values()])
        digest_frame = (b"WAFFLE-PROJECT-V1\0" + struct.pack(">Q", len(manifest)) + manifest
                        + struct.pack(">Q", len(entries)) + b"".join(
                            struct.pack(">I", len(name)) + name + digest for name, digest in sorted(entries)))
        index = json.loads((ROOT / "projects.json").read_text(encoding="utf-8"))
        recorded = next(row["sha256"] for row in index if row["directory"] == folder.name)
        self.assertEqual(hashlib.sha256(digest_frame).hexdigest(), recorded)

    def test_automatic_junction_field(self):
        # The optional junction field auto (#382) reads as a plain value; a junction without it is manual.
        folder = ROOT / "auto-junctions"
        _, _, project, issues = read_file(folder / "Auto Junctions.waffle")
        self.assertFalse(issues)
        ref = next(record for record, _ in project.values() if record["kind"] == "document")
        header, _, records, diagnostics = read_file(folder / ref["path"])
        self.assertEqual((header["formatVersion"], header["requires"], diagnostics), ("2.0", [], {}))
        junctions = [(record, raw) for record, raw in records.values() if record["kind"] == "junction"]
        self.assertEqual([record.get("auto") for record, _ in junctions], [True, None])

    def test_folded_bends(self):
        # A bend's angle is stored as every clockwise angle, 360 less the fold; bendAngle marks a half turn down.
        folder = ROOT / "folded-bends"
        _, _, project, issues = read_file(folder / "Folded Bends.waffle")
        self.assertFalse(issues)
        ref = next(record for record, _ in project.values() if record["kind"] == "document")
        header, _, records, diagnostics = read_file(folder / ref["path"])
        self.assertEqual((header["formatVersion"], header["requires"], diagnostics), ("2.0", [], {}))
        settings = next(record for record, _ in records.values() if record["kind"] == "documentSettings")
        self.assertEqual([(bend["name"], bend["angle"], bend.get("bendAngle")) for bend in settings["value"]["stackup"]["bends"]],
                         [("Up", 270 * 10**9, None), ("Down", 90 * 10**9, None), ("Half turn up", 180 * 10**9, None),
                          ("Half turn down", 180 * 10**9, -180 * 10**9)])

    def test_pour_minimum_clearance(self):
        # clearanceMode "minimum" on a polygon: its clearance is the least it keeps. Without it the clearance replaces the rules'.
        folder = ROOT / "pour-minimum-clearance"
        _, _, project, issues = read_file(folder / "Pour Minimum Clearance.waffle")
        self.assertFalse(issues)
        ref = next(record for record, _ in project.values() if record["kind"] == "document")
        header, _, records, diagnostics = read_file(folder / ref["path"])
        self.assertEqual((header["formatVersion"], header["requires"], diagnostics), ("2.0", [], {}))
        self.assertEqual([(record["clearance"], record.get("clearanceMode")) for record, _ in records.values() if record["kind"] == "polygon"],
                         [(200000, "minimum"), (200000, None)])

    def test_board_revisions(self):
        # Board revisions: each revision is its own setting, boardRevision.<id>, a value {format: "waffle-revision-2",
        # order, entry, packs}: the entry with its snapshot's root and the assets it names, and the chunk packs it reads.
        # A pack is an asset, the deterministic gzip (fixed 10-byte header) of "<32 hex> <chunk>" lines, sorted and
        # unique; a chunk's name is the first 128 bits of its text's SHA-256. A snapshot is the native files of the
        # design: "s" names its manifest and files, "f" a file's runs of lines, "r" a run (its lines joined by U+001E). Its files are checked with the
        # same code as a project's own, and every asset it names is in the project. The manifest stays 2.0.
        folder = ROOT / "revisions"
        header, _, project, issues = read_file(folder / "Revisions.waffle")
        self.assertFalse(issues)
        self.assertEqual(header["formatVersion"], "2.0")
        settings = {record["key"]: record["value"] for record, _ in project.values() if record["kind"] == "projectSetting"}
        self.assertFalse({"revisions", "revisionEntries", "revisionPacks"} & set(settings))
        values = sorted((value for key, value in settings.items() if key.startswith("boardRevision.")), key=lambda v: v["order"])
        pack = lambda ref: self.revision_pack(folder, ref)

        self.assertEqual([(v["format"], v["entry"]["letter"], v["entry"]["status"]) for v in values],
                         [("waffle-revision-2", "A", "released"), ("waffle-revision-2", "B", "released")])
        self.assertTrue(all(key == "boardRevision." + value["entry"]["id"] for key, value in settings.items() if key.startswith("boardRevision.")))
        self.assertEqual(settings["revision"]["letter"], "C")
        widths, images = [], []
        for value in values:
            held = {}
            for ref in value["packs"]:
                held.update(pack(ref))
            snap = json.loads(held[value["entry"]["root"]][1:])
            with tempfile.TemporaryDirectory() as tmp:
                for name in snap["f"]:
                    file = json.loads(held[name][1:])
                    lines, pending = [], ""
                    for name in file["r"]:
                        if held[name][0] == "p":
                            pending += held[name][1:]
                            continue
                        run = held[name][1:].split("\x1e")
                        run[0] = pending + run[0]
                        pending = ""
                        lines += run
                    target = Path(tmp) / file["p"]
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(("\n".join(lines) + ("\n" if file["n"] else "")).encode("utf-8"))
                manifest, refs, found = self.check_members(Path(tmp), snap["m"])
                self.assertEqual(manifest["id"], header["id"])
                rows = {record["key"]: record["value"] for record, _ in refs.values() if record["kind"] == "projectSetting"}
                self.assertEqual((rows["revision"]["letter"], rows["revision"]["status"]), (value["entry"]["letter"], "released"))
                self.assertFalse(any(key.startswith("boardRevision.") for key in rows), "a snapshot holds no revision")
                (board, records), = found["pcb"]
                widths.append(next(record["width"] for record, _ in records.values() if record["kind"] == "track"))
                (_, sheet), = found["schematic"]
                images.append(sum(record["kind"] == "image" for record, _ in sheet.values()))
            self.assertEqual(snap["a"], value["entry"]["assets"])
            for ref in value["entry"]["assets"]:
                raw = (folder / "assets" / ref["sha256"]).read_bytes()
                self.assertEqual((len(raw), hashlib.sha256(raw).hexdigest()), (ref["byteLength"], ref["sha256"]), "the project keeps the asset")
        self.assertEqual(widths, [200_000, 400_000], "Rev B keeps its own widened track")
        self.assertEqual(images, [1, 0], "Rev A keeps the image the working design dropped")
        live = {record["kind"] for record, _ in read_file(folder / "Schematic.wsch")[2].values()}
        self.assertNotIn("image", live)

    def revision_pack(self, folder, ref):
        # A chunk pack: the deterministic gzip of "<32 hex> <chunk>" lines, sorted and unique, each named by its text.
        raw = (folder / "assets" / ref["sha256"]).read_bytes()
        self.assertEqual((ref["mediaType"], ref["byteLength"], hashlib.sha256(raw).hexdigest()),
                         ("application/vnd.waffle.revision-chunks+gzip", len(raw), ref["sha256"]))
        self.assertEqual(raw[:10], bytes([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 2, 255]))
        previous, own = "", {}
        for line in gzip.decompress(raw).decode("utf-8").split("\n")[:-1]:
            name, body = line[:32], line[33:]
            self.assertRegex(line, r"^[0-9a-f]{32} [srfp]")
            self.assertGreater(name, previous)
            self.assertEqual(hashlib.sha256(body.encode("utf-8")).hexdigest()[:32], name)
            own[(previous := name)] = body
        return own

    def revision_design(self, folder, value):
        # A revision's snapshot, written out and read as a project: its manifest's revision record, and its members.
        held = {}
        for ref in value["packs"]:
            held.update(self.revision_pack(folder, ref))
        snap = json.loads(held[value["entry"]["root"]][1:])
        with tempfile.TemporaryDirectory() as tmp:
            for name in snap["f"]:
                file = json.loads(held[name][1:])
                lines, pending = [], ""
                for part in file["r"]:
                    if held[part][0] == "p":
                        pending += held[part][1:]
                        continue
                    run = held[part][1:].split("\x1e")
                    run[0] = pending + run[0]
                    pending = ""
                    lines += run
                target = Path(tmp) / file["p"]
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(("\n".join(lines) + ("\n" if file["n"] else "")).encode("utf-8"))
            manifest, refs, found = self.check_members(Path(tmp), snap["m"])
            rows = {record["key"]: record["value"] for record, _ in refs.values() if record["kind"] == "projectSetting"}
            return manifest, rows, found

    def test_parked_drafts(self):
        # Several drafts at once (#586): a parked draft is a boardRevision setting of status "draft", its snapshot the
        # design as it was parked; an entry names the revision it started from by label (from) and by id (fromId). The
        # working revision record may carry issued, the highest label a draft has been given above its own (a draft D
        # was started and deleted here, so the next draft is E), and fromId. The manifest stays 2.0.
        folder = ROOT / "drafts"
        header, _, project, issues = read_file(folder / "Drafts.waffle")
        self.assertFalse(issues)
        self.assertEqual(header["formatVersion"], "2.0")
        settings = {record["key"]: record["value"] for record, _ in project.values() if record["kind"] == "projectSetting"}
        values = sorted((value for key, value in settings.items() if key.startswith("boardRevision.")), key=lambda v: v["order"])
        entries = [value["entry"] for value in values]
        self.assertEqual([(e["letter"], e["status"]) for e in entries], [("A", "released"), ("B", "draft")])
        a, b = entries
        self.assertEqual((b["from"], b["fromId"]), ("A", a["id"]))
        working = settings["revision"]
        self.assertEqual((working["letter"], working["status"], working["issued"], working["from"], working["fromId"], working["notes"]),
                         ("C", "draft", "D", "B", b["id"], "Bench rework"))
        widths = []
        for value in values:
            manifest, rows, found = self.revision_design(folder, value)
            self.assertEqual(manifest["id"], header["id"])
            self.assertEqual((rows["revision"]["letter"], rows["revision"]["status"]), (value["entry"]["letter"], value["entry"]["status"]))
            self.assertNotIn("issued", rows["revision"], "the label mark is the working record's alone")
            self.assertFalse(any(key.startswith("boardRevision.") for key in rows), "a snapshot holds no revision")
            (_, records), = found["pcb"]
            widths.append(sorted({record["width"] for record, _ in records.values() if record["kind"] == "track"}))
        (_, live), = [(None, read_file(folder / "Board.wpcb")[2])]
        widths.append(sorted({record["width"] for record, _ in live.values() if record["kind"] == "track"}))
        self.assertEqual(widths, [[200_000], [200_000, 300_000], [200_000, 300_000, 400_000]],
                         "each draft keeps its own board: A as released, B parked with its edit, C open with both")

    def test_capabilities_are_checked_before_body(self):
        header = b'{"kind":"pcb","formatVersion":"2.0","id":"p","requires":["continuation-parts-v1"]}\n'
        stream = io.BytesIO(header + b"\xff")
        with self.assertRaisesRegex(ValueError, "continuation-parts-v1 in format 2.0"):
            read(stream, "pcb")
        self.assertEqual(stream.tell(), len(header))
        required = (b'{"kind":"pcb","formatVersion":"2.1","id":"p","readerRequires":{"exact":"2.4"},'
                    b'"requires":["exact","unmapped"]}\n')
        self.assertEqual(read(io.BytesIO(required), "pcb")[3], {"exact": "2.4", "unmapped": "2.1"})

    def test_raw_unknown_content_survives_an_edit(self):
        header = b'{"kind":"schematic","formatVersion":"2.1","id":"s","requires":[]}\r\n'
        known = b'{"kind":"netlabel","id":"a","at":[0,0],"text":"OLD","x-author": { "exact": 1e9999 }}\n'
        opaque = b' { "id":"b", "kind":"next", "value": "\\u0041" }\r\n'
        _, _, records, _ = read(io.BytesIO(header + known + opaque), "schematic")
        edit = records["a"][1].replace(b'"text":"OLD"', b'"text":"NEW"')
        updated = header + edit + records["b"][1]
        _, saved_head, saved, _ = read(io.BytesIO(updated), "schematic")
        self.assertEqual(saved_head, header)
        self.assertEqual(saved["b"][1], opaque)
        self.assertEqual(saved["a"][1].replace(b'"text":"NEW"', b'"text":"OLD"'), known)
        self.assertEqual(saved["a"][0]["text"], "NEW")


if __name__ == "__main__":
    unittest.main()
