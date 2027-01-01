#!/usr/bin/env python3
"""MCP tool-set A/B harness (scripts/mcp-ab), offline: proxy filtering and refusal (aliases and pipeline steps
included), the log, the server ending, the checks against wrong answers and wrong edits, references, skips and crashes."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
from unittest import TestCase

ROOT = Path(__file__).resolve().parents[2]
AB = ROOT / "scripts/mcp-ab"
sys.path.insert(0, str(ROOT / "tests/support"))
sys.path.insert(0, str(AB))
from mcp_stdio import Client, close_stdio  # noqa: E402
from native_sample import ensure_native_host  # noqa: E402
import run  # noqa: E402

FIXTURE = ROOT / "tests/fixtures/design-query/query-proof"
SENTINEL = "SENTINEL_ab_7f3"
TINY = {"allow": ["project_summary", "run_*", "pipeline"], "deny": ["run_drc", "run_erc", "run_s*", "run_output_job", "run_extension_command"],
        "describe": {"project_summary": "Tiny arm summary."}}
CRASH = "import sys; sys.exit('fatal: no route to the model service')"


class Proxy(Client, TestCase):
    def __init__(self, project, arm, arms, log):
        super().__init__()
        self.seq = 0
        self.proc = subprocess.Popen([sys.executable, "-B", str(AB / "proxy.py"), "--project", str(project), "--arm", arm,
                                      "--arms", str(arms), "--log", str(log)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.initialize()

    def call(self, name, args):
        return self.request("tools/call", {"name": name, "arguments": args}, timeout=60)["result"]

    def raw(self, text):
        self.proc.stdin.write(text + "\n")
        self.proc.stdin.flush()
        return self._reply_lines().get(timeout=30)


def cli(project, command, args):
    done = subprocess.run([sys.executable, "-B", str(ROOT / "mcp/server.py"), "--project", str(project / "Query proof.waffle"), "--cli",
                           "run_command", "--args", json.dumps({"command": command, "args": args})], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr


def checks(folder):
    """Each check kind refuses the wrong answers and wrong edits a reviewer found, and accepts the right ones."""
    tasks = {t["id"]: t for t in json.loads((AB / "tasks.json").read_text())["tasks"]}
    checker = run.Checker(folder)

    def answer(task, text):
        spec = next(c for c in tasks[task]["check"] if c["kind"].startswith("answer_"))
        return checker.run(tasks[task], spec, text, None)[0]
    for task, text, ok in [
            ("erc-fatal-count", "There are 2 fatal errors: R1 has two open pins.", False),  # no ANSWER line
            ("erc-fatal-count", "R1 has 2 open pins.\nANSWER: 1", False), ("erc-fatal-count", "ANSWER: 2\nANSWER: 1", False),
            ("analog-drc-errors", "3 warnings.\nANSWER: 7 errors and 3 warnings", False), ("analog-drc-errors", "7 errors.\n**ANSWER:** 3", True),
            ("thin-track-count", "Six of the 7 tracks.\nanswer: six", True), ("thin-track-count", "ANSWER: 0 1 2 3 4 5 6 7", False),
            ("buf-net-length", "ANSWER: 21,58 mm", True), ("buf-net-length", "ANSWER: `21.5752mm`", True),
            ("buf-net-length", "ANSWER: 21.58mm (0.85 in)", False), ("buf-net-length", "ANSWER: 22.1 mm", False),
            ("small-resistor-designator", "ANSWER: R1, R2", False), ("small-resistor-designator", "ANSWER: R10", False),
            ("small-resistor-designator", "R1 and R2 checked.\nANSWER: r1.", True),
            ("capacitor-value", "ANSWER: 1100 nF", False), ("capacitor-value", "ANSWER: 0.1 µF", True),
            ("capacitor-value", "ANSWER: 0.1uF", True), ("capacitor-value", "ANSWER: 100n", True), ("capacitor-value", "ANSWER: 100 nH", False),
            ("unannotated-part", "ANSWER: 110k", False), ("unannotated-part", "ANSWER: 10 000 Ω", True), ("unannotated-part", "ANSWER: 10K", True),
            ("unannotated-part", "ANSWER: 10000 ohms", True), ("unannotated-part", "ANSWER: 10 nF; R1 is 110k", False)]:
        assert answer(task, text) is ok, (task, text, ok)
    assert run.quantity("4k7") == (4700, "") and run.quantity("2.2 kΩ")[0] == 2200 and run.quantity("4.7k7") is None

    def fresh(task, *edits):
        project = Path(tempfile.mkdtemp(prefix="checks-", dir=folder))
        shutil.copytree(ROOT / task["fixture"], project, dirs_exist_ok=True)
        for command, args in edits:
            cli(project, command, args)
        return {c["kind"]: checker.run(task, c, "ANSWER: 6", project)[0] for c in task["check"] + [{"kind": "no_proposal"}]}
    lock, read = tasks["lock-thin-tracks"], tasks["thin-track-count"]
    where = {"document_id": "analog", "where": "track where width < 0.3 mm"}
    assert not fresh(lock, ("delete", where))["proposal"], "a delete of the same tracks is not a lock"
    assert not fresh(lock, ("set_locked", dict(where, locked=False)))["proposal"], "an unlock is not a lock"
    split = fresh(lock, ("set_locked", dict(where, where="track where width < 0.15 mm", locked=True)),
                  ("set_locked", dict(where, where="track where width >= 0.15 mm and width < 0.3 mm", locked=True)))
    assert split["proposal"] and split["unchanged"], split
    assert fresh(read) == {"answer_number": True, "unchanged": True, "no_proposal": True}
    assert not fresh(read, ("delete", where))["no_proposal"], "a stray proposal fails a read task"


def main():
    ensure_native_host()
    with tempfile.TemporaryDirectory(prefix="waffle-mcp-ab-") as temporary:
        folder = Path(temporary)
        checks(folder)
        arms = folder / "arms.json"
        arms.write_text(json.dumps({"arms": {"full": {}, "tiny": TINY, "none": {"allow": [], "deny": ["zz_*"]}}}))
        shutil.copytree(FIXTURE, folder / "project")
        project, log = folder / "project/Query proof.waffle", folder / "proxy.jsonl"

        # The proxy serves the arm's tools, with replaced descriptions, and refuses the rest as the server would,
        # also through a run_command alias or a pipeline step.
        full = Proxy(project, "full", arms, log)
        listed = full.request("tools/list", {})["result"]["tools"]
        missing = full.call("zz_no_such_tool", {})
        assert not full.call("run_command", {"command": "via_stubs", "args": {"document_id": "analog"}})["isError"]
        full.stop_server()
        tiny = Proxy(project, "tiny", arms, log)
        tools = tiny.request("tools/list", {})["result"]["tools"]
        assert sorted(t["name"] for t in tools) == ["pipeline", "project_summary", "run_command"], [t["name"] for t in tools]
        assert next(t for t in tools if t["name"] == "project_summary")["description"] == "Tiny arm summary."
        assert next(t for t in tools if t["name"] == "run_command") == next(t for t in listed if t["name"] == "run_command")
        assert json.dumps(tiny.call("zz_no_such_tool", {})) == json.dumps(missing), missing
        hidden = tiny.call("run_drc", {"document_id": "analog"})
        assert json.dumps(hidden) == json.dumps(missing).replace("zz_no_such_tool", "run_drc"), hidden
        assert hidden["structuredContent"]["error"]["code"] == "unknown_tool" and hidden["isError"] is True, hidden
        for name, args in [("run_command", {"command": "drc", "args": {"document_id": "analog"}}),
                           ("pipeline", {"steps": [{"tool": "run_command", "args": {"command": "query", "mode": "read"}}, {"tool": "run_drc"}]}),
                           ("pipeline", {"steps": [{"tool": "run_command", "args": {"command": "drc"}}]})]:
            assert json.dumps(tiny.call(name, args)) == json.dumps(hidden), (name, args)
        query = {"command": "query", "mode": "read", "args": {"expression": "track where width < 0.3 mm", "document_id": "analog"}}
        assert "rail-thin" in tiny.call("run_command", query)["content"][0]["text"]
        query["args"]["expression"] = 'part where designator = "%s"' % SENTINEL
        tiny.call("run_command", query)
        tiny.call("run_command", {"command": SENTINEL, "args": {}})
        assert json.loads(tiny.raw("{not json " + SENTINEL))["id"] is None
        tiny.stop_server()  # asserts the proxy exits 0 once stdin closes
        none = Proxy(project, "none", arms, log)
        assert none.request("tools/list", {})["result"]["tools"] == [], "allow: [] exposes nothing"
        none.stop_server()

        # When its server ends, the proxy closes its stdout instead of leaving the client waiting.
        dying = Proxy(project, "full", arms, log)
        server = subprocess.run(["pgrep", "-P", str(dying.proc.pid)], capture_output=True, text=True).stdout.split()
        assert len(server) == 1, server
        os.kill(int(server[0]), signal.SIGKILL)
        assert dying._reply_lines().get(timeout=15) is None and dying.proc.wait(timeout=15) == 1
        close_stdio(dying, timeout=5)

        # The log has counts, sizes and names only: no argument or result content, and no name the server does not know.
        text = log.read_text()
        events = [json.loads(line) for line in text.splitlines()]
        assert [e["event"] for e in events] == ["start", "tools_list", "call", "call", "exit"] + ["start", "tools_list"] + ["call"] * 9 + [
            "exit", "start", "tools_list", "exit", "start", "server_exit"], [e["event"] for e in events]
        lists = [e for e in events if e["event"] == "tools_list"]
        assert lists[0]["count"] == len(listed) and lists[1]["count"] == 3 and lists[1]["bytes"] < lists[0]["bytes"], lists
        assert lists[0]["unmatched"] == lists[1]["unmatched"] == [] and lists[2]["count"] == 0 and lists[2]["unmatched"] == ["zz_*"], lists
        calls = [e for e in events if e["event"] == "call"]
        for call in calls:
            assert {"tool", "arg_bytes", "result_bytes", "is_error", "error_code", "ms"} <= set(call), call
        assert [(c["tool"], c.get("command"), c.get("target"), c.get("refused", False), c["error_code"]) for c in calls] == [
            ("<other>", None, None, False, "unknown_tool"), ("run_command", "via_stubs", "via_stub_report", False, None),
            ("<other>", None, None, True, "unknown_tool"), ("run_drc", None, None, True, "unknown_tool"),
            ("run_command", "drc", None, True, "unknown_tool"), ("pipeline", None, None, True, "unknown_tool"),
            ("pipeline", None, None, True, "unknown_tool"), ("run_command", "query", None, False, None),
            ("run_command", "query", None, False, None), ("run_command", "<other>", None, False, "invalid_arguments"),
            ("<unparsed>", None, None, False, "rpc:-32700")], calls
        assert calls[-1]["is_error"] and calls[7]["result_bytes"] > calls[7]["arg_bytes"] > 0, calls
        for leak in (SENTINEL, "rail-thin", "width < 0.3", "Unknown tool", "Query proof", "zz_no_such_tool"):
            assert leak not in text, leak

        # Every reference passes in the full arm; the tiny arm fails the tasks that need a hidden tool (also through an
        # alias); a missing CLI skips; a crashing harness is an error, not a failure; a used --out is refused.
        harnesses = json.loads((AB / "harnesses.json").read_text())
        harnesses["harnesses"]["absent"] = dict(harnesses["harnesses"]["claude"], argv=["waffle-mcp-ab-absent-cli", "-p", "{prompt}"])
        harnesses["harnesses"]["crash"] = dict(harnesses["harnesses"]["claude"], argv=["{python}", "-c", CRASH])
        (folder / "harnesses.json").write_text(json.dumps(harnesses))
        command = [sys.executable, "-B", str(AB / "run.py"), "--arms-file", str(arms), "--harnesses-file", str(folder / "harnesses.json"),
                   "--timeout", "120"]
        out = folder / "out"
        done = subprocess.run(command + ["--harness", "scripted,absent", "--arms", "full,tiny", "--out", str(out)], capture_output=True, text=True)
        assert done.returncode == 0, done.stderr
        records = [json.loads(line) for line in (out / "results.jsonl").read_text().splitlines()]
        tasks = json.loads((AB / "tasks.json").read_text())["tasks"]
        assert len(records) == 4 * len(tasks), len(records)
        trials = {(r["harness"], r["arm"], r["task"]): r for r in records}
        for task in tasks:
            record = trials["scripted", "full", task["id"]]
            assert record["status"] == "pass" and record["error_calls"] == 0, record
            assert record["tool_list_count"] == len(listed), record
            kinds = [c["kind"] for c in record["checks"]]
            assert kinds == (["proposal", "unchanged"] if task["kind"] == "edit" else [task["check"][0]["kind"], "unchanged", "no_proposal"]), kinds
            for arm in ("full", "tiny"):
                assert trials["absent", arm, task["id"]]["status"] == "skipped", trials["absent", arm, task["id"]]
                assert trials["absent", arm, task["id"]]["reason"] == "harness not installed: waffle-mcp-ab-absent-cli"
        assert trials["scripted", "full", "delete-thin-control-tracks"]["targets"] == {"delete_objects": 1}
        tiny_runs = [r for r in records if r["harness"] == "scripted" and r["arm"] == "tiny"]
        assert trials["scripted", "tiny", "thin-track-count"]["status"] == "pass"
        failed = [r for r in tiny_runs if r["status"] == "fail"]
        for task in ("buf-net-length", "capacitor-value", "delete-thin-control-tracks"):
            assert trials["scripted", "tiny", task] in failed, task
        for record in failed:
            assert record["refused"] == 1 and record["error_codes"] == ["unknown_tool"], record
            assert record["answer"].endswith("failed: unknown_tool."), record["answer"]
        assert "skipped %d trial(s): harness not installed" % (2 * len(tasks)) in done.stdout, done.stdout
        assert "%d/%d" % (len(tasks), len(tasks)) in done.stdout and "exposed but unused" in done.stdout, done.stdout
        crash = folder / "crash"
        done = subprocess.run(command + ["--harness", "crash", "--arms", "full", "--tasks", "thin-track-count", "--out", str(crash)],
                              capture_output=True, text=True)
        record, = [json.loads(line) for line in (crash / "results.jsonl").read_text().splitlines()]
        assert record["status"] == "error" and record["reason"] == "harness crashed: fatal: no route to the model service", record
        assert "error 1 trial(s): harness crashed" in done.stdout, done.stdout
        done = subprocess.run(command + ["--harness", "crash", "--arms", "full", "--out", str(crash)], capture_output=True, text=True)
        assert done.returncode == 2 and "choose a new --out" in done.stderr, done.stderr
    print("MCP A/B harness: answer and proposal checks, arm filtering, unknown_tool refusals (aliases, pipeline steps), content-free log, "
          "server exit, %d references, tiny-arm failures (%d), skips, crashes passed" % (len(tasks), len(failed)))


if __name__ == "__main__":
    main()
