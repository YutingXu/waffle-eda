"""Run MCP tool calls against a project folder from a JavaScript test, as an agent would.

    python3 tests/support/mcp_calls.py <manifest> '[{"name": "place_part", "arguments": {...}}, ...]'

Starts mcp/server.py with --allow-write for the folder, calls each tool in order on one server,
and prints a JSON list of {"error": bool, "text": str}, one per call. A failed call does not stop
the rest: the caller decides whether a refused call matters.
"""
import json
from pathlib import Path
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mcp_stdio import SERVER, Client, close_stdio  # noqa: E402
from native_sample import ensure_native_host  # noqa: E402


class Calls(Client, unittest.TestCase):
    def runTest(self):
        pass


def main(manifest, calls):
    ensure_native_host()
    session = Calls()
    session.seq = 0
    session.proc = subprocess.Popen([sys.executable, "-B", str(SERVER), "--project", manifest, "--allow-write"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    text=True, bufsize=1)
    try:
        session.initialize()
        out = []
        for call in calls:
            reply = session.request("tools/call", {"name": call["name"], "arguments": call.get("arguments", {})}, timeout=60)
            if "error" in reply:
                out.append({"error": True, "text": json.dumps(reply["error"])})
            else:
                result = reply["result"]
                out.append({"error": bool(result.get("isError")), "text": result["content"][0]["text"]})
        return out
    finally:
        close_stdio(session, 10)


if __name__ == "__main__":
    print(json.dumps(main(sys.argv[1], json.loads(sys.argv[2]))))
