#!/usr/bin/env python3
"""One list of host-message cases, run against every host implementation that can run here.

Each case in cases.json is a message with the folder before it, the expected reply and the folder
after it. The implementations are driven through the test drivers of native/tests/folder-transaction
(ROOT MANIFEST COMMAND, the request on standard input, JSON lines out):

    macos    native/macos/FolderTransactions.swift with folder-transaction/main.swift (macOS only)
    windows  native/windows/tests --folder-worker: Host.Receive and FolderProject on .NET 8
    linux    native/linux/folder_project.py through folder-transaction/linux.py (Linux or macOS)
    double   tests/support/editor-folders.cjs and WaffleBrowserProject, the browser suites' host

A case that fails where baseline.json lists it is a known divergence; the list may only shrink, so a
listed case that now passes fails too. Expected values come from docs/format-2.md, not from a vote.

    python3 native/tests/host-conformance/run.py [--only macos,windows,linux,double]
        [--swift-driver BIN] [--windows-tests DIR] [--node NODE]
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
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
POSIX = sys.platform.startswith("linux") or sys.platform == "darwin"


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
    """{name: (command or None, capabilities, reason when unavailable)}"""
    found = {}
    swift, why = ([args.swift_driver], None) if args.swift_driver else build_swift(scratch)
    found["macos"] = (swift, {"create", "open", "commit", "kill"}, why)
    dotnet = os.environ.get("DOTNET") or shutil.which("dotnet")
    if args.windows_tests:
        win, why = [dotnet, str(Path(args.windows_tests) / "Waffle.Windows.Tests.dll"), "--folder-worker"], None
    else:
        win, why = build_windows(scratch, dotnet)
    found["windows"] = (win, {"create", "open", "commit", "kill"}, why)
    # folder_project.py needs POSIX descriptors and an exclusive rename (Linux, or macOS for these drivers).
    found["linux"] = ([sys.executable, "-B", str(ROOT / "native/tests/folder-transaction/linux.py")] if POSIX else None,
                      {"create", "open", "commit", "kill"}, None if POSIX else "the Linux backend needs Linux or macOS")
    node = args.node or os.environ.get("NODE") or shutil.which("node")
    found["double"] = ([node, str(HERE / "double.cjs")] if node else None, {"create", "commit"}, None if node else "no Node")
    return {k: v for k, v in found.items() if not args.only or k in args.only}


# Win32 opens a device for CON, "con .wsch" and the like; the runner must never read one.
DEVICE = re.compile(r"(?i)^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])[ .]*(\.|$)")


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
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(subset(v, actual.get(k)) for k, v in expected.items())
    return expected == actual


def run_step(cmd, case_dir, step):
    command = step["command"]
    if command == "write":
        for rel, text in step["files"].items():
            (case_dir / rel).parent.mkdir(parents=True, exist_ok=True)
            (case_dir / rel).write_text(text, encoding="utf-8")
        return None
    root = case_dir / (step.get("selection") or step["root"])
    request = resolve(step.get("request", {}), root)
    proc = subprocess.run(cmd + [str(root), step.get("manifest", "Project.waffle"), command], input=json.dumps(request),
                          capture_output=True, text=True, timeout=120, env={**os.environ, **step.get("env", {})})
    lines = [json.loads(line) for line in proc.stdout.split("\n") if line.startswith("{")]  # not splitlines: U+0085 and U+2028 are text
    if command == "commit":
        outcome = {"saved": any(r.get("saved") is True for r in lines), "state": lines[-1].get("state") if lines else None}
    else:
        result = lines[0] if lines else {}
        outcome = {"ok": proc.returncode == 0 and "error" not in result, "result": result}
    want = step.get("expect", {})
    if not subset(want, outcome):
        return f"{command}: expected {json.dumps(want, ensure_ascii=False)}, got {json.dumps(outcome, ensure_ascii=False)[:300]}" + (
            f" stderr: {proc.stderr.strip()[-300:]}" if proc.stderr.strip() and not lines else "")
    return None


def check_after(case_dir, after):
    for rel, want in after.items():
        target = case_dir / rel
        if want is None and digest(target) is not None:
            return f"{rel} exists"
        if want is True and not target.is_dir():
            return f"{rel} is not a folder"
        if isinstance(want, list) and (not target.is_dir() or sorted(os.listdir(target)) != sorted(want)):
            return f"{rel} holds {sorted(os.listdir(target)) if target.is_dir() else 'nothing'}, expected {want}"
        if isinstance(want, str) and (not target.is_file() or target.read_text(encoding="utf-8") != want):
            return f"{rel} differs"
    return None


def run_case(case, cmd, scratch):
    case_dir = Path(tempfile.mkdtemp(dir=scratch, prefix="case-"))
    try:
        for rel, text in case.get("before", {}).items():
            (case_dir / rel).parent.mkdir(parents=True, exist_ok=True)
            if rel.endswith("/"):
                (case_dir / rel).mkdir(exist_ok=True)
            else:
                (case_dir / rel).write_text(text, encoding="utf-8")
        for step in case["steps"]:
            failure = run_step(cmd, case_dir, step)
            if failure:
                return failure
        return check_after(case_dir, case.get("after", {}))
    finally:
        shutil.rmtree(case_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", type=lambda s: set(s.split(",")))
    parser.add_argument("--swift-driver")
    parser.add_argument("--windows-tests")
    parser.add_argument("--node")
    args = parser.parse_args()
    cases = json.loads((HERE / "cases.json").read_text(encoding="utf-8"))
    known = json.loads((HERE / "baseline.json").read_text(encoding="utf-8"))["cases"]
    failed, counts = [], {}
    scratch = Path(tempfile.mkdtemp(prefix="waffle-host-conformance-")).resolve()  # /var is a link on macOS
    try:
        for name, (cmd, can, why) in drivers(args, scratch).items():
            if cmd is None:
                print(f"SKIP  {name}: {why}")
                continue
            for case in cases:
                needs = {s["command"] for s in case["steps"] if s["command"] != "write"} | ({"kill"} if any(
                    "WAFFLE_FOLDER_KILL" in s.get("env", {}) for s in case["steps"]) else set())
                listed = known.get(case["id"], {}).get(name)
                if not needs <= can or name in case.get("not", {}):
                    counts["n/a"] = counts.get("n/a", 0) + 1
                    continue
                failure = run_case(case, cmd, scratch)
                if failure and listed:
                    counts["known"] = counts.get("known", 0) + 1
                    print(f"KNOWN {name:8} {case['id']}: {listed}")
                elif failure:
                    failed.append(f"{name} {case['id']}: {failure}")
                elif listed:
                    failed.append(f"{name} {case['id']}: passes now; remove it from baseline.json")
                else:
                    counts["pass"] = counts.get("pass", 0) + 1
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    for line in failed:
        print("FAIL  " + line)
    print(f"host conformance: {counts.get('pass', 0)} passed, {counts.get('known', 0)} known divergences, "
          f"{counts.get('n/a', 0)} not applicable here, {len(failed)} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
