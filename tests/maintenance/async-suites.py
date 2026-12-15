#!/usr/bin/env python3
"""Keep every async suite's ending in tests/support/async-suite.cjs.

Two rules, checked in tests/, native/tests/ and extensions/ (the first also in app/):

1. Only the helper and the JavaScriptCore shim name the suite promise. Its name may not appear anywhere
   else, in any spelling: as an identifier, a property, a quoted key or a string (adjacent string literals
   joined by + are read as one). A suite that needs the promise takes the helper's return value.
2. A suite may not end in an async ending of its own: a top-level async IIFE, a top-level promise chain
   (a call followed by .then, .catch or .finally) or a top-level call of an async function the file
   declares. Hand the body to the helper instead; it fails the suite when the body rejects or never settles.

Browser suites (files that launch a browser through Playwright, directly or through a tests/support module)
are held to a stated rule instead of rule 2: the browser they launch keeps Node running while their body is
pending, so a body that never settles is failed by the runner's time limit (scripts/ci/node-suites.sh,
NODE_TEST_TIMEOUT), and their ending must set a failing exit code when the body rejects.
"""
import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HELPER = "tests/support/async-suite.cjs"
# The helper publishes the suite's promise and the JavaScriptCore shim waits for it.
OWNERS = {HELPER, "tests/jsc-shim.js"}
NAME_SCOPE = ("app", "extensions", "native", "tests")
ENDING_SCOPE = ("extensions", "native/tests", "tests")
SUFFIXES = {".js", ".cjs", ".mjs"}
# Files under the ending scope that are not suites run by Node, each with the reason.
NOT_SUITES = {
    "tests/run.cjs": "the Node runner itself; it runs the suites and sets its own exit code",
    "tests/native-bridge/touch-webview-probe.js": "an expression evaluated in the desktop WebView, not run by Node",
    "tests/fixed-placement-routing/fetch.cjs": "a cache-preparation script run by hand, not a suite",
    "native/tests/host-conformance/double.cjs": "a host double that native/tests/host-conformance/run.py drives over JSON lines on stdout; its errors are protocol replies",
}

NAME = re.compile(r"testDone")
JOINED = re.compile(r"([\"'`])\s*\+\s*\1")
ASYNC_IIFE = re.compile(r"^(?:[;!]\s*|void\s+)?\(\s*async\b")
CHAIN = re.compile(r"\)\s*\.\s*(?:then|catch|finally)\s*\(")
CALL = re.compile(r"^(?:void\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(")
GUARD = re.compile(r"^(?:\}\s*)?(?:else\s+)?(?:if\s*\((?:[^()]|\([^()]*\))*\)\s*)?")
DECLARATION = re.compile(r"^(?:async\s+)?function\b|^(?:const|let|var|class|import|export)\b|^module\.exports\b|^exports\.|^[\"']use strict")
ASYNC_DECLARED = re.compile(r"^(?:async\s+function\s*\*?\s*([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*async\b)", re.M)
HELPER_CALL = re.compile(r"^require\(\s*[\"'][^\"']*async-suite\.cjs[\"']\s*\)\s*\(")
FAILS = re.compile(r"process\.exitCode\s*=\s*1\b|process\.exit\(\s*1\s*\)")
# Escapes, quoted strings and line comments, removed before counting a line's backticks.
TICKS = re.compile(r"\\.|\"(?:[^\"\\]|\\.)*\"|'(?:[^'\\]|\\.)*'|//.*$")
REQUIRE = re.compile(r"require\(\s*[\"'](\.{1,2}/[^\"']+)[\"']\s*\)")
LAUNCHES = re.compile(r"require\(\s*[\"'][^\"']*(?:playwright\.cjs|playwright-core)[\"']\s*\)")


def name_findings(source):
    joined = JOINED.sub("", source)
    return sorted({joined.count("\n", 0, match.start()) + 1 for match in NAME.finditer(joined)})


def statements(source, depth=0):
    """Top-level statements as (line, [lines]); lines inside a top-level if/else block are statements too."""
    out, current = [], None
    indent = " " * depth
    template = False  # inside a multi-line template literal, whose lines may start in column 0
    for number, line in enumerate(source.split("\n"), 1):
        body = line[depth:] if line.startswith(indent) else None
        starts = not template and body is not None and body[:1] not in ("", " ", "\t", "}", ")", "]", "/", "*")
        if TICKS.sub("", line).count("`") % 2:
            template = not template
        if starts:
            if current:
                out.append(current)
            current = [number, [body]]
        elif current:
            current[1].append(line[depth:] if line.startswith(indent) else line.lstrip())
    if current:
        out.append(current)
    return out


def endings(source):
    """Line numbers of the file's own async endings (rule 2)."""
    declared = {a or b for a, b in ASYNC_DECLARED.findall(source)}
    found = []

    def scan(source, depth, offset=0):
        for number, lines in statements(source, depth):
            head = lines[0]
            if re.match(r"^(?:if|else)\b", head) and head.rstrip().endswith("{"):
                inner = "\n".join(lines[1:])
                for sub_number, sub in statements(inner, 2):
                    check(number + sub_number, sub)
                closing = [line for line in lines[1:] if line[:1] == "}"]
                for line in closing:
                    check(number, [line.lstrip("} ").removeprefix("else").lstrip()] if "else" in line else [])
                continue
            check(number, lines)

    def check(number, lines):
        if not lines:
            return
        head = GUARD.sub("", lines[0], count=1)
        if not head or DECLARATION.match(head) or HELPER_CALL.match(head):
            return
        closing = [line for line in lines[1:] if line[:1] in "})"]
        if ASYNC_IIFE.match(head):
            found.append((number, "an async IIFE", "\n".join(lines)))
            return
        call = CALL.match(head)
        if not call:
            return
        if CHAIN.search(head) or any(CHAIN.search(line) for line in closing):
            found.append((number, "a promise chain", "\n".join(lines)))
        elif call.group(1) in declared:
            found.append((number, f"a call of the async function {call.group(1)}", "\n".join(lines)))

    scan(source, 0)
    return found


def launches_browser(path, root, seen=None):
    seen = set() if seen is None else seen
    if path in seen or not path.is_file():
        return False
    seen.add(path)
    source = path.read_text(encoding="utf-8", errors="replace")
    if LAUNCHES.search(source):
        return True
    for target in REQUIRE.findall(source):
        module = (path.parent / target).resolve()
        for candidate in (module, module.with_suffix(".cjs"), module.with_suffix(".js")):
            if candidate.is_file() and root in candidate.parents and "support" in candidate.parts:
                if launches_browser(candidate, root, seen):
                    return True
                break
    return False


def ending_problems(source, browser):
    problems = []
    for line, kind, text in endings(source):
        if browser and FAILS.search(text):
            continue
        if browser:
            problems.append((line, f"ends in {kind} that does not set a failing exit code when it rejects"))
        else:
            problems.append((line, f"ends in {kind}; hand the body to {HELPER}"))
    return problems


def controls():
    name_cases = (
        ('require("../support/async-suite.cjs")(async () => { await run(); });', False),
        ('require("../support/async-suite.cjs")(main).then(() => process.exit());', False),
        ("globalThis.__testDone = main();", True),
        ("Object.assign(globalThis, {__testDone: main()});", True),
        ('globalThis["__testDone"] = main();', True),
        ('Reflect.set(globalThis, "__testDone", main());', True),
        ("globalThis.__testDone ??= main();", True),
        ('Object.defineProperty(globalThis, "__testDone", {value: main()});', True),
        ('const k = "__test" + "Done"; globalThis[k] = main();', True),
        ("globalThis.__testDone.then(() => process.exit());", True),
    )
    for source, reject in name_cases:
        if bool(name_findings(source)) != reject:
            raise SystemExit(f"async-suites control failed (name): {source}")
    ending_cases = (
        ('require("../support/async-suite.cjs")(async () => {\n  await run();\n});', False, False),
        ('if (require.main === module) require("../support/async-suite.cjs")(main);', False, False),
        ('require("../support/async-suite.cjs")(main).then(() => process.exit());', False, False),
        ("async function main() {}\nmodule.exports = main;", False, False),
        ("const p = run().then(next);", False, False),
        ("(async () => {\n  await run();\n})();", False, True),
        ("(async () => { await run(); })().catch(e => { console.error(e); process.exitCode = 1; });", False, True),
        ("void (async function () {\n  await run();\n})();", False, True),
        ("main().catch(e => { console.error(e); process.exit(1); });", False, True),
        ("run().finally(cleanup);", False, True),
        ("async function main() {}\nmain();", False, True),
        ("async function main() {}\nif (require.main === module) main();", False, True),
        ("if (require.main === module) main().catch(e => { process.exitCode = 1; });", False, True),
        ("if (require.main === module) {\n  run().then(() => console.log(\"ok\"));\n}", False, True),
        ("if (fixture) {\n  write();\n} else main().catch(e => { process.exitCode = 1; });", False, True),
        ("(async () => {\n  await walk(browser);\n})().catch(e => { console.error(e); process.exitCode = 1; });", True, False),
        ("run().catch(e => { console.error(e); process.exit(1); });", True, False),
        ("(async () => {\n  const page = `\n<p>column 0</p>`;\n  await walk(page);\n})().catch(e => { process.exitCode = 1; });", True, False),
        ("run().catch(console.error);", True, True),
        ("(async () => {\n  await walk(browser);\n})();", True, True),
    )
    for source, browser, reject in ending_cases:
        if bool(ending_problems(source, browser)) != reject:
            raise SystemExit(f"async-suites control failed (ending{', browser' if browser else ''}): {source}")
    print("async-suites controls: rejected every spelling of the suite promise and hand-written async endings; "
          "accepted the helper and browser endings that fail on rejection")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, default=ROOT, help="check a different worktree")
    parser.add_argument("--self-test", action="store_true", help="run only the positive and failing controls")
    args = parser.parse_args()
    controls()
    if args.self_test:
        return
    root = args.root.resolve()
    failed = False
    checked = browsers = 0
    for path in NOT_SUITES:
        if not (root / path).is_file():
            print(f"{path}: listed in NOT_SUITES but missing; remove it")
            failed = True
    for folder in NAME_SCOPE:
        for file in sorted((root / folder).rglob("*")):
            path = file.relative_to(root).as_posix()
            if file.suffix not in SUFFIXES or path in OWNERS or not file.is_file() or "node_modules" in file.parts:
                continue
            checked += 1
            source = file.read_text(encoding="utf-8", errors="replace")
            for line in name_findings(source):
                print(f"{path}:{line}: names the suite promise; only {HELPER} and the JavaScriptCore shim may")
                failed = True
            if not path.startswith(ENDING_SCOPE) or path in NOT_SUITES:
                continue
            browser = launches_browser(file, root)
            browsers += browser
            for line, problem in ending_problems(source, browser):
                print(f"{path}:{line}: {problem}")
                failed = True
    if failed:
        raise SystemExit(1)
    print(f"async-suites: checked {checked} files ({browsers} browser suites under the stated rule); "
          f"{len(NOT_SUITES)} files are not suites")


if __name__ == "__main__":
    main()
