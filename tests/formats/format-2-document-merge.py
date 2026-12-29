#!/usr/bin/env python3
"""Real plain-Git and opted-in merges of the same native PCB document."""
import json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]; DRIVER, WORKSHOP = ROOT / "native/git_head.py", ROOT / "tests/fixtures/format-2/workshop"
DESIGN, EXTENSIONS = Path("Design μ"), ("waffle", "wsch", "wpcb", "wdraw", "wpanel", "wlib", "wblock"); BOARD = (DESIGN / "Board.wpcb").as_posix()
def encode_board(hdr, recs, nl=b"\n"):
    line = lambda r: json.dumps(r, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return nl.join([line(hdr), *(line(recs[i]) for i in sorted(recs, key=str.encode))]) + nl
class DesignRepo:
    def __init__(self, root, env, attrs=None, nl=b"\n"):
        self.root, self.env, self.nl = root, env, nl
        self.board, self.manifest, self.attrs, self.config = root / BOARD, root / DESIGN / "Reference.waffle", root / ".gitattributes", root / ".git/config"
        shutil.copytree(WORKSHOP, root / DESIGN); self.header, *recs = map(json.loads, self.board.read_bytes().splitlines()); self.header.setdefault("requires", [])
        self.base = {r["id"]: r for r in recs}; self.base["z-old-tail"] = self.track("z-old-tail", [[6_000_000, 5_000_000], [7_000_000, 6_000_000]], "t"); self.write(self.base)
        if attrs is not None: self.attrs.write_bytes(attrs)
        self.git("init", "-q", "-b", "main", "--template="); self.git("config", "--local", "waffleFixture.marker", "retain me")
        self.git("add", "."); self.git("commit", "-qm", "Reference PCB"); self.start = self.rev("HEAD")
        self.payloads = {p.relative_to(root).as_posix(): p.read_bytes() for p in (root / DESIGN).rglob("*") if p.is_file() and p != self.board}
    def git(self, *a, check=True): return subprocess.run(["git", "-C", os.fspath(self.root), *a], env=self.env, check=check, capture_output=True, timeout=30)
    def cli(self, *a, check=True): return subprocess.run([sys.executable, "-I", "-B", os.fspath(DRIVER), *a], env=self.env, check=check, capture_output=True, timeout=30)
    def query(self, op, a=None, check=True): return self.cli("--project", os.fspath(self.manifest), "--query", op, "--args=" + json.dumps(a or {}), check=check)
    def settings(self): return self.config.read_bytes(), self.attrs.read_bytes() if self.attrs.is_file() else None
    def board_bytes(self, rows, nl=None): return encode_board(self.header, rows, self.nl if nl is None else nl)
    def write(self, rows): self.board.write_bytes(self.board_bytes(rows))
    def track(self, id, pts, order): return {**self.base["run"], "id": id, "points": pts, "order": order}
    def rev(self, ref): return self.git("rev-parse", ref).stdout.decode().strip()
    def moved_probe(self, pos): return {**self.base["probe"], "at": pos}
    def merge(self): return self.git("merge", "--no-edit", "routing", check=False)
    def attribute(self, name): p, a, v, e = self.git("check-attr", "-z", name, "--", BOARD).stdout.split(b"\0"); assert (p, a, e) == (BOARD.encode(), name.encode(), b""); return v
    def routing_and_tail(self, *, reroute=False):
        r = {**self.base}; del r["z-old-tail"]; r["zz-new-tail"] = self.track("zz-new-tail", [[6_000_000, 5_000_000], [8_000_000, 5_500_000]], "u")
        if reroute: r["run"] = {**self.base["run"], "points": [[2_540_000, 4_000_000], [6_000_000, 5_000_000]]}
        return r
    def history(self, ours, theirs):
        self.git("switch", "-q", "-c", "routing"); self.write(theirs); self.git("commit", "-qam", "Routing branch PCB edit"); right = self.rev("HEAD")
        self.git("switch", "-q", "main"); self.write(ours); self.git("commit", "-qam", "Main branch PCB edit"); return self.rev("HEAD"), right
class RealDocumentMerge(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="waffle-document-merge-"); self.addCleanup(tmp.cleanup)
        self.scratch = Path(tmp.name).resolve(); self.global_config = self.scratch / "global.gitconfig"
        self.global_config.write_bytes(b"[waffleFixture]\n\tmarker = global untouched\n")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.fspath(self.global_config), GIT_AUTHOR_NAME="Waffle fixture",
                        GIT_AUTHOR_EMAIL="fixture@example.invalid", GIT_COMMITTER_NAME="Waffle fixture", GIT_COMMITTER_EMAIL="fixture@example.invalid", GIT_TERMINAL_PROMPT="0", LC_ALL="C")
        self.global_before = self.global_config.read_bytes()
    def tearDown(self): self.assertEqual(self.global_config.read_bytes(), self.global_before)
    def assert_source_unchanged(self, repo):
        self.assertEqual({p.relative_to(repo.root).as_posix(): p.read_bytes() for p in (repo.root / DESIGN).rglob("*") if p.is_file() and p != repo.board}, repo.payloads)
    def assert_clean(self, repo, res, l, r, exp):
        self.assertEqual((res.returncode, repo.git("rev-list", "--parents", "-n", "1", "HEAD").stdout.decode().split()[1:],
                          repo.git("status", "--porcelain=v1", "-z").stdout, repo.git("diff", "--name-only", "-z", repo.start, "HEAD").stdout),
                         (0, [l, r], b"", BOARD.encode() + b"\0"), res.stdout + res.stderr)
        w = repo.board.read_bytes(); self.assertEqual(w, repo.board_bytes(exp))
        if repo.nl == b"\r\n": self.assertNotIn(b"\n", w.replace(b"\r\n", b""))
        first, *rows = map(json.loads, w.splitlines())
        self.assertEqual((first, [x["id"] for x in rows], {x["id"]: x for x in rows}), (repo.header, sorted(exp, key=str.encode), exp)); self.assert_source_unchanged(repo)
    def assert_conflict(self, repo, res, l, r, ours, theirs):
        self.assertEqual((res.returncode, repo.rev("HEAD"), repo.rev("MERGE_HEAD"), repo.git("status", "--porcelain=v1", "-z").stdout),
                         (1, l, r, b"UU " + BOARD.encode() + b"\0"), res.stdout + res.stderr)
        for st, exp in enumerate((repo.base, ours, theirs), 1): self.assertEqual(repo.git("show", f":{st}:{BOARD}").stdout, repo.board_bytes(exp, b"\n"), f"exact stage {st}")
        self.assert_source_unchanged(repo)
    def install(self, repo):
        orig = repo.settings(); plan = json.loads(repo.query("mergeDriverPlan").stdout)
        self.assertEqual((plan["config"], plan["attributes"], set(plan["attributeLines"]), repo.settings()),
                         (str(repo.config), str(repo.attrs), {f"*.{e} merge=waffle" for e in EXTENSIONS}, orig))
        for rej in ({}, {"confirm": False, "plan": plan["plan"]}, {"confirm": True, "plan": "wrong plan"}):
            self.assertNotEqual(repo.query("installMergeDriver", rej, check=False).returncode, 0); self.assertEqual(repo.settings(), orig)
        before = repo.git("config", "--local", "--null", "--list").stdout.split(b"\0")
        rep = json.loads(repo.query("installMergeDriver", {"confirm": True, "plan": plan["plan"]}).stdout)
        after = repo.git("config", "--local", "--null", "--list").stdout.split(b"\0")
        self.assertEqual((rep["installed"], rep["attributeAdded"], [e for e in after if not e.startswith(b"merge.waffle.")]), (True, True, before))
        self.assertIn(b"--merge-driver %O %A %B -- %P", repo.git("config", "--local", "merge.waffle.driver").stdout)
        attrs = repo.attrs.read_bytes(); self.assertTrue(attrs.startswith(orig[1] or b""))
        if b"\r\n" in (orig[1] or b""): self.assertNotIn(b"\n", attrs.replace(b"\r\n", b""))
        for e in EXTENSIONS: self.assertEqual(attrs.splitlines().count(f"*.{e} merge=waffle".encode()), 1)
        st = repo.settings(); self.assertEqual((json.loads(repo.cli("--install-merge-driver", str(repo.root)).stdout)["attributeAdded"], repo.settings()), (False, st))
        repo.git("add", ".gitattributes"); repo.git("commit", "-qm", "Share explicit Waffle attributes"); repo.start = repo.rev("HEAD"); return st
    def test_plain_and_opt_in_merges(self):
        r1 = DesignRepo(self.scratch / "plain", self.env); s1 = r1.settings()
        o1, t1 = {**r1.base, "probe": r1.moved_probe([3_000_000, 4_200_000])}, r1.routing_and_tail(); l1, rt1 = r1.history(o1, t1)
        self.assert_clean(r1, r1.merge(), l1, rt1, {**t1, "probe": o1["probe"]})
        self.assertEqual((r1.git("diff", "--numstat", r1.start, "HEAD", "--", BOARD).stdout.split(b"\t")[:2], r1.settings(), s1[1]), ([b"2", b"2"], s1, None))
        r2 = DesignRepo(self.scratch / "plain-adjacent", self.env); s2 = r2.settings()
        o2, t2 = {**r2.base, "probe": r2.moved_probe([3_000_000, 4_200_000])}, {**r2.base, "run": {**r2.base["run"], "width": 300_000}}
        l2, rt2 = r2.history(o2, t2); self.assert_conflict(r2, r2.merge(), l2, rt2, o2, t2); w = r2.board.read_bytes()
        for m in (b"<<<<<<<", b"=======", b">>>>>>>"): self.assertIn(m, w)
        self.assertTrue(w.startswith(r2.board_bytes(r2.base).splitlines(keepends=True)[0])); self.assertEqual(r2.settings(), s2)
        r3 = DesignRepo(self.scratch / "opt-in-crlf", self.env, b"# Existing team settings\r\n*.wpcb text eol=crlf\r\n*.wsch text eol=lf\r\n", b"\r\n")
        self.assertEqual(r3.attribute("merge"), b"unspecified"); s3 = self.install(r3)
        self.assertEqual((r3.attribute("merge"), r3.attribute("eol"), r3.git("show", f"{r3.start}:{BOARD}").stdout), (b"waffle", b"crlf", r3.board_bytes(r3.base, b"\n")))
        o3, t3 = {**r3.base, "probe": r3.moved_probe([3_000_000, 4_200_000])}, r3.routing_and_tail(reroute=True); l3, rt3 = r3.history(o3, t3)
        cl = self.scratch / "ordinary-clone"; r3.git("clone", "-q", "--local", "--no-hardlinks", os.fspath(r3.root), os.fspath(cl))
        snap = (cl / ".git/config").read_bytes(); self.assertNotIn(b"[merge", snap); self.assertEqual((cl / ".gitattributes").read_bytes(), r3.attrs.read_bytes())
        plain = subprocess.run(["git", "-C", str(cl), "merge", "--no-edit", "origin/routing"], env=self.env, capture_output=True, timeout=30)
        self.assertEqual((plain.returncode, (cl / ".git/config").read_bytes()), (1, snap), plain.stdout + plain.stderr); self.assertIn(b"<<<<<<<", (cl / BOARD).read_bytes())
        self.assert_clean(r3, r3.merge(), l3, rt3, {**t3, "probe": o3["probe"]}); self.assertEqual(r3.settings(), s3)
        rc = DesignRepo(self.scratch / "opt-in-conflict", self.env, b"# Existing team settings\n*.wpcb text eol=lf\n"); sc = self.install(rc)
        oc, tc = {**rc.base, "probe": rc.moved_probe([3_000_000, 4_200_000])}, {**rc.routing_and_tail(), "probe": rc.moved_probe([4_000_000, 4_500_000])}
        lc, rtc = rc.history(oc, tc); res = rc.merge(); self.assert_conflict(rc, res, lc, rtc, oc, tc)
        self.assertIn(b"waffle-merge: conflict:", res.stderr); self.assertEqual((rc.board.read_bytes(), rc.settings()), (rc.board_bytes(oc), sc))
        rp = DesignRepo(self.scratch / "opt-in-placement", self.env); sp = self.install(rp)
        op, tp = {**rp.base, "probe": rp.moved_probe([3_000_000, 4_200_000])}, {**rp.base, "probe": {**rp.base["probe"], "angle": 270_000_000_000}}
        lp, rtp = rp.history(op, tp); self.assert_clean(rp, rp.merge(), lp, rtp, {**op, "probe": {**op["probe"], "angle": tp["probe"]["angle"]}}); self.assertEqual(rp.settings(), sp)
    def test_opt_in_checks_a_stack_both_branches_changed(self):
        cu = {"material": "Copper", "thickness": 35_000, "type": "Signal"}
        core = {"dielectric": "Core", "dk": "4.8", "material": "FR-4", "name": "Core", "thickness": 200_000, "type": "Dielectric"}
        inner = lambda p: {f"{p}{i}": {"kind": "layer", "id": f"{p}{i}", "order": o, "value": v} for i, (v, o) in enumerate([
            (core, "M"), ({**cu, "key": "Inner 1", "name": "L2"}, "N"), (core, "O"), ({**cu, "key": "Inner 2", "name": "L3"}, "P")])}
        r = DesignRepo(self.scratch / "opt-in-stack", self.env); self.install(r)
        o, t = {**r.base, **inner("a")}, {**r.base, **inner("b")}; l, rt = r.history(o, t); res = r.merge()
        self.assert_conflict(r, res, l, rt, o, t); self.assertIn(b"layer stack: ", res.stderr); self.assertIn(b"need a dielectric between them", res.stderr)
        r2 = DesignRepo(self.scratch / "opt-in-stack-fits", self.env); self.install(r2); top, cfg = r2.base["board/layer/3"], r2.base["board/settings"]
        flex = {"flex": True, "id": "flex", "name": "Flex", "layers": [{**cu, "key": "Top", "name": "Top Layer"}]}
        o2 = {**r2.base, top["id"]: {**top, "value": {**top["value"], "thickness": 70_000}}}
        t2 = {**r2.base, cfg["id"]: {**cfg, "value": {**cfg["value"], "stackup": {**cfg["value"]["stackup"], "substacks": [flex]}}}}
        l2, rt2 = r2.history(o2, t2); self.assert_clean(r2, r2.merge(), l2, rt2, {**t2, top["id"]: o2[top["id"]]})
if __name__ == "__main__": unittest.main(verbosity=2)
