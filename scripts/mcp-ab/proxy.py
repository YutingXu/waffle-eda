#!/usr/bin/env python3
"""Filtering, recording MCP stdio proxy for tool-set A/B trials (issue #239 section 5).

    python3 -B scripts/mcp-ab/proxy.py --project PATH.waffle --arm NAME --log FILE.jsonl [--arms arms.json]

The proxy starts the real mcp/server.py for one project copy (with the arm's server_flags) and forwards
newline-delimited JSON-RPC both ways. Per arm it hides tools from tools/list (allow and deny lists of exact
names or fnmatch globs), may replace tool descriptions, and refuses with the server's own unknown_tool
result a tools/call that would reach a hidden tool: directly, as a run_command alias or as a pipeline step.
Everything else (initialize, notifications, unknown methods) passes through byte for byte. It exits when
stdin closes, and closes its stdout and exits when the server's stdout ends.

The log gets one JSON line per event: the served tool list (names, count, bytes as sent, allow/deny patterns
that matched no server tool) and per call the tool name, the run_command command name (and an alias's
target tool), argument bytes, result bytes, isError, error code and duration; a reply with id null (a
request the server could not parse) is a call to <unparsed>. Design text is untrusted and may be large, so
no argument or result content is ever logged, and a name the server does not know is logged as <other>.
"""
import argparse
from fnmatch import fnmatchcase
import json
import os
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
from agent_tool_list import current_call  # noqa: E402
from automation import ToolError  # noqa: E402  (the server's own error type and shape)
from commands import ALIASES, COMMANDS  # noqa: E402
from server import error_result  # noqa: E402

NAME = re.compile(r"[A-Za-z0-9_.\-]{1,80}")
BUTTER = re.compile(r"butter(\.[a-z][a-z0-9-]*){2,4}")


def vocabulary(value):
    """An error code is logged only when it looks like one; anything else is client text."""
    return value if isinstance(value, str) and NAME.fullmatch(value) else "<invalid>"


def command_name(value):
    return value if isinstance(value, str) and (value in COMMANDS or value in ALIASES or BUTTER.fullmatch(value)) else "<other>"


def load_arm(arms_file, name):
    arms = json.loads(Path(arms_file).read_text(encoding="utf-8"))["arms"]
    if name not in arms:
        raise SystemExit("proxy: no arm %r in %s" % (name, arms_file))
    return arms[name]


def visible(arm, tool):
    allow, deny = arm["allow"] if "allow" in arm else ["*"], arm.get("deny", [])
    return any(fnmatchcase(tool, p) for p in allow) and not any(fnmatchcase(tool, p) for p in deny)


def hidden(arm, name, args):
    """The hidden tool a call would reach (itself, a run_command alias's target or a pipeline step's), or None."""
    name, args = current_call(name, args)  # an old name reaches the same tool
    if not isinstance(name, str) or not visible(arm, name):
        return str(name)
    args = args if isinstance(args, dict) else {}
    command = args.get("command") if name == "run_command" else None
    if isinstance(command, str) and command in ALIASES and not visible(arm, ALIASES[command]):
        return ALIASES[command]
    for step in args.get("steps", []) if name == "pipeline" and isinstance(args.get("steps"), list) else []:
        found = hidden(arm, step.get("tool"), step.get("args")) if isinstance(step, dict) and isinstance(step.get("tool"), str) else None
        if found:
            return found
    return None


class Proxy:
    def __init__(self, arm, log_path, server_argv):
        self.arm, self.lock, self.pending, self.started = arm, Lock(), {}, time.monotonic()
        self.known, self.closing = None, False  # the server's tool names once listed; set when the client closed stdin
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
            # As the server: a request it answers with its own id (anything else gets id null, logged as <unparsed>).
            if isinstance(message, dict) and "id" in message and message.get("jsonrpc") == "2.0" and isinstance(message.get("method"), str):
                key = json.dumps(message["id"])
                params = message.get("params") if isinstance(message.get("params"), dict) else {}
                if message["method"] == "tools/list":
                    self.pending[key] = {"kind": "list"}
                elif message["method"] == "tools/call":
                    name, args = params.get("name"), params.get("arguments", {})
                    call = {"kind": "call", "tool": self.tool_name(name),
                            "arg_bytes": len(json.dumps(args, ensure_ascii=False).encode("utf-8")), "start": time.monotonic()}
                    if name == "run_command" and isinstance(args, dict):
                        call["command"] = command_name(args.get("command"))
                        if call["command"] in ALIASES:
                            call["target"] = ALIASES[call["command"]]
                    blocked = hidden(self.arm, name, args)
                    if blocked:
                        call.pop("target", None)
                        self.refuse(message["id"], blocked, call)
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
        event.update({k: call[k] for k in ("command", "target") if k in call})
        if refused:
            event["refused"] = True
        self.log(**event)

    def tool_name(self, name):
        if self.known is None:
            return name if isinstance(name, str) and NAME.fullmatch(name) else "<other>"
        return name if isinstance(name, str) and name in self.known else "<other>"

    def from_server(self):
        for line in self.server.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                message = None
            reply = isinstance(message, dict) and "id" in message and "method" not in message
            call = self.pending.pop(json.dumps(message["id"]), None) if reply else None
            rpc = message.get("error") if reply else None
            rpc_error = ("rpc:%s" % rpc.get("code")) if isinstance(rpc, dict) else None
            if call is None:
                self.to_client(line)
                if reply and message["id"] is None:  # a request the server could not parse
                    self.record({"tool": "<unparsed>", "arg_bytes": 0, "start": time.monotonic()}, None, line, rpc_error=rpc_error or "rpc:none")
            elif call["kind"] == "list" and isinstance(message.get("result"), dict):
                describe, served = self.arm.get("describe", {}), message["result"].get("tools", [])
                self.known = {t.get("name") for t in served if isinstance(t, dict)}
                tools = [dict(t, description=describe[t["name"]]) if t.get("name") in describe else t
                         for t in served if visible(self.arm, t.get("name", ""))]
                message["result"]["tools"] = tools
                line = json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n"
                self.to_client(line)
                patterns = self.arm.get("allow", []) + self.arm.get("deny", [])
                self.log(event="tools_list", count=len(tools), bytes=len(line.encode("utf-8")), names=[t["name"] for t in tools],
                         unmatched=[p for p in patterns if not any(fnmatchcase(str(n), p) for n in self.known)])
            else:
                self.to_client(line)
                if call["kind"] == "call":
                    self.record(call, message.get("result"), line, rpc_error=rpc_error)
        if not self.closing:  # the server ended on its own: show the client a closed connection, not a hang
            self.log(event="server_exit", code=self.server.wait())
            with self.lock:
                sys.stdout.close()
                os._exit(1)

    def run(self):
        reader = Thread(target=self.from_server, daemon=True)
        reader.start()
        try:
            self.from_client()
        finally:
            self.closing = True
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
