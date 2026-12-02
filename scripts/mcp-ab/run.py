#!/usr/bin/env python3
"""Run MCP tool-set A/B trials and summarise which tools the tasks needed (issue #239 section 5).

    python3 -B scripts/mcp-ab/run.py --harness scripted --arms full,query-first
        [--tasks id,id] [--repeats N] [--out DIR] [--timeout SECONDS] [--max-turns N] [--extra "ARGS"]
        [--arms-file F] [--tasks-file F] [--harnesses-file F]

For each harness x arm x task x repeat it copies the task's fixture to a fresh folder, writes the harness's
MCP config pointing at scripts/mcp-ab/proxy.py for that copy and arm, runs the harness with a timeout,
checks the outcome and appends one JSON line to <out>/results.jsonl (default out: a new temporary folder;
an --out that already has results is refused). Then it prints, per arm: success rate, median tool calls,
the served tool list size (the arm's fixed context cost), median result bytes, error calls, median wall
time, harness-reported tokens (without cache reads) and cost; per-tool use in successful trials; and the
tools an arm exposes that no successful trial used, directly or through a run_command alias (removal candidates).

Data: arms.json (tool sets), tasks.json (prompts, checks, reference calls), harnesses.json (how to launch
each harness). The scripted harness replays references offline; a harness whose program is not on PATH
is reported as skipped, and one that crashed (no JSON, non-zero exit, no tool call) or reported an error
before the model produced anything (not signed in, no network) as an error, outside the pass rate. --extra
appends arguments to a model harness's command, for example --extra "--model NAME".
A task with an "answer" form asks for a final line "ANSWER: <form>"; answer checks read only the last such
line. Check kinds: answer_number (exactly one number, optional tolerance), answer_set (the tokens split on
commas, semicolons, "and" and spaces equal expected, case-insensitive), answer_quantity (one value with an
optional SI prefix and unit equals expected, relative tolerance default 1e-6), proposal (the ops of every
.waffle-ai in the copy: their ids equal a query run on a pristine copy and each op has the task's "change"
keys) and unchanged (authored files byte-identical to the fixture). A task without a proposal check also
gets no_proposal (no .waffle-ai in the copy).
"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import shutil
import signal
from statistics import median
import subprocess
import sys
import tempfile
import textwrap
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SERVER = ROOT / "mcp" / "server.py"
sys.path.insert(0, str(ROOT / "tests" / "support"))
from native_sample import authored_files  # noqa: E402

FIELD = re.compile(r"\{(\w+)\}")
ANSWER = re.compile(r"^[\s*`_]*answer[\s*`_]*:[\s*`_]*(.*?)[\s*`_]*$", re.I | re.M)
NUMBER = re.compile(r"(?<![\w.,])\d+(?:[.,]\d+)?")
WORDS = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen "
         "eighteen nineteen twenty").split()
WORD = re.compile(r"\b(%s)\b" % "|".join(WORDS), re.I)
QUANTITY = re.compile(r"(\d+(?:[   ]\d{3})*(?:[.,]\d+)?)\s*([pnuµμmkKMG]?)(\d*)\s*([^\W\d_]*)\.?")
PREFIX = {"": 1, "p": 1e-12, "n": 1e-9, "u": 1e-6, "µ": 1e-6, "μ": 1e-6, "m": 1e-3, "k": 1e3, "K": 1e3, "M": 1e6, "G": 1e9}


def load(path, key):
    return json.loads(Path(path).read_text(encoding="utf-8"))[key]


def fill(value, values, pattern=FIELD):
    """Replace placeholders: {name} from a dict, or any pattern through a function of the match. A string that
    is only a placeholder takes the raw value; an unknown {name} stays as written."""
    lookup = values if callable(values) else lambda m: values.get(m.group(1), m.group(0))
    if isinstance(value, dict):
        return {k: fill(v, lookup, pattern) for k, v in value.items()}
    if isinstance(value, list):
        return [fill(v, lookup, pattern) for v in value]
    if not isinstance(value, str):
        return value
    whole = pattern.fullmatch(value)
    return lookup(whole) if whole else pattern.sub(lambda m: str(lookup(m)), value)


def stated(answer):
    """The text after the last line that starts with ANSWER: (markdown emphasis tolerated), or None."""
    found = ANSWER.findall(answer or "")
    return found[-1] if found else None


def quantity(text):
    """(value in base units, unit or "") for one value such as 100 nF, 0.1uF, 10 000 Ω, 4k7, 10k; None otherwise."""
    m = QUANTITY.fullmatch(text.strip())
    if not m or m.group(3) and not (m.group(2) and m.group(1).isdigit()):  # 4k7 only
        return None
    number, prefix, infix, unit = m.groups()
    number = float(re.sub(r"\s", "", number).replace(",", ".") + ("." + infix if infix else ""))
    return number * PREFIX[prefix], "ohm" if re.fullmatch(r"ohms?|[ΩΩ]", unit, re.I) else unit.lower()


def pointer(document, path):
    """A JSON pointer; a * segment sums the numbers found under every value of that object."""
    parts = path.split("/")[1:]
    for index, part in enumerate(parts):
        if part == "*" and isinstance(document, dict):
            found = [pointer(v, "/" + "/".join(parts[index + 1:])) for v in document.values()]
            numbers = [v for v in found if isinstance(v, (int, float))]
            return sum(numbers) if numbers else None
        try:
            document = document[int(part)] if isinstance(document, list) else document[part.replace("~1", "/").replace("~0", "~")]
        except (KeyError, IndexError, ValueError, TypeError):
            return None
    return document


def server_query(manifest, document_id, expression):
    args = {"command": "query", "mode": "read", "args": {"expression": expression, "document_id": document_id}}
    done = subprocess.run([sys.executable, "-B", str(SERVER), "--project", str(manifest), "--read-only",
                           "--cli", "run_command", "--args", json.dumps(args)], capture_output=True, text=True, encoding="utf-8")
    if done.returncode:
        raise RuntimeError("checker query failed: " + done.stderr.strip()[:300])
    return set(json.loads(done.stdout)["ids"])


class Checker:
    def __init__(self, scratch):
        self.scratch, self.fixtures, self.queries = scratch, {}, {}

    def fixture_files(self, task):
        if task["fixture"] not in self.fixtures:
            self.fixtures[task["fixture"]] = authored_files(ROOT / task["fixture"])
        return self.fixtures[task["fixture"]]

    def expected_ids(self, task, spec):
        key = (task["fixture"], spec["document_id"], spec["expression"])
        if key not in self.queries:
            pristine = Path(tempfile.mkdtemp(prefix="pristine-", dir=self.scratch))
            shutil.copytree(ROOT / task["fixture"], pristine, dirs_exist_ok=True)
            self.queries[key] = server_query(pristine / task["manifest"], spec["document_id"], spec["expression"])
        return self.queries[key]

    def run(self, task, spec, answer, project):
        kind = spec["kind"]
        text = stated(answer) if kind.startswith("answer_") else ""
        if text is None:
            return False, "no ANSWER line"
        if kind == "answer_number":
            # An agent may write a small count as a word ("Six").
            found = [float(n.replace(",", ".")) for n in NUMBER.findall(text)] + [float(WORDS.index(w.lower())) for w in WORD.findall(text)]
            if len(found) != 1:
                return False, "%d numbers in %r, expected one" % (len(found), text[:80])
            return abs(found[0] - spec["expected"]) <= spec.get("tolerance", 0), "%s, expected %s" % (show(found[0], 4), spec["expected"])
        if kind == "answer_set":
            got = {t.strip(".()").casefold() for t in re.split(r"[,;\s]+|\band\b", text, flags=re.I)} - {""}
            return got == {e.casefold() for e in spec["expected"]}, "%s, expected %s" % (sorted(got), spec["expected"])
        if kind == "answer_quantity":
            got, want = quantity(text), quantity(spec["expected"])
            ok = bool(got) and abs(got[0] - want[0]) <= spec.get("tolerance", 1e-6) * abs(want[0]) and not (got[1] and want[1] and got[1] != want[1])
            return ok, "%r, expected %s" % (text[:80], spec["expected"]) if got else "could not read one value from %r" % text[:80]
        if kind in ("proposal", "no_proposal"):
            files = sorted(project.rglob("*.waffle-ai"))
            if kind == "no_proposal":
                return not files, "%d proposal files" % len(files)
            ops = [op for path in files for op in json.loads(path.read_text(encoding="utf-8")).get("ops", [])]
            if not ops:
                return False, "no proposal ops"
            got, want = {op.get("id") for op in ops}, self.expected_ids(task, spec)
            other = [op for op in ops if any(op.get(k) != v for k, v in spec["change"].items())]
            return got == want and not other, "%d op ids, %d expected, %d in common; %d of %d ops are not %s" % (
                len(got), len(want), len(got & want), len(other), len(ops), json.dumps(spec["change"]))
        if kind == "unchanged":
            ok = authored_files(project) == self.fixture_files(task)
            return ok, "authored files unchanged" if ok else "authored files changed"
        raise ValueError("unknown check kind " + kind)


def read_log(path):
    events = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []
    calls = [e for e in events if e["event"] == "call"]
    lists = [e for e in events if e["event"] == "tools_list"]
    used = Counter(e["tool"] + (":" + e["command"] if e.get("command") else "") for e in calls)
    return {"calls": len(calls), "tools": dict(used), "targets": dict(Counter(e["target"] for e in calls if e.get("target"))),
            "unmatched": lists[-1].get("unmatched", []) if lists else [], "arg_bytes": sum(e["arg_bytes"] for e in calls),
            "result_bytes": sum(e["result_bytes"] for e in calls), "error_calls": sum(e["is_error"] for e in calls),
            "error_codes": sorted({e["error_code"] for e in calls if e.get("error_code")}),
            "refused": sum(bool(e.get("refused")) for e in calls),
            "tool_list_bytes": lists[-1]["bytes"] if lists else None, "tool_list_count": lists[-1]["count"] if lists else None,
            "exposed": lists[-1]["names"] if lists else []}


def run_trial(name, spec, arm, task, repeat, options, checker):
    record = {"harness": name, "arm": arm, "task": task["id"], "kind": task.get("kind"), "repeat": repeat}
    program = fill(spec["argv"][0], {"python": sys.executable, "here": str(HERE)})
    if not (shutil.which(program) or Path(program).is_absolute() and Path(program).is_file()):
        return dict(record, status="skipped", reason="harness not installed: " + program)
    (options.out / "trials").mkdir(exist_ok=True)
    trial = Path(tempfile.mkdtemp(prefix="%s-%s-%s-%d-" % (name, arm, task["id"], repeat), dir=options.out / "trials"))
    project, workdir = trial / "project", trial / "work"
    shutil.copytree(ROOT / task["fixture"], project)
    workdir.mkdir(parents=True)
    log, task_file = trial / "proxy.jsonl", trial / "task.json"
    task_file.write_text(json.dumps(task, ensure_ascii=False), encoding="utf-8")
    prompt = task["prompt"] + (" Finish with a final line \"ANSWER: \" followed by %s." % task["answer"] if "answer" in task else "")
    values = {"python": sys.executable, "here": str(HERE), "prompt": prompt, "workdir": str(workdir),
              "max_turns": options.max_turns, "task_file": str(task_file), "proxy_command": sys.executable,
              "proxy_args": ["-B", str(HERE / "proxy.py"), "--project", str(project / task["manifest"]),
                             "--arm", arm, "--arms", str(options.arms_file), "--log", str(log)]}
    config = workdir / spec["mcp_config"]["path"]
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(json.dumps(fill(spec["mcp_config"]["content"], values), indent=2), encoding="utf-8")
    values["mcp_config"] = str(config)
    argv = [str(a) for a in fill(spec["argv"], values)] + (options.extra if "{prompt}" in spec["argv"] else [])
    env = dict(os.environ, **{k: str(v) for k, v in fill(spec.get("env", {}), values).items()})
    started = time.monotonic()
    proc = subprocess.Popen(argv, cwd=workdir, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, encoding="utf-8", start_new_session=True)
    try:
        stdout, stderr = proc.communicate(timeout=options.timeout)
        status = None
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL) if hasattr(os, "killpg") else proc.kill()
        stdout, stderr = proc.communicate()
        status = "timeout"
    record.update(wall_s=round(time.monotonic() - started, 2), harness_exit=proc.returncode)
    (trial / "harness-stderr.txt").write_text(stderr or "", encoding="utf-8")
    (trial / "harness-stdout.txt").write_text(stdout or "", encoding="utf-8")  # the harness's own record: model, turns, usage
    try:
        output, parsed = json.loads(stdout), True
    except ValueError:
        output, parsed = {}, False
    get = lambda name: pointer(output, spec["output"][name]) if name in spec["output"] else None  # noqa: E731
    answer = get("answer")
    answer = answer if isinstance(answer, str) else ""
    usage = {k: pointer(output, p) for k, p in spec["output"].get("usage", {}).items()}
    record.update(answer=answer[:1000], usage={k: v for k, v in usage.items() if v is not None}, **read_log(log))
    reported, kind = get("error"), get("error_kind")
    if kind is not None and (reported or str(kind).startswith("error")):
        record["harness_error"] = kind
    checks = []
    for check in task["check"] + ([] if any(c["kind"] == "proposal" for c in task["check"]) else [{"kind": "no_proposal"}]):
        ok, detail = checker.run(task, check, answer, project)
        checks.append({"kind": check["kind"], "ok": ok, "detail": detail})
    record["checks"] = checks
    # A harness that crashed, or failed before its model answered (not signed in, no network), says nothing about the arm.
    crashed = not parsed and proc.returncode and not record["calls"]
    broken = reported and not usage.get("output_tokens") and not record["calls"]
    record["status"] = status or ("error" if crashed or broken else "pass" if all(c["ok"] for c in checks) else "fail")
    if crashed:
        record["reason"] = "harness crashed: " + next((line for line in (stderr or "").splitlines() if line.strip()), "no output")[:120]
    elif broken:
        record["reason"] = "harness error: " + (answer[:120] or "no output")
    record["dir"] = str(trial)
    return record


def mid(values):
    values = [v for v in values if v is not None]
    return median(values) if values else None


def show(value, digits=1):
    return "-" if value is None else ("%d" % value if float(value).is_integer() else "%.*f" % (digits, value))


def summarise(records, out):
    print("\nresults: %s" % (out / "results.jsonl"))
    skipped = Counter((r["status"], r["reason"]) for r in records if r["status"] in ("skipped", "error"))
    for (status, reason), count in skipped.items():
        print("%s %d trial(s): %s" % (status, count, reason))
    ran = [r for r in records if r["status"] not in ("skipped", "error")]
    groups = {}
    for r in ran:
        groups.setdefault((r["harness"], r["arm"]), []).append(r)
    if not groups:
        return
    for arm in dict.fromkeys(arm for _, arm in groups):
        unmatched = sorted({p for r in ran if r["arm"] == arm for p in r.get("unmatched", [])})
        if unmatched:
            print("warning: arm %s has allow/deny patterns that match no served tool: %s" % (arm, ", ".join(unmatched)))
    print("\n%-10s %-14s %7s %6s %8s %7s %9s %6s %9s %7s %9s %7s" % (
        "harness", "arm", "pass", "calls", "tools", "list B", "result B", "errors", "err/trial", "wall s", "tokens", "cost"))
    for (harness, arm), rows in groups.items():
        passed = sum(r["status"] == "pass" for r in rows)
        tokens = mid([sum(v for k, v in r["usage"].items() if k.endswith("_tokens") and "cache_read" not in k and v) or None for r in rows])
        costs = [r["usage"]["cost_usd"] for r in rows if isinstance(r["usage"].get("cost_usd"), (int, float))]
        errors = sum(r["error_calls"] for r in rows)
        print("%-10s %-14s %7s %6s %8s %7s %9s %6d %9.2f %7s %9s %7s" % (
            harness, arm, "%d/%d" % (passed, len(rows)), show(mid([r["calls"] for r in rows])),
            show(mid([r["tool_list_count"] for r in rows])), show(mid([r["tool_list_bytes"] for r in rows])),
            show(mid([r["result_bytes"] for r in rows])), errors, errors / len(rows),
            show(mid([r["wall_s"] for r in rows])), show(tokens), "%.3f" % sum(costs) if costs else "-"))
    for (harness, arm), rows in groups.items():
        good = [r for r in rows if r["status"] == "pass"]
        used, targets = Counter(), set()
        for r in good:
            used.update(r["tools"])
            targets.update(r.get("targets", {}))
        print("\n%s / %s, tool use in %d successful trials:" % (harness, arm, len(good)))
        print(textwrap.fill(", ".join("%s %d" % kv for kv in sorted(used.items(), key=lambda kv: (-kv[1], kv[0]))) or "none",
                            100, initial_indent="  ", subsequent_indent="  "))
        exposed = sorted({name for r in rows for name in r["exposed"]})
        unused = [name for name in exposed if name not in targets and not any(key == name or key.startswith(name + ":") for key in used)]
        print("  exposed but unused (%d of %d):" % (len(unused), len(exposed)))
        print(textwrap.fill(", ".join(unused) or "none", 100, initial_indent="    ", subsequent_indent="    "))
        for r in rows:
            if r["status"] != "pass":
                failed = "; ".join("%s: %s" % (c["kind"], c["detail"]) for c in r.get("checks", []) if not c["ok"])
                print("  %s %s #%d: %s%s. answer: %s" % (r["status"].upper(), r["task"], r["repeat"], failed or r["status"],
                                                        " [harness: %s]" % r["harness_error"] if "harness_error" in r else "",
                                                        (r.get("answer") or "")[:160].replace("\n", " ")))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--harness", default="scripted", help="Comma-separated harness names from the harnesses file.")
    parser.add_argument("--arms", default="full,query-first", help="Comma-separated arm names from the arms file.")
    parser.add_argument("--tasks", help="Comma-separated task ids (default: all).")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--out", type=Path, help="Output folder (default: a new temporary folder).")
    parser.add_argument("--timeout", type=float, default=600, help="Seconds per trial.")
    parser.add_argument("--max-turns", type=int, default=30)
    parser.add_argument("--extra", default="", help="Arguments appended to a model harness's command, split on spaces.")
    parser.add_argument("--arms-file", type=Path, default=HERE / "arms.json")
    parser.add_argument("--tasks-file", type=Path, default=HERE / "tasks.json")
    parser.add_argument("--harnesses-file", type=Path, default=HERE / "harnesses.json")
    options = parser.parse_args()
    options.arms_file, options.extra = options.arms_file.resolve(), options.extra.split()
    harnesses, arms, tasks = load(options.harnesses_file, "harnesses"), load(options.arms_file, "arms"), load(options.tasks_file, "tasks")
    names, arm_names = options.harness.split(","), options.arms.split(",")
    chosen = options.tasks.split(",") if options.tasks else [t["id"] for t in tasks]
    unknown = [n for n in names if n not in harnesses] + [a for a in arm_names if a not in arms] + \
        [t for t in chosen if t not in {task["id"] for task in tasks}]
    if unknown:
        parser.error("unknown harness, arm or task: " + ", ".join(unknown))
    options.out = (options.out or Path(tempfile.mkdtemp(prefix="mcp-ab-"))).resolve()
    if (options.out / "results.jsonl").is_file() and (options.out / "results.jsonl").stat().st_size:
        parser.error("%s already has results.jsonl; choose a new --out" % options.out)
    options.out.mkdir(parents=True, exist_ok=True)
    print("mcp-ab: writing %s" % options.out)
    checker = Checker(Path(tempfile.mkdtemp(prefix="checker-", dir=options.out)))
    records = []
    with open(options.out / "results.jsonl", "w", encoding="utf-8") as results:
        for name in names:
            for arm in arm_names:
                for task in [t for t in tasks if t["id"] in chosen]:
                    for repeat in range(1, options.repeats + 1):
                        record = run_trial(name, harnesses[name], arm, task, repeat, options, checker)
                        results.write(json.dumps(record, ensure_ascii=False) + "\n")
                        results.flush()
                        records.append(record)
                        if record["status"] not in ("skipped", "error"):
                            print("  %-9s %-12s %-28s %s" % (name, arm, task["id"], record["status"]), flush=True)
    summarise(records, options.out)


if __name__ == "__main__":
    main()
