"""Exercise folder Git reads against real Git trees and the public format 2.0 golden records."""
import base64, hashlib, json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]; SERVER = Path(os.environ.get("WAFFLE_MCP_SERVER", ROOT / "mcp/server.py")).resolve()
sys.path.insert(0, str(ROOT / "native"))
from git_head import BaselineError, ProjectHistory, query
# (After a commit Git tidies the repository in the background, which writes under .git while the tests compare it.)
def git(root, *a):
    return subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "-c", "maintenance.auto=false",
                           "-c", "core.hooksPath=" + os.devnull, "-C", str(root), *a], check=True, capture_output=True, text=True).stdout.strip()
def commit(root, *a): git(root, *a); return git(root, "rev-parse", "HEAD")
def snapshot(root): return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in root.rglob("*") if p.is_file()}
def create_fixture(root):
    proj = root / "Design"; shutil.copytree(ROOT / "tests/fixtures/format-2/golden", proj); man, pwr = proj / "Sensor Board.waffle", proj / "Power.wsch"
    man.write_bytes(man.read_bytes() + b'{"kind":"document","id":"s2","docKind":"schematic","name":"Reserve","path":"Reserve.wsch"}\n')
    (proj / "Reserve.wsch").write_bytes(b'{"kind":"schematic","formatVersion":"2.0","id":"s2"}\n{"kind":"netlabel","id":"n2","at":[2540000,2540000],"text":"AUX"}\n')
    (root / "Unrelated.wsch").write_bytes(b"Unrelated repository file that the project must never read.\n")
    git(root, "init", "-b", "main"); git(root, "add", "."); base = commit(root, "commit", "-m", "Add both sheets")
    git(root, "switch", "-c", "labels"); pwr.write_bytes(pwr.read_bytes().replace(b'"SENSE"', b'"SIGNAL"')); labels = commit(root, "commit", "-am", "Edit label without changing manifest")
    git(root, "switch", "main"); git(root, "mv", "Design/Reserve.wsch", "Design/Support.wsch")
    man.write_bytes(man.read_bytes().replace(b'"Reserve"', b'"Support"').replace(b'"Reserve.wsch"', b'"Support.wsch"'))
    renamed = commit(root, "commit", "-am", "Rename a sheet and keep its ID"); merge = commit(root, "merge", "--no-ff", "-m", "Merge label edit", "labels")
    git(root, "switch", "-c", "opaque"); (proj / "Signal View.wwave").write_bytes(future := b'{"kind":"waveform","formatVersion":"2.1","id":"z1"}\n{"kind":"trace","id":"z2","samples":[1,2]}\n')
    man.write_bytes(man.read_bytes().replace(b'"2.0"', b'"2.2"') + b'{"kind":"document","id":"z1","docKind":"waveform","name":"Signal View","path":"Signal View.wwave"}\n')
    git(root, "add", "."); opaque = commit(root, "commit", "-m", "Preserve an opaque document")
    git(root, "switch", "-c", "unsupported"); man.write_bytes(man.read_bytes().replace(b'"2.2"', b'"3.0"')); unsupported = commit(root, "commit", "-am", "Require a newer incompatible format")
    git(root, "switch", "main"); git(root, "switch", "-c", "incomplete"); git(root, "rm", "Design/Power.wsch")
    incomplete = commit(root, "commit", "-m", "Remove a required sheet without editing the manifest")
    git(root, "switch", "main"); pwr.write_bytes(pwr.read_bytes().replace(b'"SIGNAL"', b'"WORKING"'))
    priv = proj / ".waffle/local"; priv.mkdir(parents=True); (priv / "probe").write_bytes(b"untracked private editor state")
    return dict(manifest=str(man), base=base, labels=labels, renamed=renamed, merge=merge, opaque=opaque,
                unsupported=unsupported, incomplete=incomplete, future=base64.b64encode(future).decode("ascii"))
class FolderGitTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory(prefix="waffle-folder-git-"); self.addCleanup(d.cleanup)
        self.root = Path(d.name).resolve(); self.fixture = create_fixture(self.root); self.manifest = Path(self.fixture["manifest"]); self.original = snapshot(self.root)
    def tearDown(self): self.assertEqual(snapshot(self.root), self.original)
    def test_modify_delete_and_board_conflict_stages(self):
        with tempfile.TemporaryDirectory(prefix="waffle-git-removed-owner-") as d:
            root = Path(d).resolve(); proj = root / "Design"; proj.mkdir(); man, sh, un = proj / "Project.waffle", proj / "Existing.wsch", proj / "Foreign.wsch"
            hdr = b'{"kind":"project","formatVersion":"2.0","id":"project","name":"Project"}\n'
            ref = b'{"kind":"document","id":"sheet","docKind":"schematic","name":"Existing","path":"Existing.wsch"}\n'
            base = b'{"kind":"schematic","formatVersion":"2.0","id":"sheet"}\n{"kind":"label","id":"text","text":"BASE"}\n'; edited = base.replace(b"BASE", b"EDITED")
            man.write_bytes(hdr + ref); sh.write_bytes(base); un.write_bytes(b"other file\n")
            git(root, "init", "-b", "main"); git(root, "add", "."); git(root, "commit", "-m", "Owned schematic and a separate file")
            git(root, "switch", "-c", "edited"); sh.write_bytes(edited); un.write_bytes(b"separate edit\n"); git(root, "commit", "-am", "Edit both files")
            git(root, "switch", "main"); git(root, "rm", str(sh), str(un)); man.write_bytes(hdr); git(root, "commit", "-am", "Remove both files and the project reference")
            with self.assertRaises(subprocess.CalledProcessError): git(root, "merge", "edited")
            before = snapshot(root); st = query(man, "status"); bundle = query(man, "folderRevisions", {"stages": ["base", "ours", "theirs"]}); ow = bundle["removedOwners"]["Existing.wsch"]
            self.assertEqual((st["conflicts"], list(bundle["removedOwners"]), ow["id"], ow["edit"], ow["reference"],
                              {s: base64.b64decode(bundle["objects"][o]) for s, o in ow["stages"].items()}, snapshot(root)),
                             ([{"path": "Existing.wsch", "stages": ["base", "theirs"]}], ["Existing.wsch"], "sheet", "theirs", ref.decode(), {"base": base, "theirs": edited}, before))
            if sys.platform.startswith("linux"):
                plan = [{"path": man.name, "expected": hashlib.sha256(hdr).hexdigest(), "data": base64.b64encode(hdr + ow["reference"].encode()).decode()}]
                rep = subprocess.run([sys.executable, "-I", "-B", str(ROOT / "native/tests/folder-transaction/linux.py"), str(proj), man.name, "commit"],
                                     input=json.dumps({"projectId": "project", "manifest": man.name, "plan": plan}), capture_output=True, text=True)
                self.assertEqual((rep.returncode, json.loads(rep.stdout.splitlines()[0])["saved"], man.read_bytes(), sh.read_bytes(),
                                  hashlib.sha256((root / ".git/index").read_bytes()).hexdigest(), query(man, "status")["conflictVersion"]),
                                 (0, True, hdr + ref, edited, before[".git/index"], st["conflictVersion"]), rep.stdout + rep.stderr)
        with tempfile.TemporaryDirectory(prefix="waffle-git-board-conflict-") as d:
            root = Path(d).resolve(); proj = root / "Design"; proj.mkdir(); man, brd, un = proj / "Board.waffle", proj / "Sensor board.wpcb", proj / "Notes.md"
            man.write_bytes(b'{"kind":"project","formatVersion":"2.0","id":"test-project","name":"Board"}\n'
                            b'{"kind":"document","id":"pcb","docKind":"pcb","name":"Sensor board","path":"Sensor board.wpcb"}\n')
            def authored(end):
                brd.write_bytes(b'{"kind":"pcb","formatVersion":"2.0","id":"pcb"}\n'
                                b'{"kind":"track","id":"track","layer":"Top","net":"VCC","points":[[0,0],[' + str(end).encode() + b',0]],"width":200000}\n')
                un.write_text(f"{end}\n")
            authored(1000000); copy = root / "Copy"; shutil.copytree(proj, copy)
            git(root, "init", "-b", "main"); git(root, "add", "."); base = commit(root, "commit", "-m", "Initial project")
            pkey = query(man, "status")["projectKey"]; self.assertNotEqual(query(copy / man.name, "status")["projectKey"], pkey)
            git(root, "switch", "-c", "change-copper"); authored(3000000); theirs = commit(root, "commit", "-am", "Theirs")
            git(root, "switch", "main"); (root / "README").write_text("Only documentation\n"); git(root, "add", "README"); notes = commit(root, "commit", "-m", "Documentation")
            authored(2000000); git(root, "commit", "-am", "Ours")
            with self.assertRaises(subprocess.CalledProcessError): git(root, "merge", "--no-edit", "change-copper")
            phys = snapshot(root); st = query(man, "status")
            self.assertEqual((st["projectKey"], st["mergeHead"], st["indexBlob"], st["worktreeBlob"], st["conflicted"], st["conflicts"]),
                             (pkey, theirs, st["headBlob"], st["headBlob"], True, [{"path": "Sensor board.wpcb", "stages": ["base", "ours", "theirs"]}]))
            stages = query(man, "folderRevisions", {"stages": ["base", "ours", "theirs"]}); self.assertEqual([r["revision"] for r in stages["revisions"]], ["base", "ours", "theirs"])
            for side, end in zip(stages["revisions"], (1000000, 2000000, 3000000)):
                pt = json.loads(base64.b64decode(stages["objects"][side["files"][brd.name]]).splitlines()[1])["points"][1]
                self.assertEqual((set(side["files"]), pt), ({man.name, brd.name}, [end, 0]))
            fp = query(man, "projectLog", {"firstParent": True, "limit": 2}); blobs = query(man, "projectBlobs", {"revisions": [base, notes]})["blobs"]
            p2 = query(man, "projectLog", {"firstParent": True, "skip": 2, "snapshot": fp["snapshot"]})["commits"]
            self.assertEqual(([c["subject"] for c in fp["commits"]], [c["revision"] for c in p2], blobs[base]), (["Ours", "Documentation"], [base], blobs[notes]))
            with self.assertRaises(BaselineError): query(man, "folderRevisions", {"stages": ["ours", "ours"]})
            self.assertEqual(snapshot(root), phys)
    def test_git_identities_are_lazy_scoped_and_deduplicated(self):
        f = self.fixture; self.assertEqual(git(self.root, "rev-parse", f["base"] + ":Design/Sensor Board.waffle"), git(self.root, "rev-parse", f["labels"] + ":Design/Sensor Board.waffle"))
        hist = ProjectHistory(self.manifest); rd = hist.source_bytes; reads = []; hist.source_bytes = lambda oid, lim: (reads.append(oid), rd(oid, lim))[1]
        res = hist.project_blobs({"revisions": [f["base"], f["labels"]]})["blobs"]; self.assertNotEqual(res[f["base"]], res[f["labels"]]); self.assertEqual(len(reads), 1)
        pair = hist.folder_revisions({"revisions": [f["base"], f["labels"]]}); a, b = pair["revisions"]
        self.assertEqual((a["files"]["Reserve.wsch"], len(pair["objects"]), len(reads)), (b["files"]["Reserve.wsch"], 4, len(set(reads))))
        self.assertEqual(set(query(self.manifest, "folderRevisions", {"revisions": [f["labels"]], "known": list(a["files"].values())})["objects"]), {b["files"]["Power.wsch"]})
        self.assertTrue(all("Unrelated" not in fn for r in pair["revisions"] for fn in r["files"]))
        tree = query(self.manifest, "folderRevisions", {"stage": "index"}); self.assertIn(b'"SIGNAL"', base64.b64decode(tree["objects"][tree["revisions"][0]["files"]["Power.wsch"]]))
        unk = query(self.manifest, "folderRevisions", {"revisions": [f["opaque"]]}); self.assertEqual(unk["objects"][unk["revisions"][0]["files"]["Signal View.wwave"]], f["future"])
        for exc, pat, args in [(ValueError, "unsupported Waffle", {"revisions": [f["unsupported"]]}),
                               (BaselineError, "Missing required project member: Power", {"revisions": [f["incomplete"]]}),
                               (BaselineError, "does not run", {"revisions": [f["labels"]], "paths": ["Unrelated.wsch"]})]:
            with self.assertRaisesRegex(exc, pat): query(self.manifest, "folderRevisions", args)
    def test_public_cli_history_and_head_compare(self):
        f = self.fixture
        if sys.platform == "darwin" and SERVER == ROOT / "mcp/server.py":
            sys.path.insert(0, str((Path(__file__).resolve().parent / "../support").resolve())); from native_sample import ensure_native_host; ensure_native_host()
        if "WAFFLE_FOLDER_MCP_HOST" not in os.environ and not sys.platform.startswith("linux"): self.skipTest("Use the installed native read host with WAFFLE_FOLDER_MCP_HOST.")
        cli = lambda tool, **a: json.loads(subprocess.run([sys.executable, str(SERVER), "--project", str(self.manifest), "--read-only",
                                                           "--cli", tool, "--args", json.dumps(a)], capture_output=True, text=True, check=True, timeout=90).stdout)
        rep = cli("compare_git_head"); self.assertEqual(rep["commit"], f["merge"]); self.assertNotEqual(rep["base_file_revision"], rep["file_revision"])
        self.assertTrue(any(r["document_id"] == "s1" and r["status"] == "Changed" for r in rep["items"]), rep)
        res = cli("project_history", limit=20); rows = {r["revision"]: r for r in res["commits"]}
        self.assertEqual((rows[f["merge"]]["parents"], rows[f["opaque"]]["total"]), ([f["renamed"], f["labels"]], 0))
        self.assertGreater(rows[f["labels"]]["total"], 0); self.assertNotEqual(rows[f["labels"]]["before_file_revision"], rows[f["labels"]]["after_file_revision"])
        self.assertNotIn("summary_error", rows[f["renamed"]]["untrusted_design_text"]); self.assertNotEqual(rows[f["opaque"]]["before_file_revision"], rows[f["opaque"]]["after_file_revision"])
        self.assertIn("saved files changed", rows[f["opaque"]]["untrusted_design_text"]["summary"].lower())
        self.assertRegex(rows[f["incomplete"]]["untrusted_design_text"]["summary_error"], "Missing required project member")
        self.assertRegex(rows[f["unsupported"]]["untrusted_design_text"]["summary_error"], "unsupported Waffle")
        first = cli("project_history", limit=2); second = cli("project_history", limit=20, offset=first["next_offset"], snapshot=first["snapshot"])
        self.assertEqual([r["revision"] for r in res["commits"]], [r["revision"] for r in first["commits"] + second["commits"]])
if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--fixture": print(json.dumps(create_fixture(Path(sys.argv[2]).resolve())))
    else: unittest.main(verbosity=2)
