#!/usr/bin/env python3
"""Keep every async suite's ending in tests/support/async-suite.cjs."""
import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HELPER = "tests/support/async-suite.cjs"
# The helper publishes the suite's promise and the JavaScriptCore shim waits for it; nothing else assigns it.
OWNERS = {HELPER, "tests/jsc-shim.js"}
# Suites that still end by hand, each with the reason the helper cannot end it.
ALLOWED = {
    "tests/project/collab-transport.cjs": "ends with process.exit so a failed section's open transports cannot keep Node alive",
}
SCOPE = ("app", "native", "tests")
SUFFIXES = {".js", ".cjs", ".mjs"}
ASSIGNMENT = re.compile(r"\b__testDone\s*=(?!=)")


def findings(source):
    return [source.count("\n", 0, match.start()) + 1 for match in ASSIGNMENT.finditer(source)]


def controls():
    cases = (
        ('require("../support/async-suite.cjs")(async () => { await run(); });', False),
        ("if (require.main === module) require(\"../support/async-suite.cjs\")(main);", False),
        ("globalThis.__testDone.then(() => process.exit());", False),
        ("assert.ok(globalThis.__testDone === undefined);", False),
        ("globalThis.__testDone = (async () => { await run(); })();", True),
        ("g.__testDone=main().catch(e=>{console.error(e);process.exitCode=1;});", True),
        ("globalThis.__testDone = globalThis.__testDone.then(next);", True),
    )
    for source, reject in cases:
        if bool(findings(source)) != reject:
            raise SystemExit(f"async-suites control failed: {source}")
    print("async-suites controls: rejected hand-written suite promises; accepted the helper and reads of its promise")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT, help="check a different worktree")
    parser.add_argument("--self-test", action="store_true", help="run only the positive and failing controls")
    args = parser.parse_args()
    controls()
    if args.self_test:
        return
    failed = False
    checked = 0
    for folder in SCOPE:
        for file in sorted((args.root / folder).rglob("*")):
            path = file.relative_to(args.root).as_posix()
            if file.suffix not in SUFFIXES or path in OWNERS or not file.is_file():
                continue
            checked += 1
            lines = findings(file.read_text(encoding="utf-8", errors="replace"))
            if path in ALLOWED:
                if not lines:
                    print(f"{path}: no longer ends by hand; remove it from ALLOWED")
                    failed = True
                continue
            for line in lines:
                print(f"{path}:{line}: assigns __testDone by hand; end the suite with {HELPER}")
                failed = True
    if failed:
        raise SystemExit(1)
    print(f"async-suites: checked {checked} files; {len(ALLOWED)} allowed to end by hand")


if __name__ == "__main__":
    main()
