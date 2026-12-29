#!/usr/bin/env python3
"""One list of host-message cases, run against every host implementation that can run here.

Each case in cases.json is a message with the folder before it, the expected reply and the folder
after it. The implementations are driven through the test drivers of native/tests/folder-transaction
(ROOT MANIFEST COMMAND, the request on standard input, JSON lines out):

    macos    native/macos/FolderTransactions.swift with folder-transaction/main.swift (macOS only)
    windows  native/windows/tests --folder-worker: Host.Receive on .NET 8, so its commands carry the
             page's action names
    linux    native/linux/folder_project.py through folder-transaction/linux.py (Linux or macOS)
    double   tests/support/editor-folders.cjs and WaffleBrowserProject, the browser suites' host

Every reply is a JSON line; a refusal is one with a non-empty "error". A case that fails where
baseline.json lists it is a known divergence only when the failing reply still matches the entry's
"got"; any other failure, or a listed case that now passes, fails. Cases marked "baseline": false may
never be listed. --ratchet compares cases.json and baseline.json with the merge base: no case may be
removed and no baseline or "not" entry added. Expected values come from docs/format-2.md, not a vote.

    python3 native/tests/host-conformance/run.py [--only HOSTS] [--require HOSTS]
        [--swift-driver BIN] [--windows-tests DIR] [--node NODE]
    python3 native/tests/host-conformance/run.py --ratchet [REF]
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
HOSTS = ("macos", "windows", "linux", "double")
POSIX = sys.platform.startswith("linux") or sys.platform == "darwin"
# The Windows worker answers through Host.Receive, under the page's action names.
WINDOWS_ACTIONS = {"status": "folderStatus", "conflict": "folderConflict", "resolve": "folderResolve", "read": "folderRead", "openChild": "folderOpenChild"}


def build_swift(scratch):
    if sys.platform != "darwin" or not shutil.which("xcrun"):
        return None, "Swift drivers build on macOS"
    out = scratch / "folder-transaction"
    subprocess.run(["xcrun", "swiftc", "-O", "-swift-version", "5", "-module-cache-path", str(scratch / "swift-cache"),
                    str(ROOT / "native/macos/FolderTransactions.swift"), str(ROOT / "native/tests/folder-transaction/main.swift"),
                    "-o", str(out)], check=True)
    return [str(out)], None


def build_windows(scratch, dotnet):
    if not dotnet:
        return None, "no .NET SDK (set DOTNET)"
    out = scratch / "windows-tests"
    subprocess.run([dotnet, "build", str(ROOT / "native/windows/tests"), "-c", "Release", "-o", str(out),
                    "-nologo", "-v:quiet", "-clp:NoSummary"], check=True,
                   env={**os.environ, "DOTNET_CLI_TELEMETRY_OPTOUT": "1", "DOTNET_NOLOGO": "1"})
    return [dotnet, str(out / "Waffle.Windows.Tests.dll"), "--folder-worker"], None


def drivers(args, scratch):
    """{name: (command or None, capabilities, command names, reason when unavailable)}"""
    found = {}
    full = {"create", "open", "open-readonly", "commit", "kill", "status", "conflict", "resolve", "read", "openChild"}
    if "macos" in args.only:
        swift, why = ([args.swift_driver], None) if args.swift_driver else build_swift(scratch)
        found["macos"] = (swift, full, {}, why)
    if "windows" in args.only:
        dotnet = os.environ.get("DOTNET") or shutil.which("dotnet")
        if args.windows_tests:
            win, why = [dotnet, str(Path(args.windows_tests) / "Waffle.Windows.Tests.dll"), "--folder-worker"], None
        else:
            win, why = build_windows(scratch, dotnet)
        found["windows"] = (win, full, WINDOWS_ACTIONS, why)
    # folder_project.py needs POSIX descriptors and an exclusive rename (Linux, or macOS for these drivers).
    found["linux"] = ([sys.executable, "-B", str(ROOT / "native/tests/folder-transaction/linux.py")] if POSIX else None,
                      full, {}, None if POSIX else "the Linux backend needs Linux or macOS")
    node = args.node or os.environ.get("NODE") or shutil.which("node")
    found["double"] = ([node, str(HERE / "double.cjs")] if node else None, {"create", "commit", "read"}, {},
                       None if node else "no Node")
    return {k: v for k, v in found.items() if k in args.only}


# Win32 opens a device for CON, "con .wsch" and the like; the runner must never read one.
DEVICE = re.compile(r"(?i)^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])[ .]*(\.|$)")


def digest(path):
    if os.name == "nt" and any(DEVICE.match(part) for part in path.parts):
        return None
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:  # absent, or a name this volume cannot hold
        return None


def resolve(value, base):
    """Plan rows may name their expected digest as "$current" (the bytes on disk now, or null)."""
    if isinstance(value, list):
        return [resolve(v, base) for v in value]
    if isinstance(value, dict):
        row = {k: resolve(v, base) for k, v in value.items()}
        if row.get("expected") == "$current":
            row["expected"] = digest(base / row["path"])
        return row
    return value


def subset(expected, actual):
    """Every expected key matches; null expects the key to be absent; a list matches element by element."""
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(subset(v, actual.get(k)) for k, v in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(expected) == len(actual) and all(map(subset, expected, actual))
    return expected == actual


def call(cmd, names, root, manifest, command, request, env):
    run_env = {**os.environ, "WAFFLE_PROJECT_ARCHIVE": str(ROOT / "native/project_archive.py"), **env}
    proc = subprocess.run(cmd + [str(root), manifest, names.get(command, command)], input=json.dumps(request),
                          capture_output=True, text=True, encoding="utf-8", timeout=120, env=run_env)
    # Not splitlines: U+0085 and U+2028 are text inside a line.
    lines = [json.loads(line) for line in proc.stdout.split("\n") if line.startswith("{")]
    errors = [r["error"] for r in lines if isinstance(r.get("error"), str) and r["error"]]
    return proc, lines, errors[0] if errors else None


def run_step(cmd, names, case_dir, step):
    """None when the step meets its expectation, else (outcome or None, message)."""
    command = step["command"]
    if command == "write":
        for rel, text in step["files"].items():
            (case_dir / rel).parent.mkdir(parents=True, exist_ok=True)
            (case_dir / rel).write_bytes(text.encode("utf-8"))
        return None
    chosen = step.get("selection") or step["root"]
    root = Path(case_dir.anchor) if chosen == "/" else case_dir / chosen  # "/": the volume's root, as a drive root
    manifest = step.get("manifest", "Project.waffle")
    request = resolve(step.get("request", {}), root)
    if command == "resolve":
        # The page resolves the transaction its conflict review shows, choosing one side for every member.
        _, review, _ = call(cmd, names, root, manifest, "conflict", {}, {})
        review = review[0] if review else {}
        request = {"transaction": review.get("transaction"),
                   "choices": [{"path": r.get("path"), "current": r.get("current"), "use": step["use"]}
                               for r in review.get("plan", [])]}
    proc, lines, error = call(cmd, names, root, manifest, command, request, step.get("env", {}))
    if not lines:
        return None, f"{command}: no reply (exit {proc.returncode}) {proc.stderr.strip()[-300:]}"
    if command in ("commit", "resolve"):
        outcome = {"saved": any(r.get("saved") is True for r in lines), "state": lines[-1].get("state"), "error": error}
    else:
        outcome = {"ok": proc.returncode == 0 and error is None, "result": lines[0], "error": error}
    want = step.get("expect", {})
    missing = [k for k in step.get("has", []) if outcome.get("result", {}).get(k) in (None, "")]
    refused = want.get("ok") is False or want.get("saved") is False
    if not subset(want, outcome) or missing or (refused and error is None):
        why = f"lacks {missing}" if missing else "refused without an error" if subset(want, outcome) else ""
        return outcome, (f"{command}: expected {json.dumps(want, ensure_ascii=False)}{' ' + why if why else ''}, "
                         f"got {json.dumps(outcome, ensure_ascii=False)[:300]}")
    return None


def check_after(case_dir, after):
    for rel, want in after.items():
        target = case_dir / rel
        if want is None and digest(target) is not None:
            return f"{rel} exists"
        if isinstance(want, list) and (not target.is_dir() or sorted(os.listdir(target)) != sorted(want)):
            return f"{rel} holds {sorted(os.listdir(target)) if target.is_dir() else 'nothing'}, expected {want}"
        if isinstance(want, str) and (not target.is_file() or target.read_bytes() != want.encode("utf-8")):
            return f"{rel} differs"
    return None


def run_case(case, cmd, names, scratch):
    """None when the case passes, else (failing outcome or None, message)."""
    case_dir = Path(tempfile.mkdtemp(dir=scratch, prefix="case-"))
    try:
        for rel, text in case.get("before", {}).items():
            (case_dir / rel).parent.mkdir(parents=True, exist_ok=True)
            if rel.endswith("/"):
                (case_dir / rel).mkdir(exist_ok=True)
            else:
                (case_dir / rel).write_bytes(text.encode("utf-8"))
        for rel, target in case.get("symlinks", {}).items():
            link = case_dir / rel
            link.parent.mkdir(parents=True, exist_ok=True)
            resolved = (link.parent / target).resolve()
            os.symlink(target, link, target_is_directory=resolved.is_dir())
        for rel, target in case.get("hardlinks", {}).items():
            link = case_dir / rel
            link.parent.mkdir(parents=True, exist_ok=True)
            os.link(case_dir / target, link)
        for private in case_dir.glob("*/.waffle/**/"):  # a journal is its user's alone, as the hosts create it
            private.chmod(0o700)
        for step in case["steps"]:
            failure = run_step(cmd, names, case_dir, step)
            if failure:
                return failure
        message = check_after(case_dir, case.get("after", {}))
        return (None, "after: " + message) if message else None
    finally:
        shutil.rmtree(case_dir, ignore_errors=True)


def case_sensitive(scratch):
    probe = Path(tempfile.mkdtemp(dir=scratch, prefix="Case-"))
    try:
        return not Path(str(probe).replace("Case-", "case-")).exists()
    finally:
        probe.rmdir()


def keeps_trailing_dot(scratch):
    probe = Path(tempfile.mkdtemp(dir=scratch))
    try:
        (probe / "Dot.").mkdir()
        return os.listdir(probe) == ["Dot."]
    finally:
        shutil.rmtree(probe)


def supports_symlinks(scratch):
    probe = Path(tempfile.mkdtemp(dir=scratch))
    try:
        (probe / "a").write_bytes(b"x")
        os.symlink("a", probe / "b")
        return (probe / "b").is_symlink()
    except OSError:
        return False
    finally:
        shutil.rmtree(probe)


def supports_hardlinks(scratch):
    probe = Path(tempfile.mkdtemp(dir=scratch))
    try:
        (probe / "a").write_bytes(b"x")
        os.link(probe / "a", probe / "b")
        return os.stat(probe / "a").st_nlink == 2
    except OSError:
        return False
    finally:
        shutil.rmtree(probe)


def checked(cases, baseline):
    """The problems in cases.json and baseline.json themselves: stale keys, reasons missing, forbidden entries."""
    ids, problems = {c["id"] for c in cases}, []
    if len(ids) != len(cases):
        problems.append("cases.json repeats a case id")
    for case in cases:
        for host, why in case.get("not", {}).items():
            if host not in HOSTS or not isinstance(why, str) or not why.strip():
                problems.append(f"{case['id']}: \"not\" needs a known host and a reason ({host})")
    for cid, hosts in baseline.items():
        case = next((c for c in cases if c["id"] == cid), None)
        if case is None:
            problems.append(f"baseline.json lists {cid}, which is not a case")
            continue
        if case.get("baseline") is False:
            problems.append(f"baseline.json lists {cid}, which must pass everywhere")
        for host, entry in hosts.items():
            if host not in HOSTS or not isinstance(entry, dict) or not str(entry.get("why", "")).strip() or \
                    not isinstance(entry.get("got"), dict) or not entry["got"]:
                problems.append(f"baseline.json {cid} {host}: needs a known host, a \"why\" and the \"got\" it fails with")
    return problems


def git_json(ref, name):
    rel = (HERE / name).relative_to(ROOT).as_posix()
    shown = subprocess.run(["git", "show", f"{ref}:{rel}"], cwd=ROOT, capture_output=True, encoding="utf-8")
    return json.loads(shown.stdout) if shown.returncode == 0 else None


def ratchet(ref):
    """Compared with REF (default: the merge base with origin/main): cases only grow, exemptions only shrink."""
    if ref is None:
        base = subprocess.run(["git", "merge-base", "HEAD", "origin/main"], cwd=ROOT, capture_output=True, text=True)
        if base.returncode != 0:
            print("SKIP  host conformance ratchet: this checkout has no merge base with origin/main")
            return 0
        ref = base.stdout.strip()
    cases, baseline = (json.loads((HERE / n).read_text(encoding="utf-8")) for n in ("cases.json", "baseline.json"))
    old_cases, old_baseline = git_json(ref, "cases.json"), git_json(ref, "baseline.json")
    if old_cases is None or old_baseline is None:
        print(f"host conformance ratchet: no suite at {ref[:12]}")
        return 0

    def exempt(case_list):
        return {(c["id"], h) for c in case_list for h in c.get("not", {})}

    def listed(known):
        return {(cid, h) for cid, hosts in known["cases"].items() for h in hosts}
    problems = [f"case {cid} was removed" for cid in sorted({c["id"] for c in old_cases} - {c["id"] for c in cases})]
    problems += [f"\"not\" gained {cid} {h}" for cid, h in sorted(exempt(cases) - exempt(old_cases))]
    problems += [f"baseline.json gained {cid} {h}" for cid, h in sorted(listed(baseline) - listed(old_baseline))]
    problems += [f"baseline.json gained interface gap: {g}" for g in sorted(set(baseline["interface"]) - set(old_baseline["interface"]))]
    for line in problems:
        print("FAIL  " + line)
    print(f"host conformance ratchet against {ref[:12]}: {len(cases)} cases, {len(problems)} problems")
    return 1 if problems else 0


def main():
    parser = argparse.ArgumentParser()
    hosts = lambda s: set(s.split(",")) if set(s.split(",")) <= set(HOSTS) else parser.error(f"hosts are {HOSTS}")  # noqa: E731
    parser.add_argument("--only", type=hosts, default=set(HOSTS))
    parser.add_argument("--require", type=hosts, default=set(), help="fail when one of these cannot run here")
    parser.add_argument("--swift-driver")
    parser.add_argument("--windows-tests")
    parser.add_argument("--node")
    parser.add_argument("--ratchet", nargs="?", const="", metavar="REF")
    args = parser.parse_args()
    if args.ratchet is not None:
        return ratchet(args.ratchet or None)
    cases = json.loads((HERE / "cases.json").read_text(encoding="utf-8"))
    known = json.loads((HERE / "baseline.json").read_text(encoding="utf-8"))["cases"]
    failed, counts = checked(cases, known), {"pass": 0, "known": 0, "n/a": 0, "not": 0}
    failed += [f"{name} is required but excluded by --only" for name in sorted(args.require - args.only)]
    scratch = Path(tempfile.mkdtemp(prefix="waffle-host-conformance-")).resolve()  # /var is a link on macOS
    try:
        volume = {name for name, probe in (("case-sensitive", case_sensitive), ("trailing-dot", keeps_trailing_dot),
                                           ("symlinks", supports_symlinks), ("hardlinks", supports_hardlinks)) if probe(scratch)}
        for name, (cmd, can, names, why) in drivers(args, scratch).items():
            if cmd is None:
                (failed.append if name in args.require else print)(f"SKIP  {name}: {why}" if name not in args.require
                                                                    else f"{name} is required but cannot run: {why}")
                continue
            chosen = []
            for case in cases:
                needs = {s["command"] for s in case["steps"] if s["command"] != "write"} | ({"kill"} if any(
                    "WAFFLE_FOLDER_KILL" in s.get("env", {}) for s in case["steps"]) else set())
                if name in case.get("not", {}):
                    counts["not"] += 1
                elif not needs <= can or not set(case.get("requires", [])) <= volume:
                    counts["n/a"] += 1
                else:
                    chosen.append(case)
            # Each case has its own folder and processes, so they run side by side.
            with ThreadPoolExecutor(min(8, os.cpu_count() or 1)) as pool:
                failures = list(pool.map(lambda case: run_case(case, cmd, names, scratch), chosen))
            for case, failure in zip(chosen, failures):
                listed = known.get(case["id"], {}).get(name)
                if failure and listed and failure[0] is not None and subset(listed["got"], failure[0]):
                    counts["known"] += 1
                    print(f"KNOWN {name:8} {case['id']}: {listed['why']}")
                elif failure:
                    failed.append(f"{name} {case['id']}: {failure[1]}" + (" (baseline.json expects a different failure: "
                                                                          f"{json.dumps(listed['got'])})" if listed else ""))
                elif listed:
                    failed.append(f"{name} {case['id']}: passes now; remove it from baseline.json")
                else:
                    counts["pass"] += 1
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    for line in failed:
        print("FAIL  " + line)
    print(f"host conformance: {len(cases)} cases; {counts['pass']} passed, {counts['known']} known divergences, "
          f"{counts['not']} exempt (\"not\"), {counts['n/a']} not applicable here, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
