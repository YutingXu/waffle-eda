#!/usr/bin/env python3
"""Run tsc over the checked files and judge the result against types/baseline.json, then over
every script in app/ and mcp/ for undefined names.

    python3 types/typecheck.py TSC [--update]

TSC is the command that runs TypeScript's compiler (scripts/typecheck.sh finds or installs it).
Nothing is written into the repository: the generated module member lists
(types/gen-globals.py) and the tsconfig that adds them go to a temporary folder.

types/baseline.json is the ratchet:
  checked       the files under type checking. The list may only grow.
  expected      per file, per error code: how many errors are tolerated. Counts may only fall.
                These are known false positives of checking untyped JavaScript (an eager
                module cannot carry JSDoc) and things judged not worth a code change; each
                file's "why" says which.
  ignoredCodes  error codes never counted, with the reason.

The second pass is no ratchet. A name that is not declared in its scope, or is read before it is
initialised, stops the code that reads it, so none is allowed in any script, whatever the
baseline says. HOST_NAMES lists what a host supplies. A member that a module does not export reads as
undefined, so none of those is allowed either. Only a plain module counts, through whatever variable it
is read: not a union, not a module that gen-globals.py cannot read.

The check fails when:
  * a script reads an undefined name, or a member its module does not export (also under --update);
  * tsc stops before it checks names, as it does for all files when one does not parse (also under
    --update, which then writes nothing);
  * a checked file has more errors of a code than `expected` allows (a new error);
  * types/tsconfig.json "files" and baseline "checked" differ;
  * tests/types-model.py finds model.d.ts out of step with app/model.js or the JSON schema;
  * compared with the baseline at git REF (TYPECHECK_BASE_REF, default HEAD; skipped when git
    or the file at REF is unavailable), a file left `checked` or an `expected` count grew.
It prints a note when a file has fewer errors than expected, so the count can be lowered, and
when a global is missing from types/globals.d.ts (the generated file declares it meanwhile).
--update rewrites `expected` to the current counts (it never removes a checked file); use it
only after reading every new error.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TYPES = os.path.join(ROOT, "types")
BASELINE = os.path.join(TYPES, "baseline.json")
TSCONFIG = os.path.join(TYPES, "tsconfig.json")
ERROR = re.compile(r'^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$')
# How tsc words "no such name": plain, with a suggestion (another name, a library, Node, a test
# runner, jQuery, Bun, a class member), a shorthand property, a name that is only a type.
UNDECLARED = {"TS2304", "TS2552", "TS2583", "TS2591", "TS2592", "TS2593", "TS2868", "TS2662", "TS2663", "TS18004", "TS2693"}
# A let, const or class read before its declaration or before a value is assigned, and a parameter
# default that reads its own or a later parameter.
UNDEFINED = UNDECLARED | {"TS2448", "TS2449", "TS2454", "TS2372", "TS2373"}
# "Property 'x' does not exist on type 'WaffleModule_WaffleRooms'". What the native bridge offers differs by host.
MISSING_MEMBER = re.compile(r"error TS(?:2339|2551): Property '.*' does not exist on type '(?:WaffleModule_\w+|(?!WaffleHostAPI)Waffle\w+API)'")
# Names a host supplies, by the scripts that run in it. They are kept out of the declarations so
# that a common word such as `load` stays an error everywhere else.
HOST_NAMES = {
    # The File System Access API (Chromium). The app offers these only where they exist.
    "app/": {"showDirectoryPicker", "showOpenFilePicker"},
    # extensions/spice/vendor.js sets it where it is loaded. The caller tests for it first.
    "app/packages/spice/spice-import-ui.js": {"WaffleSpiceVendor"},
    # A top-level function of thermal.js, which the worker loads with importScripts.
    "app/packages/thermal/thermal-worker.js": {"WaffleThermalCore"},
    # Node, and the entry points that board-runner.js and headless.js set on globalThis.
    "mcp/": {"Buffer", "__dirname", "__filename", "global", "process", "setImmediate",
             "node:child_process", "node:crypto", "node:fs", "node:module", "node:path", "node:vm",
             "WaffleBoardReport", "WaffleHeadless"},
    # The shell functions of JavaScriptCore's jsc helper.
    "mcp/jsc-worker.js": {"gc", "load", "readFile", "readline", "writeFile"},
}


def load_jsonc(path):
    text = open(path, encoding="utf-8").read()
    # tsconfig allows // comments; strip them outside strings.
    out, i, n, in_str = [], 0, len(text), False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\":
                out.append(text[i + 1]); i += 2; continue
            if c == '"':
                in_str = False
        elif c == '"':
            in_str = True; out.append(c)
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                i += 1
            continue
        else:
            out.append(c)
        i += 1
    return json.loads("".join(out))


def baseline_at(ref):
    try:
        out = subprocess.run(["git", "-C", ROOT, "show", f"{ref}:types/baseline.json"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    try:
        return json.loads(out.stdout)
    except ValueError:
        return None


def scripts():
    """Every script in app/ and mcp/, generated ones too, without vendored code."""
    found = []
    for top in ("app", "mcp"):
        for folder, dirs, names in os.walk(os.path.join(ROOT, top)):
            dirs[:] = [d for d in dirs if d not in ("vendor", "pdfjs", "node_modules")]
            found += [os.path.relpath(os.path.join(folder, n), ROOT).replace(os.sep, "/") for n in names if n.endswith((".js", ".mjs", ".cjs"))]
    return sorted(found)


def run_tsc(tsc, tmp, files, options):
    """([(path, line, code, text)], why tsc itself failed or None, seconds). The text keeps the indented detail lines."""
    conf_path = os.path.join(tmp, "tsconfig.json")
    with open(conf_path, "w") as f:
        json.dump({"extends": TSCONFIG, "compilerOptions": options, "files": [os.path.join(ROOT, p) for p in files]}, f)
    t0 = time.time()
    run = subprocess.run(tsc + ["-p", conf_path, "--pretty", "false"], capture_output=True, text=True, cwd=ROOT)
    elapsed = time.time() - t0
    output = run.stdout + run.stderr
    reports = []
    for line in output.splitlines():
        m = ERROR.match(line)
        if m:
            reports.append((os.path.relpath(os.path.join(ROOT, m.group(1)), ROOT), int(m.group(2)), m.group(4), line.replace(ROOT + os.sep, "")))
        elif line.startswith(" ") and reports:
            reports[-1] = (*reports[-1][:3], reports[-1][3] + "\n" + line)
    failed = run.returncode not in (0, 1, 2) or (run.returncode and not reports)
    return reports, f"tsc failed to run (exit {run.returncode}):\n" + output[-3000:] if failed else None, elapsed


def from_host(path, code, text):
    if code not in UNDECLARED:
        return False
    name = re.search(r"'([^']+)'", text).group(1)
    return any(path.startswith(where) and name in names for where, names in HOST_NAMES.items())


def main():
    args = sys.argv[1:]
    update = "--update" in args
    args = [a for a in args if a != "--update"]
    if len(args) != 1:
        sys.exit(__doc__)
    tsc = shlex.split(args[0])
    base = json.load(open(BASELINE, encoding="utf-8"))
    checked = base["checked"]
    expected = base.get("expected", {})
    ignored = set(base.get("ignoredCodes", {}))
    problems, notes = [], []

    # tsconfig "files" must name exactly the checked files (plus the declaration files).
    cfg = load_jsonc(TSCONFIG)
    listed = [os.path.normpath(os.path.join("types", f)) for f in cfg.get("files", [])]
    js = sorted(f for f in listed if not f.endswith(".d.ts"))
    if js != sorted(checked):
        problems.append("types/tsconfig.json \"files\" and types/baseline.json \"checked\" differ: "
                        f"only in tsconfig {sorted(set(js) - set(checked))}, only in baseline {sorted(set(checked) - set(js))}")
    dts = [f for f in listed if f.endswith(".d.ts")]
    for f in dts:
        if not os.path.exists(os.path.join(ROOT, f)):
            problems.append(f"{f} is listed but does not exist")
    # A module that was deleted (or merged into another) cannot be checked; that is not a regression.
    gone = [f for f in checked if not os.path.exists(os.path.join(ROOT, f))]
    if gone:
        notes.append("checked files that no longer exist (remove them from types/baseline.json and types/tsconfig.json): " + ", ".join(gone))
    present = [f for f in checked if f not in gone]

    model = subprocess.run([sys.executable, os.path.join(ROOT, "tests", "maintenance", "types-model.py")], capture_output=True, text=True)
    if model.returncode != 0:
        problems.append("tests/maintenance/types-model.py (model.d.ts vs model.js and the JSON schema):\n" + (model.stdout + model.stderr).strip())

    gen = subprocess.run([sys.executable, os.path.join(TYPES, "gen-globals.py"), "--check"], capture_output=True, text=True)
    if gen.returncode != 0:
        # Not a failure: the generated file declares them. A new module should still get its line.
        notes.append("globals not yet in types/globals.d.ts (run python3 types/gen-globals.py --add):\n  " +
                     gen.stdout.strip().replace("\n", "\n  "))

    # The ratchet against the committed baseline.
    ref = os.environ.get("TYPECHECK_BASE_REF", "HEAD")
    old = baseline_at(ref)
    if old is None:
        notes.append(f"ratchet: no types/baseline.json at {ref} (or no git); list and counts not compared")
    else:
        relocated = base.get("sourceRelocations", {})
        old["checked"] = [relocated.get(path, path) for path in old.get("checked", [])]
        old["expected"] = {relocated.get(path, path): counts for path, counts in old.get("expected", {}).items()}
        dropped = sorted(f for f in set(old.get("checked", [])) - set(checked) if os.path.exists(os.path.join(ROOT, f)))
        if dropped:
            problems.append(f"files left the checked list (compared with {ref}): {dropped}. The list may only grow.")
        for f, codes in expected.items():
            for code, n in codes.items():
                if isinstance(n, int) and n > old.get("expected", {}).get(f, {}).get(code, 0) and f in old.get("checked", []):
                    problems.append(f"{f}: expected {code} count grew from {old.get('expected', {}).get(f, {}).get(code, 0)} to {n} "
                                    f"(compared with {ref}). Fix the new errors instead.")

    with tempfile.TemporaryDirectory(prefix="atrium-types.") as tmp:
        gen_path = os.path.join(tmp, "globals.gen.d.ts")
        subprocess.run([sys.executable, os.path.join(TYPES, "gen-globals.py"), gen_path], check=True)
        reports, failed, elapsed = run_tsc(tsc, tmp, dts + [gen_path] + present, {})
        # Each script is a module here, so what one file declares is unknown in the next, as in a worker or a
        # headless runner that loads its own subset. TS2454 needs the null checks.
        named = scripts()
        # tsc checks no names at all when any file does not parse. Its report on this file shows that it did.
        probe = os.path.join(tmp, "probe.js")
        with open(probe, "w") as f:
            f.write("undeclaredProbe;\n")
        name_reports, names_failed, names_elapsed = run_tsc(tsc, tmp, dts + [gen_path, probe] + named, {"moduleDetection": "force", "strictNullChecks": True})
        gen_lines = open(gen_path, encoding="utf-8").read().splitlines()
    if not names_failed and not any("'undeclaredProbe'" in text for *_, text in name_reports):
        names_failed = "tsc stopped before it checked any script for undefined names:\n  " + "\n  ".join(text for *_, text in name_reports[:40])
    stopped = [f for f in (failed, names_failed) if f]
    problems += stopped
    undefined = [text for path, _, code, text in name_reports if code in UNDEFINED and path in named and not from_host(path, code, text)]
    dead = [text for path, _, _, text in name_reports if path in named and MISSING_MEMBER.search(text)]
    if dead:
        problems.append(f"{len(dead)} read(s) of a member that its module does not export:\n  " + "\n  ".join(dead))
    if undefined:
        problems.append(f"{len(undefined)} undefined name(s). None is allowed; a name that a host supplies goes in HOST_NAMES (types/typecheck.py):\n  " +
                        "\n  ".join(undefined))

    errors = defaultdict(Counter)
    lines_by_file = defaultdict(list)
    for path, n, code, text in reports:
        if code in ignored or (code in UNDEFINED and path in named):
            continue
        if path.endswith("globals.gen.d.ts"):
            path = "types/gen-globals.py output"
            text = f"generated line {n}: {text.split(code + ': ', 1)[1]}\n    " + "\n    ".join(gen_lines[max(0, n - 2):n + 1])
        errors[path][code] += 1
        lines_by_file[(path, code)].append(text)

    new_expected = {}
    for path in sorted(set(errors) | set(expected)):
        allowed = expected.get(path, {})
        for code in sorted(set(errors.get(path, {})) | set(k for k in allowed if k.startswith("TS"))):
            have, ok = errors.get(path, Counter())[code], allowed.get(code, 0)
            if have:
                new_expected.setdefault(path, {})[code] = have
            if path not in checked and have:
                problems.append(f"{path}: {have} {code} error(s) in a declaration file:\n  " +
                                "\n  ".join(lines_by_file[(path, code)][:20]))
            elif have > ok:
                problems.append(f"{path}: {have} {code} error(s), {ok} expected:\n  " + "\n  ".join(lines_by_file[(path, code)][:40]))
            elif have < ok:
                notes.append(f"{path}: {code} now {have}, baseline allows {ok}; lower it in types/baseline.json")
        if path in expected and "why" in expected[path]:
            new_expected.setdefault(path, {})["why"] = expected[path]["why"]

    if update and not stopped:
        base["expected"] = {k: v for k, v in sorted(new_expected.items()) if k in checked and any(c.startswith("TS") for c in v)}
        with open(BASELINE, "w", encoding="utf-8") as f:
            json.dump(base, f, indent=2)
            f.write("\n")
        print("typecheck: wrote types/baseline.json expected counts")

    total = sum(sum(c.values()) for c in errors.values())
    lines = sum(sum(1 for _ in open(os.path.join(ROOT, f), encoding="utf-8")) for f in present)
    for n in notes:
        print("note: " + n)
    for p in problems:
        print("FAIL  " + p)
    print(f"typecheck: {len(present)} files ({lines} lines) checked in {elapsed:.1f}s; {total} known error(s) within the baseline; "
          f"{len(named)} scripts read no undefined name or missing member ({names_elapsed:.1f}s)"
          if not problems else f"typecheck: {len(problems)} problem(s)")
    sys.exit(1 if undefined or dead or stopped or (problems and not update) else 0)


if __name__ == "__main__":
    main()
