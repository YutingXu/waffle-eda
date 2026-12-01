#!/usr/bin/env python3
"""Filtering, recording MCP stdio proxy for tool-set A/B trials (issue #239 section 5).

    python3 -B scripts/mcp-ab/proxy.py --project PATH.waffle --arm NAME --log FILE.jsonl [--arms arms.json]

The proxy starts the real mcp/server.py for one project copy (with the arm's server_flags) and forwards
newline-delimited JSON-RPC both ways. Per arm it hides tools from tools/list (allow and deny lists of exact
names or fnmatch globs), may replace tool descriptions, and refuses tools/call for a hidden tool with the
server's own unknown_tool result. Everything else (initialize, notifications, unknown methods) passes
through byte for byte. It exits when stdin closes.

The log gets one JSON line per event: the served tool list (names, count, bytes as sent) and per call the
tool name, the run_command command name, argument bytes, result bytes, isError, error code and duration.
Design text is untrusted and may be large, so no argument or result content is ever logged.
"""
import argparse
from fnmatch import fnmatchcase
import json
from pathlib import Path
import re
import subprocess
import sys
from threading import Lock, Thread
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SERVER = ROOT / "mcp" / "server.py"
sys.path.insert(0, str(ROOT / "mcp"))
from automation import ToolError  # noqa: E402  (the server's own error type and shape)
from server import error_result  # noqa: E402

NAME = re.compile(r"[A-Za-z0-9_.\-]{1,80}")


def vocabulary(value):
    """A tool or command name is logged only when it looks like one; anything else is client text."""
    return value if isinstance(value, str) and NAME.fullmatch(value) else "<invalid>"


def load_arm(arms_file, name):
    arms = json.loads(Path(arms_file).read_text(encoding="utf-8"))["arms"]
    if name not in arms:
        raise SystemExit("proxy: no arm %r in %s" % (name, arms_file))
    return arms[name]


def visible(arm, tool):
    allow, deny = arm.get("allow") or ["*"], arm.get("deny") or []
    return any(fnmatchcase(tool, p) for p in allow) and not any(fnmatchcase(tool, p) for p in deny)


class Proxy:
    def __init__(self, arm, log_path, server_argv):
        self.arm, self.lock, self.pending, self.started = arm, Lock(), {}, time.monotonic()
        self.log_file = open(log_path, "a", encoding="utf-8")
        self.server = subprocess.Popen(server_argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=None, text=True, encoding="utf-8", bufsize=1)

    def log(self, **event):
        event["t_ms"] = round((time.monotonic() - self.started) * 1000)
        with self.lock:
            self.log_file.write(json.dumps(event) + "\n")
            self.log_file.flush()

    def to_client(self, line):
        with self.lock:
            sys.stdout.write(line if line.endswith("\n") else line + "\n")
            sys.stdout.flush()

    def from_client(self):
        for line in sys.stdin:
            try:
                message = json.loads(line)
            except ValueError:
                message = None
            if isinstance(message, dict) and "id" in message and isinstance(message.get("method"), str):
                key = json.dumps(message["id"])
                params = message.get("params") if isinstance(message.get("params"), dict) else {}
                if message["method"] == "tools/list":
                    self.pending[key] = {"kind": "list"}
                elif message["method"] == "tools/call":
                    name, args = params.get("name"), params.get("arguments", {})
                    call = {"kind": "call", "tool": vocabulary(name),
                            "arg_bytes": len(json.dumps(args, ensure_ascii=False).encode("utf-8")), "start": time.monotonic()}
                    if name == "run_command" and isinstance(args, dict):
                        call["command"] = vocabulary(args.get("command"))
                    if not (isinstance(name, str) and visible(self.arm, name)):
                        self.refuse(message["id"], name, call)
                        continue
                    self.pending[key] = call
            try:
                self.server.stdin.write(line if line.endswith("\n") else line + "\n")
                self.server.stdin.flush()
            except OSError:  # the server ended; stop forwarding
                break

    def refuse(self, request_id, name, call):
        """The same reply the server gives for a tool it does not have (mcp/server.py serve and _call)."""
        result = error_result(ToolError("Unknown tool: " + str(name), "unknown_tool"))
        line = json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}, ensure_ascii=False, allow_nan=False) + "\n"
        self.to_client(line)
        self.record(call, result, line, refused=True)

    def record(self, call, result, line, refused=False, rpc_error=None):
        error = result.get("structuredContent", {}).get("error", {}) if isinstance(result, dict) else {}
        event = {"event": "call", "tool": call["tool"], "arg_bytes": call["arg_bytes"],
                 "result_bytes": len(line.encode("utf-8")),
                 "is_error": bool(rpc_error is not None or isinstance(result, dict) and result.get("isError")),
                 "error_code": vocabulary(error.get("code")) if error.get("code") else rpc_error,
                 "ms": round((time.monotonic() - call["start"]) * 1000, 1)}
        if "command" in call:
            event["command"] = call["command"]
        if refused:
            event["refused"] = True
        self.log(**event)

    def from_server(self):
        for line in self.server.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                message = None
            call = self.pending.pop(json.dumps(message["id"]), None) if isinstance(message, dict) and "id" in message and "method" not in message else None
            if call is None:
                self.to_client(line)
            elif call["kind"] == "list" and isinstance(message.get("result"), dict):
                describe = self.arm.get("describe", {})
                tools = [dict(t, description=describe[t["name"]]) if t.get("name") in describe else t
                         for t in message["result"].get("tools", []) if visible(self.arm, t.get("name", ""))]
                message["result"]["tools"] = tools
                line = json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n"
                self.to_client(line)
                self.log(event="tools_list", count=len(tools), bytes=len(line.encode("utf-8")), names=[t["name"] for t in tools])
            else:
                self.to_client(line)
                if call["kind"] == "call":
                    rpc = message.get("error")
                    self.record(call, message.get("result"), line,
                                rpc_error=("rpc:%s" % rpc.get("code")) if isinstance(rpc, dict) else None)

    def run(self):
        reader = Thread(target=self.from_server, daemon=True)
        reader.start()
        try:
            self.from_client()
        finally:
            try:
                self.server.stdin.close()
            except OSError:
                pass
            try:
                code = self.server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.server.kill()
                code = self.server.wait()
            reader.join(timeout=5)
            self.log(event="exit", server_exit=code)
            self.log_file.close()
        return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", required=True, type=Path)
    parser.add_argument("--arm", required=True)
    parser.add_argument("--arms", type=Path, default=HERE / "arms.json")
    parser.add_argument("--log", required=True, type=Path)
    options = parser.parse_args()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    arm = load_arm(options.arms, options.arm)
    argv = [sys.executable, "-B", str(SERVER), "--project", str(options.project), *arm.get("server_flags", [])]
    proxy = Proxy(arm, options.log, argv)
    proxy.log(event="start", arm=options.arm)
    sys.exit(proxy.run())


if __name__ == "__main__":
    main()
