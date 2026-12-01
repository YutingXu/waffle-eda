#!/usr/bin/env python3
"""MCP tool-set A/B harness (scripts/mcp-ab), offline: proxy filtering and refusal, the log, references, skips."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest import TestCase

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/support"))
from mcp_stdio import Client  # noqa: E402
from native_sample import ensure_native_host  # noqa: E402

AB = ROOT / "scripts/mcp-ab"
FIXTURE = ROOT / "tests/fixtures/design-query/query-proof"
SENTINEL = "SENTINEL_ab_7f3"
TINY = {"allow": ["project_summary", "run_*"], "deny": ["run_drc", "run_erc", "run_s*", "run_output_job", "run_extension_command"],
        "describe": {"project_summary": "Tiny arm summary."}}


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


def main():
    ensure_native_host()
    with tempfile.TemporaryDirectory(prefix="waffle-mcp-ab-") as temporary:
        folder = Path(temporary)
        arms = folder / "arms.json"
        arms.write_text(json.dumps({"arms": {"full": {}, "tiny": TINY}}))
        shutil.copytree(FIXTURE, folder / "project")
        project, log = folder / "project/Query proof.waffle", folder / "proxy.jsonl"

        # The proxy serves the arm's tools, with replaced descriptions, and refuses the rest as the server would.
        full = Proxy(project, "full", arms, log)
        listed = full.request("tools/list", {})["result"]["tools"]
        missing = full.call("zz_no_such_tool", {})
        full.stop_server()
        tiny = Proxy(project, "tiny", arms, log)
        tools = tiny.request("tools/list", {})["result"]["tools"]
        assert sorted(t["name"] for t in tools) == ["project_summary", "run_command"], [t["name"] for t in tools]
        assert next(t for t in tools if t["name"] == "project_summary")["description"] == "Tiny arm summary."
        assert next(t for t in tools if t["name"] == "run_command") == next(t for t in listed if t["name"] == "run_command")
        assert json.dumps(tiny.call("zz_no_such_tool", {})) == json.dumps(missing), missing
        hidden = tiny.call("run_drc", {"document_id": "analog"})
        assert json.dumps(hidden) == json.dumps(missing).replace("zz_no_such_tool", "run_drc"), hidden
        assert hidden["structuredContent"]["error"]["code"] == "unknown_tool" and hidden["isError"] is True, hidden
        query = {"command": "query", "mode": "read", "args": {"expression": "track where width < 0.3 mm", "document_id": "analog"}}
        assert "rail-thin" in tiny.call("run_command", query)["content"][0]["text"]
        query["args"]["expression"] = 'part where designator = "%s"' % SENTINEL
        tiny.call("run_command", query)
        tiny.stop_server()  # asserts the proxy exits 0 once stdin closes

        # The log has counts, sizes and names only: no argument or result content.
        text = log.read_text()
        events = [json.loads(line) for line in text.splitlines()]
        assert [e["event"] for e in events] == ["start", "tools_list", "call", "exit"] + ["start", "tools_list", "call", "call", "call", "call", "exit"], events
        lists = [e for e in events if e["event"] == "tools_list"]
        assert lists[0]["count"] == len(listed) and lists[1]["count"] == 2 and lists[1]["bytes"] < lists[0]["bytes"], lists
        calls = [e for e in events if e["event"] == "call"]
        for call in calls:
            assert {"tool", "arg_bytes", "result_bytes", "is_error", "error_code", "ms"} <= set(call), call
        assert [(c["tool"], c.get("refused", False), c["error_code"]) for c in calls] == [
            ("zz_no_such_tool", False, "unknown_tool"), ("zz_no_such_tool", True, "unknown_tool"),
            ("run_drc", True, "unknown_tool"), ("run_command", False, None), ("run_command", False, None)], calls
        assert calls[3]["command"] == "query" and calls[3]["result_bytes"] > calls[3]["arg_bytes"] > 0, calls[3]
        for leak in (SENTINEL, "rail-thin", "width < 0.3", "Unknown tool", "Query proof"):
            assert leak not in text, leak

        # Every reference passes in the full arm; the tiny arm fails the tasks that need a hidden tool; a missing CLI skips.
        harnesses = json.loads((AB / "harnesses.json").read_text())
        harnesses["harnesses"]["absent"] = dict(harnesses["harnesses"]["claude"], argv=["waffle-mcp-ab-absent-cli", "-p", "{prompt}"])
        (folder / "harnesses.json").write_text(json.dumps(harnesses))
        out = folder / "out"
        done = subprocess.run([sys.executable, "-B", str(AB / "run.py"), "--harness", "scripted,absent", "--arms", "full,tiny",
                               "--arms-file", str(arms), "--harnesses-file", str(folder / "harnesses.json"), "--out", str(out),
                               "--timeout", "120"], capture_output=True, text=True)
        assert done.returncode == 0, done.stderr
        records = [json.loads(line) for line in (out / "results.jsonl").read_text().splitlines()]
        tasks = json.loads((AB / "tasks.json").read_text())["tasks"]
        assert len(records) == 4 * len(tasks), len(records)
        trials = {(r["harness"], r["arm"], r["task"]): r for r in records}
        for task in tasks:
            record = trials["scripted", "full", task["id"]]
            assert record["status"] == "pass" and record["error_calls"] == 0, record
            assert record["tool_list_count"] == len(listed), record
            if task["kind"] == "edit":
                assert [c["kind"] for c in record["checks"]] == ["proposal_ids", "unchanged"], record
            for arm in ("full", "tiny"):
                assert trials["absent", arm, task["id"]]["status"] == "skipped", trials["absent", arm, task["id"]]
                assert trials["absent", arm, task["id"]]["reason"] == "harness not installed: waffle-mcp-ab-absent-cli"
        tiny_runs = [r for r in records if r["harness"] == "scripted" and r["arm"] == "tiny"]
        assert trials["scripted", "tiny", "thin-track-count"]["status"] == "pass"
        failed = [r for r in tiny_runs if r["status"] == "fail"]
        assert trials["scripted", "tiny", "buf-net-length"] in failed and trials["scripted", "tiny", "capacitor-value"] in failed
        for record in failed:
            assert record["refused"] == 1 and record["error_codes"] == ["unknown_tool"], record
            assert record["answer"].endswith("failed: unknown_tool."), record["answer"]
        assert "skipped %d trial(s): harness not installed" % (2 * len(tasks)) in done.stdout, done.stdout
        assert "%d/%d" % (len(tasks), len(tasks)) in done.stdout, done.stdout
    print("MCP A/B harness: arm filtering, unknown_tool refusals, content-free log, %d references, tiny-arm failures (%d) and skips passed"
          % (len(tasks), len(failed)))


if __name__ == "__main__":
    main()
