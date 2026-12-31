#!/usr/bin/env python3
"""Fail when a suite under tests/ is run by no CI entry point.

A suite is a .py, .js, .cjs or .mjs file under tests/ outside a support or fixtures folder that is not in
tests/maintenance/async-suites.py's NOT_SUITES and that no other file loads as a module (require or import).
It runs in CI when the CI entry points reach it: scripts/ci-local.sh, scripts/ci-linux.sh, scripts/ci/* and
.github/workflows/*, following every path they name into scripts/, tests/ and native/tests/, then every path
those files name or load. Once the entry points reach scripts/test-jsc.sh or scripts/ci/node-suites.sh, the
standalone suites of tests/support/suite-paths.py are reached too, except those the Linux node step leaves
out with SKIP= and names nowhere. Maintenance lints read the files they name as data, so only their imports count.
A suite that is run only by hand goes in MANUAL with the reason.
Each group of tests/integration-browser.cjs must also be in exactly one job of ci.yml.
"""
import argparse
import os
import re
import runpy
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
ENTRY_POINTS = ("scripts/ci-local.sh", "scripts/ci-linux.sh", "scripts/ci/", ".github/workflows/")
FOLLOW = ("scripts/", "tests/", "native/tests/", ".github/")
DISCOVERY = {"scripts/test-jsc.sh", "scripts/ci/node-suites.sh"}
DATA_READERS = "tests/maintenance/"
INDEX = "tests/support/suite-paths.tsv"  # the old and new path of every suite: naming one there runs nothing
# Browser suites the Linux browser step (CHROME=/usr/local/bin/chromium-ci) cannot run as they are.
CHANNEL = "launches Chrome by channel and ignores CHROME, which the Linux browser image sets; passes on macOS by hand"
UNRUN = "left out of the Node step with SKIP=, and no browser step has it yet; passes on macOS by hand"
# Suites (or folders of them) that no CI step runs, each with the reason.
MANUAL = {
    "tests/altium-fidelity/body-models.cjs": "reads the Altium corpus that tests/altium-fidelity/fetch.py downloads",
    "tests/altium-wine/": "drives Altium Designer under Wine on a Mac that has it installed",
    "tests/automation/browser-butter-ai-ui.cjs": "left out of the Node step with SKIP=, and no browser step has it yet; fails at times by hand",
    "tests/automation/browser-butter-ai.cjs": UNRUN,
    "tests/automation/browser-butter-macros-ui.cjs": UNRUN,
    "tests/automation/butter-macros-browser.cjs": UNRUN,
    "tests/automation/mcp_headless_performance.py": "measures the headless engine on the dense board; budgets nothing",
    "tests/canvas/browser-minimap-projection.js": CHANNEL,
    "tests/canvas/canvas-damage.js": "page script of canvas-damage.html, which tests/canvas/browser-damage-pages.cjs opens",
    "tests/canvas/minimap-damage.js": "page script of minimap-damage.html, which tests/canvas/browser-damage-pages.cjs opens",
    "tests/checks/browser-butter-query-ui.cjs": UNRUN,
    "tests/checks/browser-query-fields.js": CHANNEL,
    "tests/connection-preview/corpus.cjs": "reads exported .waffle snapshots outside the checkout",
    "tests/connection-preview/perf.cjs": "measures input and compositor timing; budgets nothing",
    "tests/editor/browser-numeric-fields.js": CHANNEL,
    "tests/editor/browser-numeric-table-targets.js": CHANNEL,
    "tests/editor/browser-palette-notebook.js": CHANNEL,
    "tests/editor/welcome-browser.py": "needs Python Playwright, which no CI image installs",
    "tests/fixed-placement-routing/": "offline routing corpus; needs the caches tests/fixed-placement-routing/fetch.cjs prepares",
    "tests/formats/altium-copy-interop.py": "needs olefile and exported Altium copies outside the checkout",
    "tests/formats/browser-frame-conversion.js": CHANNEL,
    "tests/formats/format-2-model-worker.js": "page function for browser and WebView QA by hand",
    "tests/formats/odb-reference-altium.py": "downloads the author's reference ODB++ and IPC-D-356A",
    "tests/formats/odb-reference-kicad.py": "downloads the author's reference fabrication data",
    "tests/history/browser-review-notes.js": CHANNEL,
    "tests/history/mcp_review_performance.py": "measures cold and paged MCP review; budgets nothing",
    "tests/motion/browser.cjs": CHANNEL,
    "tests/motion/clock-bench.cjs": "measures the frame dispatcher at 60 and 120 Hz; budgets nothing",
    "tests/motion/policy-browser.cjs": CHANNEL,
    "tests/notebook/browser-calculation-sheet.js": CHANNEL,
    "tests/notebook/browser-datasheets.js": CHANNEL,
    "tests/notebook/browser-math.js": CHANNEL,
    "tests/notebook/browser-sheet-widgets.js": CHANNEL,
    "tests/notebook/browser-widget-bindings.js": CHANNEL,
    "tests/notebook/image-drop-browser.cjs": CHANNEL,
    "tests/notebook/ink-browser.cjs": CHANNEL,
    "tests/notebook/math-pdf-independent.py": "needs pypdf, pypdfium2, resvg-py, Pillow and fontTools",
    "tests/notebook/math-sheet-performance.cjs": CHANNEL,
    "tests/notebook/review-foreign.cjs": CHANNEL,
    "tests/notebook/review-pan.cjs": CHANNEL,
    "tests/notebook/review-peers.cjs": CHANNEL,
    "tests/notebook/sketch-hold-roundtrip.cjs": CHANNEL,
    "tests/pcb/browser-board-connectivity-lazy.cjs": CHANNEL,
    "tests/pcb/browser-plane-planner-lazy.cjs": CHANNEL,
    "tests/pcb/pcb-pours-interop.py": "needs olefile and a pcb-pours.cjs --fixtures dump",
    "tests/project/browser-butter-links-ui.cjs": UNRUN,
    "tests/real-design-tour/": "tours licensed cached designs in the shipping macOS app",
    "tests/real-history/": "compares pinned public Git histories that tests/real-history/fetch.py prepares",
    "tests/real-repos/": "clones public design repositories",
    "tests/schematic/sch-wiring-interop.py": "needs olefile (through tests/formats/altium-copy-interop.py)",
    "tests/workers/browser-disk-refill.js": CHANNEL,
}

PATH = re.compile(r"[\w.@-]+(?:/[\w.@-]+)+|[\w.@-]+\.(?:py|cjs|js|mjs|sh|ps1|json)\b")
REQUIRE = re.compile(r"""require\(\s*["'`]([^"'`]+)["'`]\s*\)""")
JOINED_REQUIRE = re.compile(r"""require\(\s*["']([^"']+)["']\s*\+\s*[\w$.]+\s*\+\s*["']([^"']*)["']\s*\)""")
IMPORT = re.compile(r"^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))", re.M)
JS_COMMENT = re.compile(r"/\*[\s\S]*?\*/|(?<![:\\\"'`\w])//.*")
HASH_COMMENT = re.compile(r"(?:^|(?<=\s))#(?![!{]).*$", re.M)
NODE_SKIP = re.compile(r'SKIP="([^"$]*)')
NODE_NAMED = re.compile(r"scripts/ci/node-suites\.sh((?: [\w.-]+)+)")


def code(text, suffix):
    """The text without comments: a path named only in a comment runs nothing."""
    if suffix in (".js", ".cjs", ".mjs"):
        return JS_COMMENT.sub(" ", text)
    if suffix in (".py", ".sh", ".yml", ".ps1", ""):
        return HASH_COMMENT.sub("", text)
    return text


def references(path, text, files):
    """(loads, names): files this one loads as modules, and files it names by path."""
    here = PurePosixPath(path).parent
    starts = (PurePosixPath(""), here, PurePosixPath("tests"), here.parent, PurePosixPath("tests/support"))

    def find(reference, module=False):
        parts = reference.split("/")
        for skip in range(1 if module else len(parts)):  # a path may follow a prefix such as file://%s/
            for start in starts:
                target = os.path.normpath((start / "/".join(parts[skip:])).as_posix())
                for candidate in (target, target + ".cjs", target + ".js") if module else (target,):
                    if candidate in files:
                        return {candidate}
                if not module and target.startswith("tests/fixtures/") and target + "/" in files:
                    return files[target + "/"]  # a fixture folder: its JSON files may name suites
        return set()

    text = code(text, PurePosixPath(path).suffix)
    loads = set()
    if path.endswith(".py"):
        for a, b in IMPORT.findall(text):
            loads |= find((a or b).split(".")[0] + ".py", True)
    else:
        for target in REQUIRE.findall(text):
            if target.startswith("."):
                loads |= find(target, True)
        for prefix, suffix in JOINED_REQUIRE.findall(text):
            stem = os.path.normpath((here / prefix).as_posix())
            loads |= {name for name in files if name.startswith(stem) and name.endswith(suffix) and "/" not in name[len(stem):]}
    names = set()
    for reference in set(PATH.findall(text)):
        if len(reference) <= 200:
            names |= find(reference)
    return loads, names


def inventory(root):
    files = {}
    for top in ("scripts", "tests", "native/tests", ".github"):
        for folder, directories, names in os.walk(root / top):
            directories[:] = [d for d in directories if d != "node_modules" and not d.startswith(".")]
            relative = Path(folder).relative_to(root).as_posix()
            for name in names:
                files[f"{relative}/{name}"] = None
            if relative.startswith("tests/fixtures/"):
                files[relative + "/"] = {f"{relative}/{name}" for name in names if name.endswith(".json")}
    return files


def reached(root, files):
    edges, loaded = {}, set()
    for path in files:
        if path.endswith("/") or not path.startswith(FOLLOW):
            continue
        try:
            text = (root / path).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        loads, names = references(path, text, files)
        if path.startswith("tests/"):
            loaded |= loads - {path}
        edges[path] = set() if path == INDEX else loads if path.startswith(DATA_READERS) else loads | names

    def walk(start):
        seen, queue = set(), list(start)
        while queue:
            path = queue.pop()
            if path not in seen:
                seen.add(path)
                queue.extend(edges.get(path, ()))
        return seen

    entries = [path for path in files if path.startswith(ENTRY_POINTS) and not path.endswith("/")]
    seen = walk(entries)
    if seen & DISCOVERY:
        steps = (root / "scripts/ci/linux-steps.sh").read_text(encoding="utf-8")
        skipped = set(NODE_SKIP.search(steps).group(1).split())
        named = set(" ".join(NODE_NAMED.findall(code(steps, ".sh"))).split())
        finder = runpy.run_path(str(root / "tests/support/suite-paths.py"))
        seen = walk(entries + [target for _, target, report, _ in finder["suites"]() if report not in skipped or report in named])
    return seen, loaded


def suites(root, files, loaded):
    shared = runpy.run_path(str(root / "tests/maintenance/async-suites.py"))  # its JavaScript suffixes and NOT_SUITES
    suffixes = shared["SUFFIXES"] | {".py"}
    for path in sorted(files):
        parts = path.split("/")
        if (path.startswith("tests/") and PurePosixPath(path).suffix in suffixes and path not in shared["NOT_SUITES"]
                and path not in loaded and not {"support", "fixtures"} & set(parts[1:-1])):
            yield path


def group_faults(runner, workflow):
    """The groups of tests/integration-browser.cjs that ci.yml runs in no job, twice, or that do not exist."""
    table = re.search(r"^const groups=\{$(.*?)^\};$", runner, re.M | re.S).group(1)
    groups = re.findall(r'^  "?([\w-]+)"?:\[', table, re.M)
    run = " ".join(re.findall(r"^ +groups: (.+)$", workflow, re.M)).split()
    return [f"tests/integration-browser.cjs group {name}: in {run.count(name)} jobs of ci.yml, expected {int(name in groups)}"
            for name in dict.fromkeys(groups + run) if run.count(name) != (name in groups)]


def shard_faults(workflow):
    """The shard lists of ci.yml that are not 1/N to N/N: a part that no job runs."""
    lists = [re.findall(r"[\w/]+", row) for row in re.findall(r"^ +shard: \[(.+)\]", workflow, re.M)]
    return [f"ci.yml shard {', '.join(shards)}: expected 1/{len(shards)} to {len(shards)}/{len(shards)}" for shards in lists
            if shards != [f"{k}/{len(shards)}" for k in range(1, len(shards) + 1)]] + ([] if lists else ["ci.yml has no shards"])


def controls():
    files = {name: None for name in ("tests/a/one.py", "tests/a/two.cjs", "tests/support/helper.py", "tests/b/x-one.cjs",
                                     "tests/b/x-two.cjs", "tests/a/three.js", "scripts/run.sh")}
    cases = (
        ("scripts/ci-local.sh", "run x python3 tests/a/one.py", (set(), {"tests/a/one.py"})),
        ("scripts/ci-local.sh", "# python3 tests/a/one.py", (set(), set())),
        ("scripts/ci-local.sh", "zsh scripts/run.sh --check", (set(), {"scripts/run.sh"})),
        ("tests/a/one.py", "from helper import x\nimport os", ({"tests/support/helper.py"}, set())),
        ("tests/a/one.py", 'runpy.run_path(str(HERE / "a/two.cjs"))', (set(), {"tests/a/two.cjs"})),
        ("tests/a/three.js", 'await require("./two")(browser); // "./one.py"', ({"tests/a/two.cjs"}, set())),
        ("tests/a/three.js", 'for (const m of ["one","two"]) require("../b/x-"+m+".cjs");', ({"tests/b/x-one.cjs", "tests/b/x-two.cjs"}, set())),
        ("scripts/run.sh", "src=\"file://%s/tests/a/three.js\"", (set(), {"tests/a/three.js"})),
    )
    for path, text, expected in cases:
        if references(path, text, files) != expected:
            raise SystemExit(f"ci-suites control failed: {path}: {text!r} gave {references(path, text, files)}")
    runner = 'const groups={\n  one:[\n    "./a.js",\n  ],\n  "two-b":[step],\n};\n'
    for workflow, count in (("  groups: one two-b\n", 0), ("  groups: one\n", 1), ("  groups: one two-b\n  groups: one\n", 1),
                            ("  groups: one two-b three\n", 1)):
        if len(group_faults(runner, workflow)) != count:
            raise SystemExit(f"ci-suites control failed: {workflow!r} gave {group_faults(runner, workflow)}")
    for workflow, count in (("  shard: ['1/2', '2/2']\n", 0), ("  shard: ['1/3', '2/3']\n", 1), ("  shard: ['1/2', '1/2']\n", 1), ("", 1)):
        if len(shard_faults(workflow)) != count:
            raise SystemExit(f"ci-suites control failed: {workflow!r} gave {shard_faults(workflow)}")
    print("ci-suites controls: found named, loaded and joined paths, browser groups and shards, ignored comments")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=ROOT, help="check a different worktree")
    args = parser.parse_args()
    controls()
    root = args.root.resolve()
    files = inventory(root)
    seen, loaded = reached(root, files)
    found = list(suites(root, files, loaded))
    manual = lambda path: next((entry for entry in MANUAL if path == entry or entry.endswith("/") and path.startswith(entry)), None)
    runner, workflow = ((root / name).read_text(encoding="utf-8") for name in ("tests/integration-browser.cjs", ".github/workflows/ci.yml"))
    faults = group_faults(runner, workflow) + shard_faults(workflow)
    for fault in faults:
        print(fault)
    failed = bool(faults)
    for entry in MANUAL:
        covered = [path for path in found if manual(path) == entry]
        if not covered:
            print(f"{entry}: listed in MANUAL but no unrun suite matches it; remove it")
            failed = True
        elif all(path in seen for path in covered):
            print(f"{entry}: listed in MANUAL but CI runs it; remove it")
            failed = True
    unrun = [path for path in found if path not in seen and not manual(path)]
    for path in unrun:
        print(f"{path}: no CI entry point runs it; add it to the step of scripts/ci-local.sh where its neighbours run, "
              "or to MANUAL in tests/maintenance/ci-suites.py with the reason")
    if failed or unrun:
        raise SystemExit(1)
    print(f"ci-suites: {len(found)} suites; {sum(path in seen for path in found)} run in CI, "
          f"{sum(path not in seen for path in found)} by hand (MANUAL)")


if __name__ == "__main__":
    main()
