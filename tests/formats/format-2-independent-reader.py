#!/usr/bin/env python3
"""Independent format 2.0 framing proof. Uses only the standard library and disk fixtures."""
import gzip, hashlib, io, json, re, stat, struct, tempfile, unittest
from decimal import Decimal
from pathlib import Path
ROOT = Path(__file__).parents[1] / "fixtures" / "format-2"
KINDS = {".waffle": "project", ".wpcb": "pcb", ".wsch": "schematic", ".wlib": "library", ".wdraw": "drawing", ".wpanel": "panel", ".wblock": "block"}
VERSION = re.compile(r"(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})")
def indexed(pairs):
    rec = {}
    for k, v in pairs:
        if k in rec: raise ValueError("duplicate key")
        rec[k] = v
    return rec
def row(line):
    if not line.endswith(b"\n") or line.startswith(b"\xef\xbb\xbf"): raise ValueError("native UTF-8 line framing")
    val = json.loads(line.decode("utf-8"), object_pairs_hook=indexed, parse_float=Decimal,
                     parse_constant=lambda t: (_ for _ in ()).throw(ValueError("invalid JSON number " + t)))
    if not isinstance(val, dict) or not all(isinstance(val.get(k), str) and val[k] for k in ("id", "kind")): raise ValueError("missing identity")
    val["id"].encode("utf-8"); val["kind"].encode("utf-8"); return val
def version(value):
    m = VERSION.fullmatch(value) if isinstance(value, str) else None
    if m is None: raise ValueError("invalid format version")
    return tuple(map(int, m.groups()))
def read(stream, kind):
    header_line = stream.readline(65_536); header = row(header_line); cur = version(header.get("formatVersion"))
    sub = version(header["compatibleWith"]) if "compatibleWith" in header else None
    if cur[0] < 2 or (cur[0] > 2 and sub != (2, 0)): raise ValueError("unsupported format " + header["formatVersion"])
    if header["kind"] != kind: raise ValueError("suffix disagrees with owner kind")
    tokens, mins = header.get("requires", []), header.get("readerRequires", {})
    if not isinstance(tokens, list) or any(not isinstance(t, str) or not t for t in tokens) or len(set(tokens)) != len(tokens): raise ValueError("invalid capabilities")
    if not isinstance(mins, dict) or mins.keys() - set(tokens): raise ValueError("invalid required reader versions")
    for m in mins.values(): version(m)
    if "continuation-parts-v1" in tokens: raise ValueError("unsupported continuation-parts-v1 in format " + header["formatVersion"])
    diags = {t: mins.get(t, header["formatVersion"]) for t in tokens}; records, prev = {}, b""
    for line in stream:
        dec = row(line); ident = dec["id"].encode("utf-8")
        if ident <= prev or dec["id"] == header["id"]: raise ValueError("record order or repeated identity")
        prev = ident
        if dec["kind"] == "netlabel":
            at = dec.get("at")
            if not isinstance(at, list) or len(at) != 2 or any(type(n) is not int or abs(n) > 9_007_199_254_740_991 for n in at):
                raise ValueError("net label requires integer nanometres")
        records[dec["id"]] = (dec, line)
    return header, header_line, records, diags
def read_file(path):
    if not stat.S_ISREG(path.lstat().st_mode): raise ValueError("expected a regular native owner")
    with path.open("rb") as s: return read(s, KINDS[path.suffix])
class IndependentReader(unittest.TestCase):
    def check_members(self, folder, manifest):
        header, _, refs, issues = read_file(folder / manifest); self.assertFalse(issues); found = {}
        for ref, _ in refs.values():
            if ref["kind"] not in ("document", "library", "layoutBlock"): continue
            p = Path(ref["path"]); self.assertFalse(p.is_absolute() or ".." in p.parts)
            member, _, records, diags = read_file(folder / p); rm, rn = version(header["formatVersion"]); m, n = version(member["formatVersion"])
            self.assertEqual((member["id"], m, diags), (ref["id"], rm, {})); self.assertLessEqual(n, rn); found.setdefault(member["kind"], []).append((member, records))
        return header, refs, found
    def single_doc(self, name, manifest):
        folder = ROOT / name; _, _, proj, iss = read_file(folder / manifest); self.assertFalse(iss)
        ref = next(r for r, _ in proj.values() if r["kind"] == "document"); hdr, _, recs, diags = read_file(folder / ref["path"])
        self.assertEqual((hdr["formatVersion"], hdr["requires"], diags), ("2.0", [], {})); return recs
    def revision_design(self, folder, value):
        held = {}
        for ref in value["packs"]:
            raw = (folder / "assets" / ref["sha256"]).read_bytes()
            self.assertEqual((ref["mediaType"], ref["byteLength"], hashlib.sha256(raw).hexdigest(), raw[:10]),
                             ("application/vnd.waffle.revision-chunks+gzip", len(raw), ref["sha256"], bytes([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 2, 255])))
            prev = ""
            for line in gzip.decompress(raw).decode("utf-8").split("\n")[:-1]:
                name, body = line[:32], line[33:]; self.assertRegex(line, r"^[0-9a-f]{32} [srfp]"); self.assertGreater(name, prev)
                self.assertEqual(hashlib.sha256(body.encode("utf-8")).hexdigest()[:32], name); held[(prev := name)] = body
        snap = json.loads(held[value["entry"]["root"]][1:])
        with tempfile.TemporaryDirectory() as tmp:
            for name in snap["f"]:
                file = json.loads(held[name][1:]); lines, pending = [], ""
                for part in file["r"]:
                    if held[part][0] == "p": pending += held[part][1:]; continue
                    run = held[part][1:].split("\x1e"); run[0] = pending + run[0]; pending = ""; lines += run
                target = Path(tmp) / file["p"]; target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(("\n".join(lines) + ("\n" if file["n"] else "")).encode("utf-8"))
            man, refs, found = self.check_members(Path(tmp), snap["m"])
            return man, {r["key"]: r["value"] for r, _ in refs.values() if r["kind"] == "projectSetting"}, found, snap
    def test_durable_preset_workshop_and_golden(self):
        folder = ROOT / "durable-preset"; project, _, records, issues = read_file(folder / "Durable Preset.waffle")
        board, _, _, b_issues = read_file(folder / "Board.wpcb")
        self.assertEqual((issues, b_issues, project["formatVersion"], board["formatVersion"], records[board["id"]][0]["path"]), ({}, {}, "2.0", "2.0", "Board.wpcb"))
        rules = [r for r, _ in records.values() if r["kind"] == "rule"]; preset = [r for r in rules if "presetKey" in r["value"]]
        self.assertEqual((len(preset), len({r["value"]["presetKey"] for r in preset})), (10, 10)); self.assertLess(len(preset), len(rules))
        for r in preset:
            self.assertRegex(r["id"], r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            self.assertEqual(r["id"], r["value"]["id"]); self.assertTrue(r["value"]["presetKey"].startswith("fp-jlcpcb-2l-"))
        self.assertEqual(set(self.check_members(ROOT / "workshop", "Reference.waffle")[2]), {"schematic", "pcb", "library", "drawing", "panel", "block"})
        g = ROOT / "golden"; _, mh, refs, _ = read_file(g / "Sensor Board.waffle"); man = mh + b"".join(raw for _, raw in refs.values())
        path = refs["s1"][0]["path"].encode("utf-8"); _, memh, recs, _ = read_file(g / path.decode("utf-8")); mem = memh + b"".join(raw for _, raw in recs.values())
        self.assertEqual(recs["n1"][0]["at"], [1_270_000, 2_540_000])
        frame = b"WAFFLE-PROJECT-V1\0" + struct.pack(">Q", len(man)) + man + struct.pack(">QI", 1, len(path)) + path + hashlib.sha256(mem).digest()
        self.assertEqual(hashlib.sha256(frame).hexdigest(), "0b1e6a5e9b241a9ffb2f1fd92fbafb656d1cd6f3f64e908c7c591d55c8135f64")
    def test_optional_metadata_and_owner_fields(self):
        folder = ROOT / "butter-project-metadata"; hdr, phdr, recs, diags = read_file(folder / "Project Metadata.waffle")
        self.assertEqual((hdr["formatVersion"], "requires" in hdr, diags, {r["kind"] for r, _ in recs.values()}),
                         ("2.1", False, {}, {"document", "library", "savedQuery", "savedView", "slide", "link", "linkAnchor", "datasheetRef", "datasheetAnnotation"}))
        by_kind = {r["kind"]: (r, raw) for r, raw in recs.values()}; entries = []
        for k in ("document", "library"):
            ref, _ = by_kind[k]; mp = folder / ref["path"]; mem, _, _, iss = read_file(mp)
            self.assertEqual((mem["formatVersion"], mem["id"], iss), ("2.0", ref["id"], {})); entries.append((ref["path"].encode("utf-8"), hashlib.sha256(mp.read_bytes()).digest()))
        v, q, ds = by_kind["savedView"][0], by_kind["savedQuery"][0], by_kind["datasheetRef"][0]
        self.assertEqual((by_kind["slide"][0]["value"]["source"], v["value"]["camera"]["center"], v["value"]["camera"]["referenceScale"],
                          v["value"]["camera"]["scale"], v["value"]["filter"]["scope"], by_kind["datasheetAnnotation"][0]["value"]["datasheetId"], "id" in ds["value"]),
                         ({"kind": "frame", "documentId": hdr["entryDocument"], "frameId": "input-frame"}, [1_000_000, 2_500_000], 2, {"$number": "1.5"}, {"savedQueryId": q["id"]}, ds["id"], False))
        self.assertIn(by_kind["linkAnchor"][0]["value"]["terminalId"], read_file(folder / by_kind["library"][0]["path"])[2])
        body = b"".join(raw for _, raw in recs.values()); self.assertIn(b'"x-editor": { "marker":"Re\\u0076iew" }', by_kind["link"][1])
        self.assertEqual([raw for _, raw in read(io.BytesIO(phdr.replace(b"Project Metadata", b"Renamed project") + body), "project")[2].values()], [raw for _, raw in recs.values()])
        man = phdr + body
        frame = b"WAFFLE-PROJECT-V1\0" + struct.pack(">Q", len(man)) + man + struct.pack(">Q", len(entries)) + b"".join(struct.pack(">I", len(n)) + n + d for n, d in sorted(entries))
        self.assertEqual(hashlib.sha256(frame).hexdigest(), next(r["sha256"] for r in json.loads((ROOT / "projects.json").read_text("utf-8")) if r["directory"] == folder.name))
        self.assertEqual([r.get("auto") for r, _ in self.single_doc("auto-junctions", "Auto Junctions.waffle").values() if r["kind"] == "junction"], [True, None])
        bends = next(r for r, _ in self.single_doc("folded-bends", "Folded Bends.waffle").values() if r["kind"] == "documentSettings")
        self.assertEqual([(b["name"], b["angle"], b.get("bendAngle")) for b in bends["value"]["stackup"]["bends"]],
                         [("Up", 270 * 10**9, None), ("Down", 90 * 10**9, None), ("Half turn up", 180 * 10**9, None), ("Half turn down", 180 * 10**9, -180 * 10**9)])
        self.assertEqual([(r["clearance"], r.get("clearanceMode")) for r, _ in self.single_doc("pour-minimum-clearance", "Pour Minimum Clearance.waffle").values() if r["kind"] == "polygon"],
                         [(200000, "minimum"), (200000, None)])
    def test_revisions_drafts_capabilities_and_raw_unknowns(self):
        folder = ROOT / "revisions"; hdr, _, proj, iss = read_file(folder / "Revisions.waffle"); self.assertEqual((iss, hdr["formatVersion"]), ({}, "2.0"))
        st = {r["key"]: r["value"] for r, _ in proj.values() if r["kind"] == "projectSetting"}; self.assertFalse({"revisions", "revisionEntries", "revisionPacks"} & set(st))
        vals = sorted((v for k, v in st.items() if k.startswith("boardRevision.")), key=lambda v: v["order"])
        self.assertEqual([(v["format"], v["entry"]["letter"], v["entry"]["status"]) for v in vals], [("waffle-revision-2", "A", "released"), ("waffle-revision-2", "B", "released")])
        self.assertTrue(all(k == "boardRevision." + v["entry"]["id"] for k, v in st.items() if k.startswith("boardRevision."))); self.assertEqual(st["revision"]["letter"], "C")
        widths, imgs = [], []
        for v in vals:
            man, rows, found, snap = self.revision_design(folder, v)
            self.assertEqual((man["id"], rows["revision"]["letter"], rows["revision"]["status"], snap["a"]), (hdr["id"], v["entry"]["letter"], "released", v["entry"]["assets"]))
            (board, records), = found["pcb"]; (_, sheet), = found["schematic"]
            self.assertFalse(any(k.startswith("boardRevision.") for k in rows)); widths.append(next(r["width"] for r, _ in records.values() if r["kind"] == "track"))
            imgs.append(sum(r["kind"] == "image" for r, _ in sheet.values()))
            for ref in v["entry"]["assets"]: raw = (folder / "assets" / ref["sha256"]).read_bytes(); self.assertEqual((len(raw), hashlib.sha256(raw).hexdigest()), (ref["byteLength"], ref["sha256"]))
        self.assertEqual((widths, imgs), ([200_000, 400_000], [1, 0])); self.assertNotIn("image", {r["kind"] for r, _ in read_file(folder / "Schematic.wsch")[2].values()})
        df = ROOT / "drafts"; dh, _, dp, di = read_file(df / "Drafts.waffle"); self.assertEqual((di, dh["formatVersion"]), ({}, "2.0"))
        ds = {r["key"]: r["value"] for r, _ in dp.values() if r["kind"] == "projectSetting"}
        dvals = sorted((v for k, v in ds.items() if k.startswith("boardRevision.")), key=lambda v: v["order"]); a, b = [v["entry"] for v in dvals]; w = ds["revision"]
        self.assertEqual([(a["letter"], a["status"]), (b["letter"], b["status"]), (b["from"], b["fromId"]), (w["letter"], w["status"], w["issued"], w["from"], w["fromId"], w["notes"])],
                         [("A", "released"), ("B", "draft"), ("A", a["id"]), ("C", "draft", "D", "B", b["id"], "Bench rework")])
        dw = []
        for v in dvals:
            man, rows, found, _ = self.revision_design(df, v)
            self.assertEqual((man["id"], rows["revision"]["letter"], rows["revision"]["status"], "issued" in rows["revision"]), (dh["id"], v["entry"]["letter"], v["entry"]["status"], False))
            self.assertFalse(any(k.startswith("boardRevision.") for k in rows)); dw.append(sorted({r["width"] for r, _ in found["pcb"][0][1].values() if r["kind"] == "track"}))
        dw.append(sorted({r["width"] for r, _ in read_file(df / "Board.wpcb")[2].values() if r["kind"] == "track"})); self.assertEqual(dw, [[200_000], [200_000, 300_000], [200_000, 300_000, 400_000]])
        ch = b'{"kind":"pcb","formatVersion":"2.0","id":"p","requires":["continuation-parts-v1"]}\n'; s = io.BytesIO(ch + b"\xff")
        with self.assertRaisesRegex(ValueError, "continuation-parts-v1 in format 2.0"): read(s, "pcb")
        self.assertEqual(s.tell(), len(ch))
        req = b'{"kind":"pcb","formatVersion":"2.1","id":"p","readerRequires":{"exact":"2.4"},"requires":["exact","unmapped"]}\n'
        self.assertEqual(read(io.BytesIO(req), "pcb")[3], {"exact": "2.4", "unmapped": "2.1"})
        sh = b'{"kind":"schematic","formatVersion":"2.1","id":"s","requires":[]}\r\n'
        kn = b'{"kind":"netlabel","id":"a","at":[0,0],"text":"OLD","x-author": { "exact": 1e9999 }}\n'; op = b' { "id":"b", "kind":"next", "value": "\\u0041" }\r\n'
        _, _, recs, _ = read(io.BytesIO(sh + kn + op), "schematic"); _, svh, sv, _ = read(io.BytesIO(sh + recs["a"][1].replace(b'"text":"OLD"', b'"text":"NEW"') + recs["b"][1]), "schematic")
        self.assertEqual((svh, sv["b"][1], sv["a"][1].replace(b'"text":"NEW"', b'"text":"OLD"'), sv["a"][0]["text"]), (sh, op, kn, "NEW"))
if __name__ == "__main__": unittest.main()
