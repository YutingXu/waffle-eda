#!/usr/bin/env python3
"""Scripted A/B harness: replay a task's reference tool calls through the MCP server in an MCP config.

    python3 -B scripts/mcp-ab/scripted.py --mcp-config mcp.json --task task.json

It is not a model. It starts the "waffle" server from the config (the proxy, in a trial), lists the tools as
an agent would, makes each reference call in order and prints {"result": answer, "is_error", "num_turns"}.
In a call's arguments or the answer, {N:/json/pointer} is replaced by that value from call N's result
(1-based); a string that is only a placeholder takes the raw value. A failed call stops the replay and
the answer names the step and its error code, so an arm that hides a needed tool fails visibly.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
from unittest import TestCase

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests" / "support"))
from mcp_stdio import Client, close_stdio  # noqa: E402

PLACEHOLDER = re.compile(r"\{(\d+):(/[^{}]*)\}")


def pointer(document, path):
    for part in path.split("/")[1:]:
        part = part.replace("~1", "/").replace("~0", "~")
        document = document[int(part)] if isinstance(document, list) else document[part]
    return document


def substitute(value, results):
    if isinstance(value, dict):
        return {k: substitute(v, results) for k, v in value.items()}
    if isinstance(value, list):
        return [substitute(v, results) for v in value]
    if not isinstance(value, str):
        return value
    lookup = lambda m: pointer(results[int(m.group(1)) - 1], m.group(2))  # noqa: E731
    whole = PLACEHOLDER.fullmatch(value)
    if whole:
        return lookup(whole)
    return PLACEHOLDER.sub(lambda m: str(lookup(m)), value)


class Session(Client, TestCase):
    def __init__(self, argv):
        super().__init__()
        self.seq = 0
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")


def replay(server, reference, timeout):
    session = Session([server["command"], *server.get("args", [])])
    results = []
    try:
        session.initialize()
        session.request("tools/list", {}, timeout)
        for step, call in enumerate(reference["calls"], 1):
            try:
                args = substitute(call.get("args", {}), results)
            except (KeyError, IndexError, ValueError, TypeError):
                return "Reference call %d (%s) could not use an earlier result." % (step, call["tool"]), True, step - 1
            result = session.request("tools/call", {"name": call["tool"], "arguments": args}, timeout)["result"]
            if result.get("isError"):
                code = result.get("structuredContent", {}).get("error", {}).get("code", "unknown")
                return "Reference call %d (%s) failed: %s." % (step, call["tool"], code), True, step
            results.append(json.loads(result["content"][0]["text"]))
        try:
            return substitute(reference["answer"], results), False, len(results)
        except (KeyError, IndexError, ValueError, TypeError):
            return "The reference answer could not use the results.", True, len(results)
    finally:
        close_stdio(session, timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mcp-config", required=True, type=Path)
    parser.add_argument("--task", required=True, type=Path)
    parser.add_argument("--timeout", type=float, default=120, help="Seconds per request.")
    options = parser.parse_args()
    server = json.loads(options.mcp_config.read_text(encoding="utf-8"))["mcpServers"]["waffle"]
    task = json.loads(options.task.read_text(encoding="utf-8"))
    try:
        answer, failed, turns = replay(server, task["reference"], options.timeout)
    except AssertionError as error:  # Client reports timeouts and a closed server this way
        answer, failed, turns = "The MCP session failed: %s" % str(error).splitlines()[0][:200], True, 0
    print(json.dumps({"result": answer, "is_error": failed, "num_turns": turns}, ensure_ascii=False))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
